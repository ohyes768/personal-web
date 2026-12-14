package api

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestValidateTextBoundaries(t *testing.T) {
	if err := ValidateText(""); !errors.Is(err, ErrEmptyText) {
		t.Fatalf("empty text err=%v, want ErrEmptyText", err)
	}
	if err := ValidateText("a\x00b"); !errors.Is(err, ErrContainsNUL) {
		t.Fatalf("NUL text err=%v, want ErrContainsNUL", err)
	}
	if err := ValidateText(string([]byte{0xff, 0xfe})); !errors.Is(err, ErrInvalidUTF8) {
		t.Fatalf("invalid UTF-8 err=%v, want ErrInvalidUTF8", err)
	}
	exact := strings.Repeat("a", MaxTextBytes)
	if err := ValidateText(exact); err != nil {
		t.Fatalf("exact 262144 bytes should pass, got %v", err)
	}
	over := exact + "a"
	if err := ValidateText(over); !errors.Is(err, ErrTextTooLarge) {
		t.Fatalf("262145 bytes err=%v, want ErrTextTooLarge", err)
	}
	// Preserve spaces, quotes, backslashes, newlines, Chinese, and Emoji.
	rich := "  第一行 \"quoted\" \\path\\\r\n第二行 🚀🔥\t "
	if err := ValidateText(rich); err != nil {
		t.Fatalf("rich UTF-8 text should pass: %v", err)
	}
}

func TestClientSendLatestAckAndDedup(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	nas := NewMockNAS(func() time.Time { return now })
	defer nas.Close()

	client, err := nas.NewWindowsClient()
	if err != nil {
		t.Fatalf("NewWindowsClient: %v", err)
	}

	ctx := context.Background()

	// Empty inbox -> 204 -> nil, nil
	msg, err := client.Latest(ctx)
	if err != nil || msg != nil {
		t.Fatalf("empty Latest = (%+v, %v), want (nil, nil)", msg, err)
	}
	if err := client.TestConnection(ctx); err != nil {
		t.Fatalf("TestConnection on 204: %v", err)
	}

	// Send text and verify retry dedup (201 then 200 with same receipt ID).
	reqID, err := NewRequestID()
	if err != nil || !IsValidHexID(reqID) {
		t.Fatalf("NewRequestID = (%q, %v)", reqID, err)
	}
	sample := "中文测试 🚀 \"quote\" \\slash\\\nhttps://example.com/?a=1&b=2"
	r1, err := client.Send(ctx, reqID, sample)
	if err != nil || r1.Deduplicated {
		t.Fatalf("first Send = (%+v, %v), want created", r1, err)
	}
	r2, err := client.Send(ctx, reqID, sample)
	if err != nil || !r2.Deduplicated || r2.ID != r1.ID {
		t.Fatalf("retry Send = (%+v, %v), want dedup ID=%s", r2, err, r1.ID)
	}

	phoneMsg := nas.PhoneInbox()
	if phoneMsg == nil || phoneMsg.Text != sample {
		t.Fatalf("phone inbox mismatch: %+v", phoneMsg)
	}

	// Phone -> Windows: Latest, TestConnection (does not ACK), then Ack.
	sent := nas.PhoneSend("手机发来的内容\nhttps://example.org/ 👍")
	if err := client.TestConnection(ctx); err != nil {
		t.Fatalf("TestConnection on 200: %v", err)
	}
	if nas.AckCount != 0 {
		t.Fatalf("TestConnection must not ACK, AckCount=%d", nas.AckCount)
	}

	got, err := client.Latest(ctx)
	if err != nil || got == nil || got.ID != sent.ID || got.Text != sent.Text || got.From != "phone" {
		t.Fatalf("Latest = (%+v, %v), want %+v", got, err, sent)
	}
	if err := client.Ack(ctx, got.ID); err != nil {
		t.Fatalf("Ack: %v", err)
	}
	after, err := client.Latest(ctx)
	if err != nil || after != nil {
		t.Fatalf("Latest after Ack = (%+v, %v), want nil", after, err)
	}
}

