package httpapi

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"clipboard-sync/internal/mailbox"
	"clipboard-sync/internal/ntfy"
	"clipboard-sync/internal/ratelimit"
)

const (
	// MaxBodyBytes caps the raw HTTP request body at 2 MiB (leaving headroom for JSON escaping).
	MaxBodyBytes    int64 = 2 << 20
	maxAckBodyBytes int64 = 1024
)

// Options configures the HTTP API handler.
type Options struct {
	Mailbox      *mailbox.Mailbox
	Notifier     ntfy.Publisher
	PhoneToken   string
	WindowsToken string
	MaxTextBytes int
	WriteLimiter *ratelimit.Limiter
	ReadLimiter  *ratelimit.Limiter
	Logger       *slog.Logger
	Now          func() time.Time
}

// Server serves the clipboard-sync HTTP API.
type Server struct {
	mailbox      *mailbox.Mailbox
	notifier     ntfy.Publisher
	phoneToken   []byte
	windowsToken []byte
	maxTextBytes int
	writeLimiter *ratelimit.Limiter
	readLimiter  *ratelimit.Limiter
	logger       *slog.Logger
	now          func() time.Time
}

// New constructs a Server.
func New(opts Options) *Server {
	maxText := opts.MaxTextBytes
	if maxText <= 0 {
		maxText = 262144
	}
	notifier := opts.Notifier
	if notifier == nil {
		notifier = ntfy.NoopPublisher{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Server{
		mailbox:      opts.Mailbox,
		notifier:     notifier,
		phoneToken:   []byte(opts.PhoneToken),
		windowsToken: []byte(opts.WindowsToken),
		maxTextBytes: maxText,
		writeLimiter: opts.WriteLimiter,
		readLimiter:  opts.ReadLimiter,
		logger:       logger,
		now:          nowFn,
	}
}

type logRecord struct {
	route     string
	device    string
	status    int
	errorCode string
	suppress  bool
}

// ServeHTTP dispatches all HTTP routes with strict error formatting and redacted logging.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := s.now()
	rec := &logRecord{
		route:  "unmatched",
		device: "anonymous",
		status: http.StatusOK,
	}

	defer func() {
		if rec.suppress {
			return
		}
		durMs := s.now().Sub(start).Milliseconds()
		if durMs < 0 {
			durMs = 0
		}
		attrs := []any{
			"method", r.Method,
			"route", rec.route,
			"device", rec.device,
			"status", rec.status,
			"duration_ms", durMs,
		}
		if rec.errorCode != "" {
			attrs = append(attrs, "error_code", rec.errorCode)
		}
		if rec.status >= 500 {
			s.logger.Error("http request", attrs...)
		} else {
			s.logger.Info("http request", attrs...)
		}
	}()

	path := r.URL.Path

	switch {
	case path == "/health":
		rec.route = "/health"
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			s.writeMethodNotAllowed(w, rec, "GET, HEAD")
			return
		}
		s.handleHealth(w, r, rec)

	case path == "/api/v1/clipboard":
		rec.route = "/api/v1/clipboard"
		if r.Method != http.MethodPost {
			s.writeMethodNotAllowed(w, rec, http.MethodPost)
			return
		}
		s.handlePostClipboard(w, r, rec)

	case path == "/api/v1/clipboard/latest":
		rec.route = "/api/v1/clipboard/latest"
		if r.Method != http.MethodGet {
			s.writeMethodNotAllowed(w, rec, http.MethodGet)
			return
		}
		s.handleGetLatest(w, r, rec)

	case strings.HasPrefix(path, "/api/v1/clipboard/") && strings.HasSuffix(path, "/ack"):
		rest := strings.TrimPrefix(path, "/api/v1/clipboard/")
		id := strings.TrimSuffix(rest, "/ack")
		if strings.Contains(id, "/") {
			s.writeError(w, rec, http.StatusNotFound, "not_found")
			return
		}
		rec.route = "/api/v1/clipboard/{id}/ack"
		if r.Method != http.MethodPost {
			s.writeMethodNotAllowed(w, rec, http.MethodPost)
			return
		}
		s.handleAck(w, r, rec, id)

	default:
		s.writeError(w, rec, http.StatusNotFound, "not_found")
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request, rec *logRecord) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	rec.status = http.StatusOK
	rec.suppress = true
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write([]byte(`{"status":"ok"}` + "\n"))
}

type uploadRequest struct {
	RequestID *string `json:"request_id"`
	Text      *string `json:"text"`
}

