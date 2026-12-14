package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"family-parking/internal/httpapi"
	"family-parking/internal/store"
	"family-parking/internal/vehicleqr"
)

type cliHooks struct {
	saveQR func(vehicleID uuid.UUID, outPath string) error
}

func defaultHooks() cliHooks {
	return cliHooks{
		saveQR: vehicleqr.SavePNG,
	}
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr, defaultHooks()))
}

func run(args []string, stdout, stderr io.Writer, hooks cliHooks) int {
	if hooks.saveQR == nil {
		hooks.saveQR = vehicleqr.SavePNG
	}
	if len(args) == 0 {
		printUsage(stderr)
		return 2
	}

	switch args[0] {
	case "serve":
		return runServe(args[1:], stderr)
	case "healthcheck":
		return runHealthcheck(args[1:], stderr)
	case "add":
		return runAdd(args[1:], stdout, stderr, hooks)
	case "qr":
		return runQR(args[1:], stdout, stderr, hooks)
	case "backup":
		return runBackup(args[1:], stdout, stderr)
	case "-h", "--help", "help":
		printUsage(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, "unknown subcommand %q\n", args[0])
		printUsage(stderr)
		return 2
	}
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, "Usage: parking <serve|healthcheck|add|qr|backup> [flags]")
}

func defaultListenAddr() string {
	if v := strings.TrimSpace(os.Getenv("PARKING_LISTEN_ADDR")); v != "" {
		return v
	}
	return ":8113"
}

func defaultHealthcheckURL() string {
	if v := strings.TrimSpace(os.Getenv("PARKING_HEALTHCHECK_URL")); v != "" {
		return v
	}
	return "http://127.0.0.1:8113/healthz"
}

func runServe(args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(stderr)
	addr := fs.String("addr", defaultListenAddr(), "HTTP listen address")
	dataDir := fs.String("data-dir", store.DataDir(), "SQLite data directory")
	requireExisting := fs.Bool(
		"require-existing-db",
		store.RequireExistingFromEnv(),
		"Refuse to initialize an empty database if parking.sqlite3 is missing",
	)
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "unexpected arguments: %v\n", fs.Args())
		return 2
	}

	st, err := store.Open(*dataDir, store.OpenOptions{
		RequireExisting: *requireExisting,
	})
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer st.Close()

	srv := &http.Server{
		Addr:              *addr,
		Handler:           httpapi.NewHandler(st, nil),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	errCh := make(chan error, 1)
	go func() {
		errCh <- srv.ListenAndServe()
	}()

	select {
	case err := <-errCh:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			fmt.Fprintln(stderr, err)
			return 1
		}
		return 0
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			fmt.Fprintf(stderr, "graceful shutdown failed: %v\n", err)
			return 1
		}
		return 0
	}
}