func TestClientErrorClassificationAndSafety(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	nas := NewMockNAS(func() time.Time { return now })
	defer nas.Close()

	client, err := nas.NewWindowsClient()
	if err != nil {
		t.Fatalf("NewWindowsClient: %v", err)
	}
	ctx := context.Background()

	cases := []struct {
		name           string
		handler        func(w http.ResponseWriter, r *http.Request) bool
		wantKind       ErrorKind
		wantStatus     int
		wantRetryAfter time.Duration
	}{
		{
			name: "401 unauthorized non-json proxy page",
			handler: func(w http.ResponseWriter, r *http.Request) bool {
				w.Header().Set("Content-Type", "text/html")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte("<html><body>SECRET_PROXY_TEXT</body></html>"))
				return true
			},
			wantKind:   ErrKindAuth,
			wantStatus: http.StatusUnauthorized,
		},
		{
			name: "403 forbidden",
			handler: func(w http.ResponseWriter, r *http.Request) bool {
				w.WriteHeader(http.StatusForbidden)
				return true
			},
			wantKind:   ErrKindAuth,
			wantStatus: http.StatusForbidden,
		},
		{
			name: "302 redirect blocked",
			handler: func(w http.ResponseWriter, r *http.Request) bool {
				w.Header().Set("Location", "https://evil.example.com/")
				w.WriteHeader(http.StatusFound)
				return true
			},
			wantKind:   ErrKindRedirect,
			wantStatus: http.StatusFound,
		},
		{
			name: "404 not found",
			handler: func(w http.ResponseWriter, r *http.Request) bool {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte("404 page not found"))
				return true
			},
			wantKind:   ErrKindNotFound,
			wantStatus: http.StatusNotFound,
		},
		{
			name: "429 rate limited delta seconds",
			handler: func(w http.ResponseWriter, r *http.Request) bool {
				w.Header().Set("Retry-After", "7")
				w.WriteHeader(http.StatusTooManyRequests)
				return true
			},
			wantKind:       ErrKindRateLimited,
			wantStatus:     http.StatusTooManyRequests,
			wantRetryAfter: 7 * time.Second,
		},
		{
			name: "429 rate limited HTTP date",
			handler: func(w http.ResponseWriter, r *http.Request) bool {
				w.Header().Set("Retry-After", now.Add(12*time.Second).Format(http.TimeFormat))
				w.WriteHeader(http.StatusTooManyRequests)
				return true
			},
			wantKind:       ErrKindRateLimited,
			wantStatus:     http.StatusTooManyRequests,
			wantRetryAfter: 12 * time.Second,
		},
		{
			name: "502 bad gateway HTML",
			handler: func(w http.ResponseWriter, r *http.Request) bool {
				w.Header().Set("Content-Type", "text/html")
				w.WriteHeader(http.StatusBadGateway)
				_, _ = w.Write([]byte("<html>502 Bad Gateway</html>"))
				return true
			},
			wantKind:   ErrKindTransient,
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "200 HTML page rejected as protocol error",
			handler: func(w http.ResponseWriter, r *http.Request) bool {
				w.Header().Set("Content-Type", "text/html")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("<html>login</html>"))
				return true
			},
			wantKind:   ErrKindProtocol,
			wantStatus: http.StatusOK,
		},
		{
			name: "200 invalid sender rejected",
			handler: func(w http.ResponseWriter, r *http.Request) bool {
				writeJSON(w, http.StatusOK, latestPayload{
					ID:        "9f5299069dc041dc91b161a2af0821ca",
					From:      "windows",
					Text:      "hi",
					CreatedAt: now.Format(time.RFC3339),
					ExpiresAt: now.Add(time.Minute).Format(time.RFC3339),
				})
				return true
			},
			wantKind:   ErrKindProtocol,
			wantStatus: http.StatusOK,
		},
		{
			name: "200 oversized response body > 2 MiB rejected",
			handler: func(w http.ResponseWriter, r *http.Request) bool {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(strings.Repeat("x", MaxResponseBodyBytes+10)))
				return true
			},
			wantKind:   ErrKindProtocol,
			wantStatus: http.StatusOK,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			nas.OverrideHandler = tc.handler
			_, err := client.Latest(ctx)
			var ae *APIError
			if !errors.As(err, &ae) {
				t.Fatalf("expected *APIError, got %v", err)
			}
			if ae.Kind != tc.wantKind || ae.StatusCode != tc.wantStatus {
				t.Fatalf("got kind=%s status=%d, want kind=%s status=%d", ae.Kind, ae.StatusCode, tc.wantKind, tc.wantStatus)
			}
			if tc.wantRetryAfter > 0 && ae.RetryAfter != tc.wantRetryAfter {
				t.Fatalf("got RetryAfter=%v, want %v", ae.RetryAfter, tc.wantRetryAfter)
			}
			if strings.Contains(ae.Error(), "SECRET_PROXY_TEXT") {
				t.Fatalf("error message leaked response body: %s", ae.Error())
			}
		})
	}
}

func TestClientRejectsUntrustedTLSCertificate(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	// Default transport (no custom CA) MUST fail TLS verification against self-signed test cert.
	client, err := NewClient(ClientOptions{
		ServerURL: srv.URL,
		Token:     "test_token_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ",
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	err = client.TestConnection(context.Background())
	kind, ok := KindOf(err)
	if !ok || kind != ErrKindTLS {
		t.Fatalf("expected ErrKindTLS for self-signed cert, got kind=%q err=%v", kind, err)
	}
}
