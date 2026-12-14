// Command testserver is a test-only harness that runs the production HTTP
// handler with an injectable fixed clock for cross-language parity tests.
package main

import (
	"context"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"family-parking/internal/httpapi"
	"family-parking/internal/store"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:8113", "listen address")
	dataDir := flag.String("data-dir", store.DataDir(), "sqlite data directory")
	fixedNowStr := flag.String("fixed-now", "", "RFC3339Nano fixed UTC clock for tests")
	flag.Parse()

	var clock func() time.Time
	if *fixedNowStr != "" {
		parsed, err := time.Parse(time.RFC3339Nano, *fixedNowStr)
		if err != nil {
			fmt.Fprintf(os.Stderr, "invalid --fixed-now: %v\n", err)
			os.Exit(2)
		}
		fixed := store.NormalizeUTCMicro(parsed.UTC())
		clock = func() time.Time { return fixed }
	}

	st, err := store.Open(*dataDir, store.OpenOptions{Clock: clock})
	if err != nil {
		fmt.Fprintf(os.Stderr, "open store: %v\n", err)
		os.Exit(1)
	}
	defer st.Close()

	srv := &http.Server{
		Addr:              *addr,
		Handler:           httpapi.NewHandler(st, clock),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		fmt.Fprintf(os.Stderr, "serve: %v\n", err)
		os.Exit(1)
	}
}