func runHealthcheck(args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("healthcheck", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetURL := fs.String("url", defaultHealthcheckURL(), "Healthcheck URL")
	timeout := fs.Duration("timeout", 3*time.Second, "HTTP timeout")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "unexpected arguments: %v\n", fs.Args())
		return 2
	}

	client := &http.Client{Timeout: *timeout}
	resp, err := client.Get(*targetURL)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		fmt.Fprintf(stderr, "healthcheck returned status %d\n", resp.StatusCode)
		return 1
	}
	var body struct {
		Status string `json:"status"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&body); err != nil {
		fmt.Fprintf(stderr, "healthcheck decode failed: %v\n", err)
		return 1
	}
	if body.Status != "ok" {
		fmt.Fprintf(stderr, "unexpected healthcheck status %q\n", body.Status)
		return 1
	}
	return 0
}

func runAdd(args []string, stdout, stderr io.Writer, hooks cliHooks) int {
	fs := flag.NewFlagSet("add", flag.ContinueOnError)
	fs.SetOutput(stderr)
	name := fs.String("name", "", "Vehicle display name (1-80 characters after trimming)")
	qrPath := fs.String("qr", "", "Output QR PNG path")
	dataDir := fs.String("data-dir", store.DataDir(), "SQLite data directory")
	requireExisting := fs.Bool(
		"require-existing-db",
		store.RequireExistingFromEnv(),
		"Refuse to initialize an empty database if parking.sqlite3 is missing",
	)
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 || strings.TrimSpace(*qrPath) == "" {
		fmt.Fprintln(stderr, "add requires --name and --qr")
		return 2
	}

	trimmedName := strings.TrimSpace(*name)
	if n := utf8.RuneCountInString(trimmedName); n < 1 || n > 80 {
		fmt.Fprintln(stderr, store.ErrInvalidVehicleName.Error())
		return 1
	}

	// Confirm the output directory accepts a temporary file before registering.
	if err := vehicleqr.CheckOutputPath(*qrPath); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}

	st, err := store.Open(*dataDir, store.OpenOptions{
		RequireExisting: *requireExisting,
	})
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer st.Close()

	vehicle, err := st.AddVehicle(context.Background(), trimmedName)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}

	// Output vehicle_id immediately after DB commit so the operator can reprint
	// with `parking qr` if writing the PNG fails.
	if err := writeJSONLine(stdout, map[string]string{"vehicle_id": vehicle.VehicleID.String()}); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if err := hooks.saveQR(vehicle.VehicleID, *qrPath); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

func runQR(args []string, stdout, stderr io.Writer, hooks cliHooks) int {
	fs := flag.NewFlagSet("qr", flag.ContinueOnError)
	fs.SetOutput(stderr)
	vehicleIDStr := fs.String("vehicle-id", "", "Registered vehicle UUID")
	outPath := fs.String("out", "", "Output QR PNG path")
	dataDir := fs.String("data-dir", store.DataDir(), "SQLite data directory")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 || strings.TrimSpace(*vehicleIDStr) == "" || strings.TrimSpace(*outPath) == "" {
		fmt.Fprintln(stderr, "qr requires --vehicle-id and --out")
		return 2
	}

	vehicleID, err := uuid.Parse(strings.TrimSpace(*vehicleIDStr))
	if err != nil {
		fmt.Fprintln(stderr, "invalid --vehicle-id: must be a valid UUID")
		return 1
	}

	if err := vehicleqr.CheckOutputPath(*outPath); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}

	st, err := store.Open(*dataDir, store.OpenOptions{RequireExisting: true})
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer st.Close()

	vehicle, err := st.GetVehicle(context.Background(), vehicleID)
	if err != nil {
		if errors.Is(err, store.ErrVehicleNotFound) {
			fmt.Fprintln(stderr, "Vehicle not found.")
		} else {
			fmt.Fprintln(stderr, err)
		}
		return 1
	}

	if err := writeJSONLine(stdout, map[string]string{"vehicle_id": vehicle.VehicleID.String()}); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if err := hooks.saveQR(vehicle.VehicleID, *outPath); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

func runBackup(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("backup", flag.ContinueOnError)
	fs.SetOutput(stderr)
	outPath := fs.String("out", "", "Output SQLite snapshot path")
	dataDir := fs.String("data-dir", store.DataDir(), "SQLite data directory")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 || strings.TrimSpace(*outPath) == "" {
		fmt.Fprintln(stderr, "backup requires --out")
		return 2
	}

	st, err := store.Open(*dataDir, store.OpenOptions{RequireExisting: true})
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer st.Close()

	res, err := st.Backup(context.Background(), *outPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}

	if err := writeJSONLine(stdout, map[string]any{
		"output":            res.OutputPath,
		"vehicles":          res.VehicleCount,
		"integrity_check":   res.IntegrityCheck,
		"foreign_key_check": res.ForeignKeyCheck,
	}); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

func writeJSONLine(w io.Writer, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(w, string(data))
	return err
}
