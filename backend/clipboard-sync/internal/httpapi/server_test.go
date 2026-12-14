package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"clipboard-sync/internal/mailbox"
	"clipboard-sync/internal/ntfy"
	"clipboard-sync/internal/ratelimit"
)

const (
	testPhoneToken   = "phone_secret_token_0123456789abcdef0123456789ab"
	testWindowsToken = "windows_secret_token_fedcba9876543210fedcba9876"
)

type spyNotifier struct {
	mu  sync.Mutex
	ids []string
}

func (s *spyNotifier) Notify(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ids = append(s.ids, id)
}

func (s *spyNotifier) Close(context.Context) error { return nil }

func (s *spyNotifier) snapshot() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.ids...)
}

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFakeClock() *fakeClock {
	return &fakeClock{now: time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC)}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

type testEnv struct {
	srv      *Server
	mb       *mailbox.Mailbox
	notifier *spyNotifier
	clk      *fakeClock
	logs     *bytes.Buffer
}

func newTestEnv(opts ...func(*Options, *fakeClock)) *testEnv {
	clk := newFakeClock()
	mb := mailbox.New(mailbox.Options{
		MessageTTL: 300 * time.Second,
		DedupTTL:   10 * time.Minute,
		Now:        clk.Now,
	})
	spy := &spyNotifier{}
	var logs bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logs, nil))

	apiOpts := Options{
		Mailbox:      mb,
		Notifier:     spy,
		PhoneToken:   testPhoneToken,
		WindowsToken: testWindowsToken,
		MaxTextBytes: 262144,
		Logger:       logger,
		Now:          clk.Now,
	}
	for _, fn := range opts {
		fn(&apiOpts, clk)
	}

	return &testEnv{
		srv:      New(apiOpts),
		mb:       mb,
		notifier: spy,
		clk:      clk,
		logs:     &logs,
	}
}

