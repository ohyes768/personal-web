package ntfy

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestNotifierSuccessAndFixedPayload(t *testing.T) {
	gotCh := make(chan struct {
		path   string
		auth   string
		body   string
		method string
	}, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		gotCh <- struct {
			path   string
			auth   string
			body   string
			method string
		}{
			path:   r.URL.Path,
			auth:   r.Header.Get("Authorization"),
			body:   string(b),
			method: r.Method,
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	n := New(Options{
		BaseURL:  srv.URL,
		Topic:    "clip-notify",
		Token:    "tk_secret_pub",
		IsActive: func(string) bool { return true },
	})
	defer func() { _ = n.Close(context.Background()) }()

	n.Notify("msg-1")

	select {
	case got := <-gotCh:
		if got.method != http.MethodPost {
			t.Fatalf("method = %q, want POST", got.method)
		}
		if got.path != "/clip-notify" {
			t.Fatalf("path = %q, want /clip-notify", got.path)
		}
		if got.auth != "Bearer tk_secret_pub" {
			t.Fatalf("auth = %q, want Bearer token", got.auth)
		}
		if got.body != FixedPayload {
			t.Fatalf("body = %q, want %q", got.body, FixedPayload)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for ntfy publish")
	}
}

func TestNotifierTimeoutAndRetryWithRetryAfter(t *testing.T) {
	var attempts atomic.Int32
	var timestamps []time.Time
	var tsMu sync.Mutex
	doneCh := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		idx := attempts.Add(1)
		tsMu.Lock()
		timestamps = append(timestamps, time.Now())
		tsMu.Unlock()

		switch idx {
		case 1:
			// Simulate timeout longer than AttemptTimeout.
			select {
			case <-r.Context().Done():
			case <-time.After(500 * time.Millisecond):
			}
		case 2:
			// Simulate 429 with Retry-After: 1s (larger than 20ms test backoff).
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(http.StatusTooManyRequests)
		case 3:
			w.WriteHeader(http.StatusOK)
			close(doneCh)
		}
	}))
	defer srv.Close()

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))

	n := New(Options{
		BaseURL:        srv.URL,
		Topic:          "clip-notify",
		Token:          "tk_never_log_this_secret",
		AttemptTimeout: 60 * time.Millisecond,
		RetryDelays:    []time.Duration{20 * time.Millisecond, 20 * time.Millisecond, 20 * time.Millisecond},
		IsActive:       func(string) bool { return true },
		Logger:         logger,
	})
	defer func() { _ = n.Close(context.Background()) }()

	n.Notify("msg-retry")

	select {
	case <-doneCh:
	case <-time.After(4 * time.Second):
		t.Fatalf("timed out waiting for retry success; attempts=%d", attempts.Load())
	}

	if attempts.Load() != 3 {
		t.Fatalf("attempts = %d, want 3", attempts.Load())
	}
	tsMu.Lock()
	gap := timestamps[2].Sub(timestamps[1])
	tsMu.Unlock()
	if gap < 900*time.Millisecond {
		t.Fatalf("expected Retry-After (~1s) between attempt 2 and 3, got %v", gap)
	}

	logs := logBuf.String()
	if !strings.Contains(logs, `"category":"timeout"`) || !strings.Contains(logs, `"category":"rate_limited"`) {
		t.Fatalf("expected sanitized failure categories in logs, got: %s", logs)
	}
	if strings.Contains(logs, "tk_never_log_this_secret") {
		t.Fatalf("logs leaked ntfy token: %s", logs)
	}
}

func TestNotifierSkipsRetryWhenMessageNoLongerActive(t *testing.T) {
	var attempts atomic.Int32
	var active atomic.Bool
	active.Store(true)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		// Mark message ACKed/expired right after first failed attempt.
		active.Store(false)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	n := New(Options{
		BaseURL:     srv.URL,
		Topic:       "clip",
		Token:       "tk_secret",
		RetryDelays: []time.Duration{25 * time.Millisecond, 25 * time.Millisecond},
		IsActive:    func(string) bool { return active.Load() },
	})
	defer func() { _ = n.Close(context.Background()) }()

	n.Notify("msg-acked")
	time.Sleep(150 * time.Millisecond)

	if got := attempts.Load(); got != 1 {
		t.Fatalf("attempts = %d, want 1 (should stop retrying once inactive)", got)
	}
}

func TestNotifierCoalescesPendingNotifications(t *testing.T) {
	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	var count atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := count.Add(1)
		if c == 1 {
			close(firstStarted)
			<-releaseFirst
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	n := New(Options{
		BaseURL:  srv.URL,
		Topic:    "clip",
		Token:    "tk_secret",
		IsActive: func(string) bool { return true },
	})
	defer func() { _ = n.Close(context.Background()) }()

	// First notify starts in-flight HTTP call.
	n.Notify("msg-1")
	<-firstStarted

	// Enqueue 5 rapid updates while msg-1 is in flight; they must coalesce into 1 pending notify.
	n.Notify("msg-2")
	n.Notify("msg-3")
	n.Notify("msg-4")
	n.Notify("msg-5")
	n.Notify("msg-6")

	close(releaseFirst)
	time.Sleep(150 * time.Millisecond)

	if got := count.Load(); got != 2 {
		t.Fatalf("publish count = %d, want 2 (1 in-flight + 1 coalesced pending)", got)
	}
}

func TestNotifierAuthErrorDoesNotRetry(t *testing.T) {
	var attempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()

	n := New(Options{
		BaseURL:     srv.URL,
		Topic:       "clip",
		Token:       "tk_bad",
		RetryDelays: []time.Duration{10 * time.Millisecond, 10 * time.Millisecond},
		IsActive:    func(string) bool { return true },
	})
	defer func() { _ = n.Close(context.Background()) }()

	n.Notify("msg-auth")
	time.Sleep(100 * time.Millisecond)

	if got := attempts.Load(); got != 1 {
		t.Fatalf("attempts = %d, want 1 (401 must not retry)", got)
	}
}
