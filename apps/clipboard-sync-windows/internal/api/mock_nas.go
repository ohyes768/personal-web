package api

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"time"
)

// MockNAS implements the NAS clipboard-sync HTTP API over HTTPS (httptest.NewTLSServer)
// for protocol, sync state-machine, and end-to-end client testing without a phone or NAS.
type MockNAS struct {
	Server       *httptest.Server
	WindowsToken string
	PhoneToken   string

	mu           sync.Mutex
	now          func() time.Time
	ttl          time.Duration
	windowsInbox *Message
	phoneInbox   *Message
	dedup        map[string]Receipt // key: device + ":" + request_id

	// Test inspection counters & fault hooks.
	SendCount   int
	LatestCount int
	AckCount    int
	LastAckID   string

	OverrideHandler func(w http.ResponseWriter, r *http.Request) bool
}

// NewMockNAS starts an HTTPS mock NAS server implementing the exact NAS plan contract.
func NewMockNAS(now func() time.Time) *MockNAS {
	if now == nil {
		now = time.Now
	}
	m := &MockNAS{
		WindowsToken: "mock_windows_token_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ",
		PhoneToken:   "mock_phone_token_9876543210_ZYXWVUTSRQPONMLKJIHGFEDCBA",
		now:          now,
		ttl:          5 * time.Minute,
		dedup:        make(map[string]Receipt),
	}
	m.Server = httptest.NewTLSServer(http.HandlerFunc(m.serveHTTP))
	return m
}

// Close shuts down the mock TLS server.
func (m *MockNAS) Close() {
	if m.Server != nil {
		m.Server.Close()
	}
}

// NewWindowsClient creates an api.Client pre-wired to this MockNAS using its test CA transport.
func (m *MockNAS) NewWindowsClient() (*Client, error) {
	return NewClient(ClientOptions{
		ServerURL: m.Server.URL,
		Token:     m.WindowsToken,
		Transport: m.Server.Client().Transport,
		Now:       m.now,
	})
}

// PhoneSend simulates the phone uploading text into the Windows inbox.
func (m *MockNAS) PhoneSend(text string) Message {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now().UTC()
	msg := Message{
		ID:        randomHex32(),
		From:      "phone",
		Text:      text,
		CreatedAt: now,
		ExpiresAt: now.Add(m.ttl),
	}
	m.windowsInbox = &msg
	return msg
}

// SetWindowsInboxMessage directly sets a custom message in the Windows inbox (e.g. custom ID/expiry).
func (m *MockNAS) SetWindowsInboxMessage(msg *Message) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if msg == nil {
		m.windowsInbox = nil
		return
	}
	cp := *msg
	m.windowsInbox = &cp
}

// PhoneInbox returns a snapshot of the phone inbox (messages sent by Windows).
func (m *MockNAS) PhoneInbox() *Message {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.phoneInbox == nil {
		return nil
	}
	if !m.now().UTC().Before(m.phoneInbox.ExpiresAt) {
		m.phoneInbox = nil
		return nil
	}
	cp := *m.phoneInbox
	return &cp
}

// WindowsInbox returns a snapshot of the Windows inbox.
func (m *MockNAS) WindowsInbox() *Message {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.windowsInbox == nil {
		return nil
	}
	if !m.now().UTC().Before(m.windowsInbox.ExpiresAt) {
		m.windowsInbox = nil
		return nil
	}
	cp := *m.windowsInbox
	return &cp
}

func (m *MockNAS) serveHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")

	m.mu.Lock()
	hook := m.OverrideHandler
	m.mu.Unlock()
	if hook != nil && hook(w, r) {
		return
	}

	device, ok := m.authenticate(r)
	if !ok {
		writeJSONError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	switch {
	case r.Method == http.MethodPost && r.URL.Path == "/api/v1/clipboard":
		m.handleSend(w, r, device)
	case r.Method == http.MethodGet && r.URL.Path == "/api/v1/clipboard/latest":
		m.handleLatest(w, device)
	case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/api/v1/clipboard/") && strings.HasSuffix(r.URL.Path, "/ack"):
		id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/api/v1/clipboard/"), "/ack")
		m.handleAck(w, device, id)
	default:
		writeJSONError(w, http.StatusNotFound, "not_found")
	}
}