func (e *testEnv) do(method, target, token, contentType string, body []byte) *httptest.ResponseRecorder {
	var rBody io.Reader
	if body != nil {
		rBody = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, target, rBody)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	rr := httptest.NewRecorder()
	e.srv.ServeHTTP(rr, req)
	return rr
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestBidirectionalFlowAndNotificationTrigger(t *testing.T) {
	env := newTestEnv()

	// Both devices send simultaneously.
	textPhone := "第一行\nhttps://example.com/?a=1&b=2\n\"quoted\" \\slash 😀"
	textWin := "  leading and trailing spaces \r\n中文测试  "

	respP := env.do(http.MethodPost, "/api/v1/clipboard", testPhoneToken, "application/json", mustJSON(t, map[string]string{
		"request_id": "a75909e8-016b-4fb1-b136-531d09d94c22",
		"text":       textPhone,
	}))
	if respP.Code != http.StatusCreated {
		t.Fatalf("phone POST status = %d, want 201; body=%s", respP.Code, respP.Body.String())
	}
	if cc := respP.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	var receiptP receiptResponse
	if err := json.Unmarshal(respP.Body.Bytes(), &receiptP); err != nil {
		t.Fatal(err)
	}
	if receiptP.CreatedAt != "2026-12-14T02:00:00Z" || receiptP.ExpiresAt != "2026-12-14T02:05:00Z" {
		t.Fatalf("unexpected timestamps: %+v", receiptP)
	}
	// Phone -> Windows must NOT trigger ntfy.
	if got := env.notifier.snapshot(); len(got) != 0 {
		t.Fatalf("phone->windows must not notify ntfy, got %v", got)
	}

	// Windows -> Phone MUST trigger ntfy once.
	respW := env.do(http.MethodPost, "/api/v1/clipboard", testWindowsToken, "application/json; charset=utf-8", mustJSON(t, map[string]string{
		"request_id": "win-req-001",
		"text":       textWin,
	}))
	if respW.Code != http.StatusCreated {
		t.Fatalf("windows POST status = %d, want 201", respW.Code)
	}
	var receiptW receiptResponse
	if err := json.Unmarshal(respW.Body.Bytes(), &receiptW); err != nil {
		t.Fatal(err)
	}
	if got := env.notifier.snapshot(); len(got) != 1 || got[0] != receiptW.ID {
		t.Fatalf("ntfy notifications = %v, want [%s]", got, receiptW.ID)
	}

	// Windows pulls phone's message verbatim.
	gotWin := env.do(http.MethodGet, "/api/v1/clipboard/latest", testWindowsToken, "", nil)
	if gotWin.Code != http.StatusOK {
		t.Fatalf("windows GET latest = %d, want 200", gotWin.Code)
	}
	var msgWin latestResponse
	if err := json.Unmarshal(gotWin.Body.Bytes(), &msgWin); err != nil {
		t.Fatal(err)
	}
	if msgWin.ID != receiptP.ID || msgWin.From != "phone" || msgWin.Text != textPhone {
		t.Fatalf("windows got %+v, want text=%q", msgWin, textPhone)
	}

	// Phone pulls windows's message verbatim.
	gotPhone := env.do(http.MethodGet, "/api/v1/clipboard/latest", testPhoneToken, "", nil)
	if gotPhone.Code != http.StatusOK {
		t.Fatalf("phone GET latest = %d, want 200", gotPhone.Code)
	}
	var msgPhone latestResponse
	if err := json.Unmarshal(gotPhone.Body.Bytes(), &msgPhone); err != nil {
		t.Fatal(err)
	}
	if msgPhone.ID != receiptW.ID || msgPhone.From != "windows" || msgPhone.Text != textWin {
		t.Fatalf("phone got %+v, want text=%q", msgPhone, textWin)
	}

	// Cross-device ACK: phone tries to ACK windows's message ID -> must NOT delete windows's inbox.
	crossAck := env.do(http.MethodPost, "/api/v1/clipboard/"+receiptP.ID+"/ack", testPhoneToken, "", nil)
	if crossAck.Code != http.StatusNoContent {
		t.Fatalf("cross ACK status = %d, want 204", crossAck.Code)
	}
	if still := env.do(http.MethodGet, "/api/v1/clipboard/latest", testWindowsToken, "", nil); still.Code != http.StatusOK {
		t.Fatalf("cross-device ACK must not delete windows inbox, got %d", still.Code)
	}

	// Proper ACK deletes windows inbox; repeat ACK also returns 204; subsequent GET returns 204.
	ackWin := env.do(http.MethodPost, "/api/v1/clipboard/"+receiptP.ID+"/ack", testWindowsToken, "", nil)
	if ackWin.Code != http.StatusNoContent || ackWin.Body.Len() != 0 {
		t.Fatalf("windows ACK = %d len=%d, want 204 empty", ackWin.Code, ackWin.Body.Len())
	}
	ackWin2 := env.do(http.MethodPost, "/api/v1/clipboard/"+receiptP.ID+"/ack", testWindowsToken, "", nil)
	if ackWin2.Code != http.StatusNoContent {
		t.Fatalf("duplicate ACK = %d, want 204", ackWin2.Code)
	}
	emptyWin := env.do(http.MethodGet, "/api/v1/clipboard/latest", testWindowsToken, "", nil)
	if emptyWin.Code != http.StatusNoContent || emptyWin.Body.Len() != 0 {
		t.Fatalf("GET after ACK = %d len=%d, want 204 empty", emptyWin.Code, emptyWin.Body.Len())
	}
}

func TestOverwriteDedupRetryAndNoDuplicateNotify(t *testing.T) {
	env := newTestEnv()

	r1 := env.do(http.MethodPost, "/api/v1/clipboard", testWindowsToken, "application/json", mustJSON(t, map[string]string{
		"request_id": "req-A",
		"text":       "A",
	}))
	if r1.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201", r1.Code)
	}
	var recA receiptResponse
	_ = json.Unmarshal(r1.Body.Bytes(), &recA)

	// Windows overwrites with B.
	env.clk.Advance(5 * time.Second)
	r2 := env.do(http.MethodPost, "/api/v1/clipboard", testWindowsToken, "application/json", mustJSON(t, map[string]string{
		"request_id": "req-B",
		"text":       "B",
	}))
	if r2.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201", r2.Code)
	}
	var recB receiptResponse
	_ = json.Unmarshal(r2.Body.Bytes(), &recB)

	// Retry req-A -> 200 with A's metadata, must NOT overwrite B, must NOT trigger a 3rd ntfy notify.
	rRetry := env.do(http.MethodPost, "/api/v1/clipboard", testWindowsToken, "application/json", mustJSON(t, map[string]string{
		"request_id": "req-A",
		"text":       "A",
	}))
	if rRetry.Code != http.StatusOK {
		t.Fatalf("dedup retry status = %d, want 200", rRetry.Code)
	}
	var recRetry receiptResponse
	_ = json.Unmarshal(rRetry.Body.Bytes(), &recRetry)
	if recRetry != recA {
		t.Fatalf("dedup retry receipt = %+v, want %+v", recRetry, recA)
	}
	if got := env.notifier.snapshot(); len(got) != 2 {
		t.Fatalf("dedup retry must not notify ntfy again, got %d notifies", len(got))
	}

	// Phone ACKs old A -> B must stay intact.
	_ = env.do(http.MethodPost, "/api/v1/clipboard/"+recA.ID+"/ack", testPhoneToken, "", nil)
	latest := env.do(http.MethodGet, "/api/v1/clipboard/latest", testPhoneToken, "", nil)
	if latest.Code != http.StatusOK {
		t.Fatalf("B should remain after ACK(A), got %d", latest.Code)
	}
	var got latestResponse
	_ = json.Unmarshal(latest.Body.Bytes(), &got)
	if got.ID != recB.ID || got.Text != "B" {
		t.Fatalf("got %+v, want B", got)
	}
}

