package main

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"clipboard-sync/internal/config"
)

func TestServeRestartClearsMailboxAndHealthcheckPasses(t *testing.T) {
	cfg := config.Config{
		ListenAddr:       "127.0.0.1:0",
		PhoneToken:       "phone_token_0123456789abcdef0123456789abcdef",
		WindowsToken:     "windows_token_fedcba9876543210fedcba98765432",
		MessageTTL:       5 * time.Minute,
		MaxTextBytes:     262144,
		ReaperInterval:   10 * time.Second,
		DedupTTL:         10 * time.Minute,
		DedupMaxEntries:  512,
		RateLimitEnabled: true,
		WriteRatePerSec:  5,
		WriteBurst:       10,
		ReadRatePerSec:   10,
		ReadBurst:        30,
		NtfyEnabled:      false,
		ShutdownTimeout:  2 * time.Second,
	}

	startInstance := func() (string, context.CancelFunc, <-chan error) {
		ctx, cancel := context.WithCancel(context.Background())
		ready := make(chan string, 1)
		errCh := make(chan error, 1)
		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		go func() {
			errCh <- serve(ctx, cfg, logger, func(addr string) {
				ready <- addr
			})
		}()
		select {
		case addr := <-ready:
			return "http://" + addr, cancel, errCh
		case err := <-errCh:
			cancel()
			t.Fatalf("server failed to start: %v", err)
			return "", nil, nil
		case <-time.After(3 * time.Second):
			cancel()
			t.Fatal("timed out waiting for server ready")
			return "", nil, nil
		}
	}

	// Instance 1: healthcheck passes, phone sends a message, windows sees 200.
	base1, cancel1, errCh1 := startInstance()
	if err := checkHealth(base1+"/health", 2*time.Second); err != nil {
		cancel1()
		t.Fatalf("healthcheck failed: %v", err)
	}

	req, _ := http.NewRequest(http.MethodPost, base1+"/api/v1/clipboard", strings.NewReader(`{"request_id":"r1","text":"before restart"}`))
	req.Header.Set("Authorization", "Bearer "+cfg.PhoneToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		cancel1()
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		cancel1()
		t.Fatalf("POST status = %d, want 201", resp.StatusCode)
	}

	// Graceful shutdown simulates restart.
	cancel1()
	if err := <-errCh1; err != nil {
		t.Fatalf("shutdown error: %v", err)
	}

	// Instance 2 (after restart): inbox must be empty (204), and healthcheck passes.
	base2, cancel2, errCh2 := startInstance()
	defer func() {
		cancel2()
		if err := <-errCh2; err != nil {
			t.Errorf("second shutdown error: %v", err)
		}
	}()

	var stderr bytes.Buffer
	if code := runHealthcheck([]string{"-url", base2 + "/health"}, &stderr); code != 0 {
		t.Fatalf("runHealthcheck exit = %d, stderr=%s", code, stderr.String())
	}

	getReq, _ := http.NewRequest(http.MethodGet, base2+"/api/v1/clipboard/latest", nil)
	getReq.Header.Set("Authorization", "Bearer "+cfg.WindowsToken)
	getResp, err := http.DefaultClient.Do(getReq)
	if err != nil {
		t.Fatal(err)
	}
	getResp.Body.Close()
	if getResp.StatusCode != http.StatusNoContent {
		t.Fatalf("GET after restart = %d, want 204", getResp.StatusCode)
	}
}
