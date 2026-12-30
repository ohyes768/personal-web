package main

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"xinjia-inbox/internal/config"
)

func newTestConfig(t *testing.T) config.Config {
	t.Helper()
	return config.Config{
		ListenAddr:        "127.0.0.1:0",
		DBPath:            filepath.Join(t.TempDir(), "xinjia.db"),
		RetentionTTL:      168 * time.Hour,
		RetentionInterval: 10 * time.Minute,
		MaxBodyBytes:      16384,
		WriteToken:        "write_token_0123456789abcdef0123456789abcdef",
		PhoneToken:        "phone_token_fedcba9876543210fedcba9876543210",
		NtfyEnabled:       false,
		ShutdownTimeout:   2 * time.Second,
	}
}

func TestServeHealthcheckAndShutdown(t *testing.T) {
	cfg := newTestConfig(t)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	ready := make(chan string, 1)
	errCh := make(chan error, 1)
	logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
	go func() {
		errCh <- serve(ctx, cfg, logger, func(addr string) { ready <- addr })
	}()

	var addr string
	select {
	case addr = <-ready:
	case err := <-errCh:
		t.Fatalf("server failed to start: %v", err)
	case <-time.After(5 * time.Second):
		cancel()
		t.Fatal("timed out waiting for server ready")
	}

	if err := checkHealth("http://"+addr+"/health", 2*time.Second); err != nil {
		t.Fatalf("healthcheck failed: %v", err)
	}

	cancel()
	select {
	case err := <-errCh:
		if err != nil {
			t.Fatalf("shutdown error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("server did not shut down in time")
	}
}

func startStub(t *testing.T, body string, code int) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(code)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

func runHealthcheckSubcommand(t *testing.T, url string) (int, string) {
	var stderr bytes.Buffer
	t.Helper()
	code := runHealthcheck([]string{"-url", url}, &stderr)
	return code, stderr.String()
}

func TestCheckHealthRejectsBadPayload(t *testing.T) {
	if err := checkHealth(startStub(t, `{"status":"error"}`, 200), time.Second); err == nil {
		t.Fatal("healthcheck must fail on status=error payload")
	}
	if err := checkHealth(startStub(t, `{"status":"ok"}`, 503), time.Second); err == nil {
		t.Fatal("healthcheck must fail on HTTP 503")
	}
}

func TestHealthcheckSubcommandExitCode(t *testing.T) {
	code, out := runHealthcheckSubcommand(t, startStub(t, `{"status":"ok"}`, 200))
	if code != 0 || out != "" {
		t.Fatalf("healthcheck exit = %d stderr = %q, want 0 empty", code, out)
	}

	code, _ = runHealthcheckSubcommand(t, startStub(t, `{"status":"error"}`, 200))
	if code != 1 {
		t.Fatalf("healthcheck exit = %d, want 1", code)
	}
}

func TestDefaultHealthcheckURL(t *testing.T) {
	t.Setenv("HEALTHCHECK_URL", "http://127.0.0.1:9999/health")
	if got := defaultHealthcheckURL(); got != "http://127.0.0.1:9999/health" {
		t.Fatalf("url = %q", got)
	}

	t.Setenv("HEALTHCHECK_URL", "")
	t.Setenv("LISTEN_ADDR", ":8081")
	if got := defaultHealthcheckURL(); got != "http://127.0.0.1:8081/health" {
		t.Fatalf("url = %q", got)
	}

	t.Setenv("LISTEN_ADDR", "0.0.0.0:8091")
	if got := defaultHealthcheckURL(); got != "http://127.0.0.1:8091/health" {
		t.Fatalf("url = %q", got)
	}
}

func TestRunUnknownSubcommand(t *testing.T) {
	if code := run([]string{"bogus"}, os.Stdout, io.Discard); code != 2 {
		t.Fatalf("exit = %d, want 2", code)
	}
}