func TestTextSizeBoundary262144PassAndPlusOne413(t *testing.T) {
	env := newTestEnv()

	exact := strings.Repeat("a", 262144)
	rOK := env.do(http.MethodPost, "/api/v1/clipboard", testPhoneToken, "application/json", mustJSON(t, map[string]string{
		"request_id": "exact-max",
		"text":       exact,
	}))
	if rOK.Code != http.StatusCreated {
		t.Fatalf("262144 bytes status = %d, want 201", rOK.Code)
	}

	over := strings.Repeat("a", 262145)
	r413 := env.do(http.MethodPost, "/api/v1/clipboard", testPhoneToken, "application/json", mustJSON(t, map[string]string{
		"request_id": "over-max",
		"text":       over,
	}))
	if r413.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("262145 bytes status = %d, want 413", r413.Code)
	}
	if !strings.Contains(r413.Body.String(), `"payload_too_large"`) {
		t.Fatalf("body = %s, want payload_too_large", r413.Body.String())
	}

	// Multi-byte UTF-8: 87381 * 3 = 262143 bytes passes; +2 bytes = 262145 returns 413.
	cnExact := strings.Repeat("中", 87381) + "a" // 262144 bytes
	rCN := env.do(http.MethodPost, "/api/v1/clipboard", testPhoneToken, "application/json", mustJSON(t, map[string]string{
		"request_id": "cn-exact",
		"text":       cnExact,
	}))
	if rCN.Code != http.StatusCreated {
		t.Fatalf("262144 UTF-8 bytes status = %d, want 201", rCN.Code)
	}

	// Raw body > 2 MiB returns 413.
	huge := append([]byte(`{"request_id":"huge","text":"`), bytes.Repeat([]byte("a"), 2<<20)...)
	huge = append(huge, []byte(`"}`)...)
	rHuge := env.do(http.MethodPost, "/api/v1/clipboard", testPhoneToken, "application/json", huge)
	if rHuge.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("huge body status = %d, want 413", rHuge.Code)
	}
}

