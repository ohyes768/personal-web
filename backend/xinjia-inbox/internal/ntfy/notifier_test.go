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

// waitFor 轮询等待条件成立（每 5ms 采样），超时判失败；替代固定 sleep，
// 消除慢机 flaky。
func waitFor(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("condition not met within %v", timeout)
}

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
		BaseURL: srv.URL,
		Topic:   "xinjia-notify",
		Token:   "tk_secret_pub",
	})
	defer func() { _ = n.Close(context.Background()) }()

	n.Notify("msg-1")

	select {
	case got := <-gotCh:
		if got.method != http.MethodPost {
			t.Fatalf("method = %q, want POST", got.method)
		}
		if got.path != "/xinjia-notify" {
			t.Fatalf("path = %q, want /xinjia-notify", got.path)
		}
		if got.auth != "Bearer tk_secret_pub" {
			t.Fatalf("auth = %q, want Bearer token", got.auth)
		}
		if got.body != FixedPayload {
			t.Fatalf("body = %q, want %q", got.body, FixedPayload)
		}
		if got.body != "message_available" {
			t.Fatalf("payload = %q, want message_available", got.body)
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
			// 模拟超过 AttemptTimeout 的慢响应。
			select {
			case <-r.Context().Done():
			case <-time.After(500 * time.Millisecond):
			}
		case 2:
			// 模拟 429 + Retry-After: 1s（大于 20ms 测试退避）。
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
		Topic:          "xinjia-notify",
		Token:          "tk_never_log_this_secret",
		AttemptTimeout: 60 * time.Millisecond,
		RetryDelays:    []time.Duration{20 * time.Millisecond, 20 * time.Millisecond, 20 * time.Millisecond},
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
	if strings.Contains(logs, "tk_never_log_this_secret") || strings.Contains(logs, "xinjia-notify") {
		t.Fatalf("logs leaked ntfy token or topic: %s", logs)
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
		BaseURL: srv.URL,
		Topic:   "xinjia",
		Token:   "tk_secret",
	})
	defer func() { _ = n.Close(context.Background()) }()

	// 第一条 Notify 进入在途 HTTP 调用。
	n.Notify("msg-1")
	<-firstStarted

	// 在途期间连发 5 条；必须合并为 1 个待发提示。
	n.Notify("msg-2")
	n.Notify("msg-3")
	n.Notify("msg-4")
	n.Notify("msg-5")
	n.Notify("msg-6")

	close(releaseFirst)
	// 在途调用完成后，合并后的待发提示必须恰好再发布一次。
	waitFor(t, 2*time.Second, func() bool { return count.Load() >= 2 })
	// 负向断言窗口：合并正确的实现不会再有第 3 次发布。
	time.Sleep(200 * time.Millisecond)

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
		Topic:       "xinjia",
		Token:       "tk_bad",
		RetryDelays: []time.Duration{10 * time.Millisecond, 10 * time.Millisecond},
	})
	defer func() { _ = n.Close(context.Background()) }()

	n.Notify("msg-auth")
	waitFor(t, 2*time.Second, func() bool { return attempts.Load() >= 1 })
	// 负向断言窗口：401 不得重试，尝试数必须停在 1。
	time.Sleep(200 * time.Millisecond)

	if got := attempts.Load(); got != 1 {
		t.Fatalf("attempts = %d, want 1 (401 must not retry)", got)
	}
}

func TestNotifierServerRetriesAndRecovers(t *testing.T) {
	var attempts atomic.Int32
	doneCh := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if attempts.Add(1) >= 3 {
			w.WriteHeader(http.StatusOK)
			select {
			case <-doneCh:
			default:
				close(doneCh)
			}
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	n := New(Options{
		BaseURL:     srv.URL,
		Topic:       "xinjia",
		Token:       "tk_secret",
		RetryDelays: []time.Duration{5 * time.Millisecond, 5 * time.Millisecond, 5 * time.Millisecond},
	})
	defer func() { _ = n.Close(context.Background()) }()

	n.Notify("msg-5xx")
	select {
	case <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("attempts = %d, want recovery on 3rd attempt", attempts.Load())
	}
}

func TestNotifierCloseStopsWorker(t *testing.T) {
	var attempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	n := New(Options{
		BaseURL:     srv.URL,
		Topic:       "xinjia",
		Token:       "tk_secret",
		RetryDelays: []time.Duration{10 * time.Second, 10 * time.Second, 10 * time.Second},
	})
	n.Notify("msg-stuck")
	time.Sleep(50 * time.Millisecond)

	closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := n.Close(closeCtx); err != nil {
		t.Fatalf("close: %v", err)
	}

	// Close 后再 Notify 不得触发任何新请求。
	before := attempts.Load()
	n.Notify("msg-after-close")
	time.Sleep(80 * time.Millisecond)
	if got := attempts.Load(); got != before {
		t.Fatalf("attempts after close = %d, want %d", got, before)
	}
}