type receiptResponse struct {
	ID        string `json:"id"`
	CreatedAt string `json:"created_at"`
	ExpiresAt string `json:"expires_at"`
}

type latestResponse struct {
	ID        string `json:"id"`
	From      string `json:"from"`
	Text      string `json:"text"`
	CreatedAt string `json:"created_at"`
	ExpiresAt string `json:"expires_at"`
}

type errorResponse struct {
	Error string `json:"error"`
}

func (s *Server) handlePostClipboard(w http.ResponseWriter, r *http.Request, rec *logRecord) {
	dev, ok := s.authenticate(r)
	if !ok {
		w.Header().Set("WWW-Authenticate", "Bearer")
		s.writeError(w, rec, http.StatusUnauthorized, "unauthorized")
		return
	}
	rec.device = string(dev)

	if s.writeLimiter != nil {
		if allowed, retryAfter := s.writeLimiter.Allow(string(dev)); !allowed {
			s.writeRateLimited(w, rec, retryAfter)
			return
		}
	}

	if !isJSONContentType(r.Header.Get("Content-Type")) {
		s.writeError(w, rec, http.StatusUnsupportedMediaType, "unsupported_media_type")
		return
	}

	limited := http.MaxBytesReader(w, r.Body, MaxBodyBytes)
	raw, err := io.ReadAll(limited)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			s.writeError(w, rec, http.StatusRequestEntityTooLarge, "payload_too_large")
			return
		}
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}

	if !utf8.Valid(raw) || hasUnpairedSurrogate(raw) {
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}

	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}

	var payload uploadRequest
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&payload); err != nil {
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}
	// Reject any trailing JSON tokens after the single root object.
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}

	if payload.RequestID == nil || payload.Text == nil {
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}

	reqID := *payload.RequestID
	text := *payload.Text

	if !isValidRequestID(reqID) {
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}
	if len(text) == 0 {
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}
	if len(text) > s.maxTextBytes {
		s.writeError(w, rec, http.StatusRequestEntityTooLarge, "payload_too_large")
		return
	}
	if strings.IndexByte(text, 0) >= 0 || !utf8.ValidString(text) {
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}

	receipt, created, err := s.mailbox.Put(dev, reqID, text)
	if err != nil {
		s.writeError(w, rec, http.StatusInternalServerError, "internal_error")
		return
	}

	if created && dev.Other() == mailbox.DevicePhone {
		s.notifier.Notify(receipt.ID)
	}

	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	s.writeJSON(w, rec, status, receiptResponse{
		ID:        receipt.ID,
		CreatedAt: receipt.CreatedAt.UTC().Format(time.RFC3339),
		ExpiresAt: receipt.ExpiresAt.UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleGetLatest(w http.ResponseWriter, r *http.Request, rec *logRecord) {
	dev, ok := s.authenticate(r)
	if !ok {
		w.Header().Set("WWW-Authenticate", "Bearer")
		s.writeError(w, rec, http.StatusUnauthorized, "unauthorized")
		return
	}
	rec.device = string(dev)

	if s.readLimiter != nil {
		if allowed, retryAfter := s.readLimiter.Allow(string(dev)); !allowed {
			s.writeRateLimited(w, rec, retryAfter)
			return
		}
	}

	msg, found := s.mailbox.Latest(dev)
	if !found {
		w.Header().Set("Cache-Control", "no-store")
		rec.status = http.StatusNoContent
		rec.suppress = true // Suppress routine 2s empty polling logs.
		w.WriteHeader(http.StatusNoContent)
		return
	}

	s.writeJSON(w, rec, http.StatusOK, latestResponse{
		ID:        msg.ID,
		From:      string(msg.From),
		Text:      msg.Text,
		CreatedAt: msg.CreatedAt.UTC().Format(time.RFC3339),
		ExpiresAt: msg.ExpiresAt.UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleAck(w http.ResponseWriter, r *http.Request, rec *logRecord, id string) {
	dev, ok := s.authenticate(r)
	if !ok {
		w.Header().Set("WWW-Authenticate", "Bearer")
		s.writeError(w, rec, http.StatusUnauthorized, "unauthorized")
		return
	}
	rec.device = string(dev)

	if s.readLimiter != nil {
		if allowed, retryAfter := s.readLimiter.Allow(string(dev)); !allowed {
			s.writeRateLimited(w, rec, retryAfter)
			return
		}
	}

	if !isValidMessageID(id) {
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}

	if r.Body != nil {
		limited := http.MaxBytesReader(w, r.Body, maxAckBodyBytes)
		body, err := io.ReadAll(limited)
		if err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				s.writeError(w, rec, http.StatusRequestEntityTooLarge, "payload_too_large")
				return
			}
			s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
			return
		}
		if len(body) > 0 {
			s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
			return
		}
	}

	_ = s.mailbox.Ack(dev, id)
	w.Header().Set("Cache-Control", "no-store")
	rec.status = http.StatusNoContent
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) authenticate(r *http.Request) (mailbox.Device, bool) {
	auth := r.Header.Get("Authorization")
	if auth == "" {
		return "", false
	}
	scheme, token, ok := strings.Cut(auth, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") || token == "" || strings.ContainsAny(token, " \t\r\n") {
		return "", false
	}

	raw := []byte(token)
	matchPhone := subtle.ConstantTimeCompare(raw, s.phoneToken) == 1
	matchWindows := subtle.ConstantTimeCompare(raw, s.windowsToken) == 1
	if matchPhone {
		return mailbox.DevicePhone, true
	}
	if matchWindows {
		return mailbox.DeviceWindows, true
	}
	return "", false
}

func (s *Server) writeJSON(w http.ResponseWriter, rec *logRecord, status int, v any) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		s.writeError(w, rec, http.StatusInternalServerError, "internal_error")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	rec.status = status
	w.WriteHeader(status)
	_, _ = w.Write(buf.Bytes())
}

func (s *Server) writeError(w http.ResponseWriter, rec *logRecord, status int, code string) {
	rec.errorCode = code
	s.writeJSON(w, rec, status, errorResponse{Error: code})
}

func (s *Server) writeRateLimited(w http.ResponseWriter, rec *logRecord, retryAfter time.Duration) {
	secs := int(retryAfter.Seconds())
	if secs < 1 {
		secs = 1
	}
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	s.writeError(w, rec, http.StatusTooManyRequests, "rate_limited")
}

func (s *Server) writeMethodNotAllowed(w http.ResponseWriter, rec *logRecord, allow string) {
	w.Header().Set("Allow", allow)
	s.writeError(w, rec, http.StatusMethodNotAllowed, "method_not_allowed")
}

func isJSONContentType(ct string) bool {
	if ct == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil {
		return false
	}
	return strings.EqualFold(mediaType, "application/json")
}

func isValidRequestID(id string) bool {
	if len(id) < 1 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		isDigit := c >= '0' && c <= '9'
		if !isAlpha && !isDigit && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

func isValidMessageID(id string) bool {
	if len(id) != 32 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// hasUnpairedSurrogate scans raw JSON string literals for \uD800..\uDFFF escapes that do
// not form a valid UTF-16 surrogate pair, preventing encoding/json from silently coercing
// them into U+FFFD.
func hasUnpairedSurrogate(raw []byte) bool {
	inString := false
	for i := 0; i < len(raw); i++ {
		b := raw[i]
		if !inString {
			if b == '"' {
				inString = true
			}
			continue
		}
		if b == '"' {
			inString = false
			continue
		}
		if b != '\\' {
			continue
		}
		if i+1 >= len(raw) {
			return false
		}
		if raw[i+1] != 'u' {
			i++ // skip escaped character
			continue
		}
		if i+6 > len(raw) {
			return false
		}
		u, ok := parseHex4(raw[i+2 : i+6])
		if !ok {
			return false
		}
		i += 5
		if u >= 0xD800 && u <= 0xDBFF {
			if i+6 >= len(raw) || raw[i+1] != '\\' || raw[i+2] != 'u' {
				return true
			}
			low, ok := parseHex4(raw[i+3 : i+7])
			if !ok || low < 0xDC00 || low > 0xDFFF {
				return true
			}
			i += 6
		} else if u >= 0xDC00 && u <= 0xDFFF {
			return true
		}
	}
	return false
}

func parseHex4(b []byte) (uint16, bool) {
	if len(b) != 4 {
		return 0, false
	}
	var v uint16
	for i := 0; i < 4; i++ {
		c := b[i]
		var d uint16
		switch {
		case c >= '0' && c <= '9':
			d = uint16(c - '0')
		case c >= 'a' && c <= 'f':
			d = uint16(c-'a') + 10
		case c >= 'A' && c <= 'F':
			d = uint16(c-'A') + 10
		default:
			return 0, false
		}
		v = (v << 4) | d
	}
	return v, true
}