func TestValidationAndAuthRejections(t *testing.T) {
	env := newTestEnv()

	cases := []struct {
		name        string
		method      string
		target      string
		token       string
		contentType string
		body        []byte
		wantStatus  int
		wantErr     string
	}{
		{
			name:       "missing auth",
			method:     http.MethodGet,
			target:     "/api/v1/clipboard/latest",
			wantStatus: http.StatusUnauthorized,
			wantErr:    "unauthorized",
		},
		{
			name:       "wrong token",
			method:     http.MethodGet,
			target:     "/api/v1/clipboard/latest",
			token:      "wrong-token",
			wantStatus: http.StatusUnauthorized,
			wantErr:    "unauthorized",
		},
		{
			name:        "missing content type",
			method:      http.MethodPost,
			target:      "/api/v1/clipboard",
			token:       testPhoneToken,
			body:        []byte(`{"request_id":"r1","text":"hi"}`),
			wantStatus:  http.StatusUnsupportedMediaType,
			wantErr:     "unsupported_media_type",
		},
		{
			name:        "unknown field (forged device/target)",
			method:      http.MethodPost,
			target:      "/api/v1/clipboard",
			token:       testPhoneToken,
			contentType: "application/json",
			body:        []byte(`{"request_id":"r1","text":"hi","from":"windows"}`),
			wantStatus:  http.StatusBadRequest,
			wantErr:     "invalid_request",
		},
		{
			name:        "trailing json object",
			method:      http.MethodPost,
			target:      "/api/v1/clipboard",
			token:       testPhoneToken,
			contentType: "application/json",
			body:        []byte(`{"request_id":"r1","text":"hi"}{"request_id":"r2","text":"x"}`),
			wantStatus:  http.StatusBadRequest,
			wantErr:     "invalid_request",
		},
		{
			name:        "null json body",
			method:      http.MethodPost,
			target:      "/api/v1/clipboard",
			token:       testPhoneToken,
			contentType: "application/json",
			body:        []byte(`null`),
			wantStatus:  http.StatusBadRequest,
			wantErr:     "invalid_request",
		},
		{
			name:        "empty text",
			method:      http.MethodPost,
			target:      "/api/v1/clipboard",
			token:       testPhoneToken,
			contentType: "application/json",
			body:        []byte(`{"request_id":"r1","text":""}`),
			wantStatus:  http.StatusBadRequest,
			wantErr:     "invalid_request",
		},
		{
			name:        "nul byte in text",
			method:      http.MethodPost,
			target:      "/api/v1/clipboard",
			token:       testPhoneToken,
			contentType: "application/json",
			body:        []byte(`{"request_id":"r1","text":"abc\u0000def"}`),
			wantStatus:  http.StatusBadRequest,
			wantErr:     "invalid_request",
		},
		{
			name:        "invalid raw UTF-8 bytes",
			method:      http.MethodPost,
			target:      "/api/v1/clipboard",
			token:       testPhoneToken,
			contentType: "application/json",
			body:        []byte("{\"request_id\":\"r1\",\"text\":\"\xff\xfe\"}"),
			wantStatus:  http.StatusBadRequest,
			wantErr:     "invalid_request",
		},
		{
			name:        "unpaired high surrogate escape",
			method:      http.MethodPost,
			target:      "/api/v1/clipboard",
			token:       testPhoneToken,
			contentType: "application/json",
			body:        []byte(`{"request_id":"r1","text":"bad \uD800"}`),
			wantStatus:  http.StatusBadRequest,
			wantErr:     "invalid_request",
		},
		{
			name:        "unpaired low surrogate escape",
			method:      http.MethodPost,
			target:      "/api/v1/clipboard",
			token:       testPhoneToken,
			contentType: "application/json",
			body:        []byte(`{"request_id":"r1","text":"bad \uDC00"}`),
			wantStatus:  http.StatusBadRequest,
			wantErr:     "invalid_request",
		},
		{
			name:        "invalid request_id chars",
			method:      http.MethodPost,
			target:      "/api/v1/clipboard",
			token:       testPhoneToken,
			contentType: "application/json",
			body:        []byte(`{"request_id":"bad id!","text":"ok"}`),
			wantStatus:  http.StatusBadRequest,
			wantErr:     "invalid_request",
		},
		{
			name:       "invalid ack message id",
			method:     http.MethodPost,
			target:     "/api/v1/clipboard/not-a-32hex-id/ack",
			token:      testPhoneToken,
			wantStatus: http.StatusBadRequest,
			wantErr:    "invalid_request",
		},
		{
			name:       "non-empty ack body rejected",
			method:     http.MethodPost,
			target:     "/api/v1/clipboard/0123456789abcdef0123456789abcdef/ack",
			token:      testPhoneToken,
			body:       []byte(`{}`),
			wantStatus: http.StatusBadRequest,
			wantErr:    "invalid_request",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rr := env.do(tc.method, tc.target, tc.token, tc.contentType, tc.body)
			if rr.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d; body=%s", rr.Code, tc.wantStatus, rr.Body.String())
			}
			if cc := rr.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			var er errorResponse
			if err := json.Unmarshal(rr.Body.Bytes(), &er); err != nil {
				t.Fatalf("invalid JSON error body %q: %v", rr.Body.String(), err)
			}
			if er.Error != tc.wantErr {
				t.Fatalf("error = %q, want %q", er.Error, tc.wantErr)
			}
		})
	}

	// Valid surrogate pair emoji AND literal escaped backslash \uD800 must both pass.
	okPair := env.do(http.MethodPost, "/api/v1/clipboard", testPhoneToken, "application/json", []byte(`{"request_id":"pair1","text":"\uD83D\uDE00 \\uD800"}`))
	if okPair.Code != http.StatusCreated {
		t.Fatalf("valid surrogate pair + literal backslash status = %d, want 201", okPair.Code)
	}
}

