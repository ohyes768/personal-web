package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"clipboard-sync/internal/config"
	"clipboard-sync/internal/httpapi"
	"clipboard-sync/internal/mailbox"
	"clipboard-sync/internal/ntfy"
	"clipboard-sync/internal/ratelimit"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		return runServe(nil, stderr)
	}
	switch args[0] {
	case "serve":
		return runServe(args[1:], stderr)
	case "healthcheck":
		return runHealthcheck(args[1:], stderr)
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
	fmt.Fprintln(w, "Usage: clipboard-sync [serve|healthcheck] [flags]")
}

func runServe(args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(stderr)
	if err := fs.Parse(args); err != nil {
		return 2
	}

	logger := slog.New(slog.NewJSONHandler(stderr, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	}))

	cfg, err := config.Load()
	if err != nil {
		logger.Error("invalid configuration", "error", err.Error())
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err := serve(ctx, cfg, logger, nil); err != nil {
		logger.Error("server exited with error", "error", err.Error())
		return 1
	}
	return 0
}

func serve(ctx context.Context, cfg config.Config, logger *slog.Logger, onReady func(addr string)) error {
	mb := mailbox.New(mailbox.Options{
		MessageTTL:      cfg.MessageTTL,
		DedupTTL:        cfg.DedupTTL,
		DedupMaxEntries: cfg.DedupMaxEntries,
	})

	reaperCtx, cancelReaper := context.WithCancel(context.Background())
	reaperDone := mb.StartReaper(reaperCtx, cfg.ReaperInterval)
	defer func() {
		cancelReaper()
		<-reaperDone
	}()

	var publisher ntfy.Publisher = ntfy.NoopPublisher{}
	if cfg.NtfyEnabled {
		publisher = ntfy.New(ntfy.Options{
			BaseURL: cfg.NtfyBaseURL,
			Topic:   cfg.NtfyTopic,
			Token:   cfg.NtfyToken,
			IsActive: func(id string) bool {
				return mb.IsActive(mailbox.DevicePhone, id)
			},
			Logger: logger,
		})
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
		defer cancel()
		_ = publisher.Close(closeCtx)
	}()

	var writeLimiter, readLimiter *ratelimit.Limiter
	if cfg.RateLimitEnabled {
		writeLimiter = ratelimit.New(cfg.WriteRatePerSec, cfg.WriteBurst, nil)
		readLimiter = ratelimit.New(cfg.ReadRatePerSec, cfg.ReadBurst, nil)
	}

	handler := httpapi.New(httpapi.Options{
		Mailbox:      mb,
		Notifier:     publisher,
		PhoneToken:   cfg.PhoneToken,
		WindowsToken: cfg.WindowsToken,
		MaxTextBytes: cfg.MaxTextBytes,
		WriteLimiter: writeLimiter,
		ReadLimiter:  readLimiter,
		Logger:       logger,
	})

	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", cfg.ListenAddr, err)
	}

	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}

	logger.Info("clipboard-sync listening", "addr", ln.Addr().String(), "cfg", cfg)
	if onReady != nil {
		onReady(ln.Addr().String())
	}

	errCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		logger.Info("clipboard-sync shutting down")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			return fmt.Errorf("http shutdown: %w", err)
		}
		return <-errCh
	}
}

func defaultHealthcheckURL() string {
	if v := strings.TrimSpace(os.Getenv("HEALTHCHECK_URL")); v != "" {
		return v
	}
	listen := strings.TrimSpace(os.Getenv("LISTEN_ADDR"))
	if listen == "" {
		listen = config.DefaultListenAddr
	}
	host, port, err := net.SplitHostPort(listen)
	if err != nil || port == "" {
		return "http://127.0.0.1:8080/health"
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port) + "/health"
}

func runHealthcheck(args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("healthcheck", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetURL := fs.String("url", defaultHealthcheckURL(), "healthcheck endpoint URL")
	timeout := fs.Duration("timeout", 3*time.Second, "request timeout")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	if err := checkHealth(*targetURL, *timeout); err != nil {
		fmt.Fprintf(stderr, "healthcheck failed: %v\n", err)
		return 1
	}
	return 0
}

func checkHealth(targetURL string, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("unexpected status %d", resp.StatusCode)
	}
	var payload struct {
		Status string `json:"status"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&payload); err != nil {
		return fmt.Errorf("decode health response: %w", err)
	}
	if payload.Status != "ok" {
		return fmt.Errorf("unexpected health status %q", payload.Status)
	}
	return nil
}