func (m *MockNAS) authenticate(r *http.Request) (string, bool) {
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "Bearer ") {
		return "", false
	}
	tok := strings.TrimPrefix(auth, "Bearer ")
	if subtle.ConstantTimeCompare([]byte(tok), []byte(m.WindowsToken)) == 1 {
		return "windows", true
	}
	if subtle.ConstantTimeCompare([]byte(tok), []byte(m.PhoneToken)) == 1 {
		return "phone", true
	}
	return "", false
}

func (m *MockNAS) handleSend(w http.ResponseWriter, r *http.Request, sender string) {
	ct := r.Header.Get("Content-Type")
	if !strings.HasPrefix(strings.ToLower(ct), "application/json") {
		writeJSONError(w, http.StatusUnsupportedMediaType, "unsupported_media_type")
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, MaxResponseBodyBytes+1))
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request")
		return
	}
	if len(body) > MaxResponseBodyBytes {
		writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large")
		return
	}
	var req sendRequestPayload
	if err := decodeSingleJSON(body, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request")
		return
	}
	if req.RequestID == "" || len(req.RequestID) > 64 {
		writeJSONError(w, http.StatusBadRequest, "invalid_request")
		return
	}
	if err := ValidateText(req.Text); err != nil {
		if errors.Is(err, ErrTextTooLarge) {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large")
			return
		}
		writeJSONError(w, http.StatusBadRequest, "invalid_request")
		return
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	m.SendCount++
	key := sender + ":" + req.RequestID
	if prev, hit := m.dedup[key]; hit {
		writeJSON(w, http.StatusOK, receiptPayload{
			ID:        prev.ID,
			CreatedAt: prev.CreatedAt.Format(time.RFC3339),
			ExpiresAt: prev.ExpiresAt.Format(time.RFC3339),
		})
		return
	}

	now := m.now().UTC()
	msg := Message{
		ID:        randomHex32(),
		From:      sender,
		Text:      req.Text,
		CreatedAt: now,
		ExpiresAt: now.Add(m.ttl),
	}
	if sender == "windows" {
		m.phoneInbox = &msg
	} else {
		m.windowsInbox = &msg
	}
	rcpt := Receipt{
		ID:        msg.ID,
		CreatedAt: msg.CreatedAt,
		ExpiresAt: msg.ExpiresAt,
	}
	m.dedup[key] = rcpt
	writeJSON(w, http.StatusCreated, receiptPayload{
		ID:        rcpt.ID,
		CreatedAt: rcpt.CreatedAt.Format(time.RFC3339),
		ExpiresAt: rcpt.ExpiresAt.Format(time.RFC3339),
	})
}

func (m *MockNAS) handleLatest(w http.ResponseWriter, recipient string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.LatestCount++
	now := m.now().UTC()

	var slot **Message
	if recipient == "windows" {
		slot = &m.windowsInbox
	} else {
		slot = &m.phoneInbox
	}
	if *slot == nil || !now.Before((*slot).ExpiresAt) {
		*slot = nil
		w.WriteHeader(http.StatusNoContent)
		return
	}
	msg := **slot
	writeJSON(w, http.StatusOK, latestPayload{
		ID:        msg.ID,
		From:      msg.From,
		Text:      msg.Text,
		CreatedAt: msg.CreatedAt.Format(time.RFC3339),
		ExpiresAt: msg.ExpiresAt.Format(time.RFC3339),
	})
}

func (m *MockNAS) handleAck(w http.ResponseWriter, recipient, id string) {
	if !IsValidHexID(id) {
		writeJSONError(w, http.StatusBadRequest, "invalid_request")
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.AckCount++
	m.LastAckID = id
	now := m.now().UTC()

	var slot **Message
	if recipient == "windows" {
		slot = &m.windowsInbox
	} else {
		slot = &m.phoneInbox
	}
	if *slot != nil {
		if !now.Before((*slot).ExpiresAt) || (*slot).ID == id {
			*slot = nil
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeJSONError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, errorPayload{Error: code})
}

func randomHex32() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