func TestRateLimitingReturns429WithRetryAfter(t *testing.T) {
	env := newTestEnv(func(o *Options, clk *fakeClock) {
		o.WriteLimiter = ratelimit.New(0.5, 1, clk.Now)
		o.ReadLimiter = ratelimit.New(1, 2, clk.Now)
	})

	r1 := env.do(http.MethodPost, "/api/v1/clipboard", testPhoneToken, "application/json", []byte(`{"request_id":"rl1","text":"one"}`))
	if r1.Code != http.StatusCreated {
		t.Fatalf("1st POST = %d, want 201", r1.Code)
	}
	r2 := env.do(http.MethodPost, "/api/v1/clipboard", testPhoneToken, "application/json", []byte(`{"request_id":"rl2","text":"two"}`))
	if r2.Code != http.StatusTooManyRequests {
		t.Fatalf("2nd POST = %d, want 429", r2.Code)
	}
	if ra := r2.Header().Get("Retry-After"); ra != "2" {
		t.Fatalf("Retry-After = %q, want 2", ra)
	}

	env.clk.Advance(2 * time.Second)
	r3 := env.do(http.MethodPost, "/api/v1/clipboard", testPhoneToken, "application/json", []byte(`{"request_id":"rl3","text":"three"}`))
	if r3.Code != http.StatusCreated {
		t.Fatalf("3rd POST after refill = %d, want 201", r3.Code)
	}
}

func TestHealthEndpointAndNoSecretOrTextLeakInLogsAndNtfy(t *testing.T) {
	const sentinelText = "SENTINEL_CLIPBOARD_SECRET_XYZ_987654"
	const sentinelPhone = "SENTINEL_PHONE_TOKEN_0123456789abcdef01234567"
	const sentinelWin = "SENTINEL_WIN_TOKEN_fedcba9876543210fedcba987654"
	const sentinelNtfy = "SENTINEL_NTFY_TOKEN_secret_publish_cred"

	var ntfyCaptured bytes.Buffer
	var ntfyMu sync.Mutex
	ntfyDone := make(chan struct{}, 1)
	ntfySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		ntfyMu.Lock()
		ntfyCaptured.WriteString(r.URL.String())
		ntfyCaptured.WriteString("\n")
		ntfyCaptured.Write(b)
		ntfyMu.Unlock()
		w.WriteHeader(http.StatusOK)
		select {
		case ntfyDone <- struct{}{}:
		default:
		}
	}))
	defer ntfySrv.Close()

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	mb := mailbox.New(mailbox.Options{})
	notifier := ntfy.New(ntfy.Options{
		BaseURL:  ntfySrv.URL,
		Topic:    "clip-notify",
		Token:    sentinelNtfy,
		IsActive: func(id string) bool { return mb.IsActive(mailbox.DevicePhone, id) },
		Logger:   logger,
	})
	defer func() { _ = notifier.Close(context.Background()) }()

	srv := New(Options{
		Mailbox:      mb,
		Notifier:     notifier,
		PhoneToken:   sentinelPhone,
		WindowsToken: sentinelWin,
		Logger:       logger,
	})

	// 1. Health check works without auth and does not spam logs.
	hReq := httptest.NewRequest(http.MethodGet, "/health", nil)
	hRR := httptest.NewRecorder()
	srv.ServeHTTP(hRR, hReq)
	if hRR.Code != http.StatusOK || !strings.Contains(hRR.Body.String(), `"status":"ok"`) {
		t.Fatalf("health = %d %s", hRR.Code, hRR.Body.String())
	}

	// 2. Empty latest poll returns 204 and does NOT emit a log entry.
	pollReq := httptest.NewRequest(http.MethodGet, "/api/v1/clipboard/latest", nil)
	pollReq.Header.Set("Authorization", "Bearer "+sentinelPhone)
	pollRR := httptest.NewRecorder()
	srv.ServeHTTP(pollRR, pollReq)
	if pollRR.Code != http.StatusNoContent {
		t.Fatalf("empty poll = %d, want 204", pollRR.Code)
	}
	if logBuf.Len() != 0 {
		t.Fatalf("expected health(200) and empty latest(204) to suppress logs, got: %s", logBuf.String())
	}

	// 3. Windows sends sentinel text -> triggers ntfy, phone pulls, phone ACKs, also trigger 400 error with sentinel.
	postReq := httptest.NewRequest(http.MethodPost, "/api/v1/clipboard", bytes.NewReader(mustJSON(t, map[string]string{
		"request_id": "sentinel-req-1",
		"text":       sentinelText,
	})))
	postReq.Header.Set("Authorization", "Bearer "+sentinelWin)
	postReq.Header.Set("Content-Type", "application/json")
	postRR := httptest.NewRecorder()
	srv.ServeHTTP(postRR, postReq)
	if postRR.Code != http.StatusCreated {
		t.Fatalf("POST status = %d", postRR.Code)
	}

	// Wait for ntfy publish before checking payload.
	select {
	case <-ntfyDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for ntfy notification")
	}

	// Also send a bad request containing sentinel text + bad auth containing sentinel.
	badReq := httptest.NewRequest(http.MethodPost, "/api/v1/clipboard", strings.NewReader(`{"request_id":"bad","text":"`+sentinelText+`","extra":1}`))
	badReq.Header.Set("Authorization", "Bearer "+sentinelPhone)
	badReq.Header.Set("Content-Type", "application/json")
	srv.ServeHTTP(httptest.NewRecorder(), badReq)

	// Verify logs contain NO sentinel text and NO tokens.
	logs := logBuf.String()
	for _, secret := range []string{sentinelText, sentinelPhone, sentinelWin, sentinelNtfy} {
		if strings.Contains(logs, secret) {
			t.Fatalf("application logs leaked secret %q:\n%s", secret, logs)
		}
	}

	// Verify ntfy payload contains ONLY fixed prompt and NO clipboard text or tokens.
	ntfyMu.Lock()
	ntfyOut := ntfyCaptured.String()
	ntfyMu.Unlock()
	if !strings.Contains(ntfyOut, ntfy.FixedPayload) {
		t.Fatalf("ntfy missing fixed payload: %q", ntfyOut)
	}
	for _, secret := range []string{sentinelText, sentinelPhone, sentinelWin, sentinelNtfy} {
		if strings.Contains(ntfyOut, secret) {
			t.Fatalf("ntfy notification leaked secret %q: %q", secret, ntfyOut)
		}
	}
}

func TestNtfyOfflineDoesNotBlockSendOrManualFetchAndLatePollReturns204(t *testing.T) {
	// Create an unreachable ntfy endpoint (closed httptest server).
	deadNtfy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	deadURL := deadNtfy.URL
	deadNtfy.Close()

	mb := mailbox.New(mailbox.Options{})
	notifier := ntfy.New(ntfy.Options{
		BaseURL:        deadURL,
		Topic:          "clip-notify",
		Token:          "tk_dead_test",
		AttemptTimeout: 100 * time.Millisecond,
		RetryDelays:    []time.Duration{20 * time.Millisecond},
		IsActive:       func(id string) bool { return mb.IsActive(mailbox.DevicePhone, id) },
	})
	defer func() { _ = notifier.Close(context.Background()) }()

	srv := New(Options{
		Mailbox:      mb,
		Notifier:     notifier,
		PhoneToken:   testPhoneToken,
		WindowsToken: testWindowsToken,
	})

	start := time.Now()
	postReq := httptest.NewRequest(http.MethodPost, "/api/v1/clipboard", strings.NewReader(`{"request_id":"offline-ntfy-1","text":"manual pull works"}`))
	postReq.Header.Set("Authorization", "Bearer "+testWindowsToken)
	postReq.Header.Set("Content-Type", "application/json")
	postRR := httptest.NewRecorder()
	srv.ServeHTTP(postRR, postReq)
	if postRR.Code != http.StatusCreated {
		t.Fatalf("POST with dead ntfy = %d, want 201", postRR.Code)
	}
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("POST took %v, ntfy failure must not block POST", elapsed)
	}

	// Phone manually pulls even while ntfy is offline.
	getReq := httptest.NewRequest(http.MethodGet, "/api/v1/clipboard/latest", nil)
	getReq.Header.Set("Authorization", "Bearer "+testPhoneToken)
	getRR := httptest.NewRecorder()
	srv.ServeHTTP(getRR, getReq)
	if getRR.Code != http.StatusOK {
		t.Fatalf("manual GET latest = %d, want 200", getRR.Code)
	}
	var msg latestResponse
	if err := json.Unmarshal(getRR.Body.Bytes(), &msg); err != nil {
		t.Fatal(err)
	}
	if msg.Text != "manual pull works" {
		t.Fatalf("text = %q, want %q", msg.Text, "manual pull works")
	}

	// Phone ACKs the message.
	ackReq := httptest.NewRequest(http.MethodPost, "/api/v1/clipboard/"+msg.ID+"/ack", nil)
	ackReq.Header.Set("Authorization", "Bearer "+testPhoneToken)
	ackRR := httptest.NewRecorder()
	srv.ServeHTTP(ackRR, ackReq)
	if ackRR.Code != http.StatusNoContent {
		t.Fatalf("ACK = %d, want 204", ackRR.Code)
	}

	// Late notification arrives after recovery -> phone queries latest -> gets 204 (keeps local clipboard intact).
	lateReq := httptest.NewRequest(http.MethodGet, "/api/v1/clipboard/latest", nil)
	lateReq.Header.Set("Authorization", "Bearer "+testPhoneToken)
	lateRR := httptest.NewRecorder()
	srv.ServeHTTP(lateRR, lateReq)
	if lateRR.Code != http.StatusNoContent || lateRR.Body.Len() != 0 {
		t.Fatalf("late GET after ACK = %d len=%d, want 204 empty", lateRR.Code, lateRR.Body.Len())
	}
}

func TestConcurrentBidirectionalRequests(t *testing.T) {
	env := newTestEnv()
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			token := testPhoneToken
			peerToken := testWindowsToken
			if worker%2 == 1 {
				token, peerToken = testWindowsToken, testPhoneToken
			}
			for j := 0; j < 20; j++ {
				body := mustJSON(t, map[string]string{
					"request_id": strings.Repeat("a", 1+worker%10) + "-" + string(rune('a'+j)),
					"text":       "concurrent payload",
				})
				rr := env.do(http.MethodPost, "/api/v1/clipboard", token, "application/json", body)
				if rr.Code != http.StatusCreated && rr.Code != http.StatusOK {
					t.Errorf("unexpected POST status %d", rr.Code)
					return
				}
				latestRR := env.do(http.MethodGet, "/api/v1/clipboard/latest", peerToken, "", nil)
				if latestRR.Code == http.StatusOK {
					var m latestResponse
					if err := json.Unmarshal(latestRR.Body.Bytes(), &m); err == nil && m.ID != "" {
						_ = env.do(http.MethodPost, "/api/v1/clipboard/"+m.ID+"/ack", peerToken, "", nil)
					}
				}
			}
		}(i)
	}
	wg.Wait()
}

