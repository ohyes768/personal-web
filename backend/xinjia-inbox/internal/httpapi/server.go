// Package httpapi 实现「信夹」HTTP 接口：内网写入、手机增量拉取与探活。
//
// 所有业务响应均带 Cache-Control: no-store 与 application/json; charset=utf-8，
// 时间字段为 RFC 3339 UTC。日志只输出方法、路由、状态码与耗时，
// 严禁出现消息内容、Bearer 令牌与 ntfy 主题。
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
	"unicode"
	"unicode/utf8"

	"xinjia-inbox/internal/config"
	"xinjia-inbox/internal/ntfy"
	"xinjia-inbox/internal/ratelimit"
	"xinjia-inbox/internal/store"
)

const (
	// DefaultLimit 是 GET /api/v1/messages 的默认分页大小。
	DefaultLimit = 50
	// MaxLimit 是分页上限。
	MaxLimit = 100

	maxTitleRunes     = 120
	maxSummaryRunes   = 240
	maxChannelRunes   = 16
	maxSourceRunes    = 64
	maxDedupeKeyRunes = 128
)

// Options 配置 HTTP API handler。
type Options struct {
	Store        *store.Store
	Notifier     ntfy.Publisher
	WriteToken   string
	PhoneToken   string
	MaxBodyBytes int
	WriteLimiter *ratelimit.Limiter
	ReadLimiter  *ratelimit.Limiter
	Logger       *slog.Logger
	Now          func() time.Time
}

// Server 提供「信夹」HTTP API。
type Server struct {
	store        *store.Store
	notifier     ntfy.Publisher
	writeToken   []byte
	phoneToken   []byte
	maxBodyBytes int
	writeLimiter *ratelimit.Limiter
	readLimiter  *ratelimit.Limiter
	logger       *slog.Logger
	now          func() time.Time
}

// New 构造 Server。
func New(opts Options) *Server {
	maxBody := opts.MaxBodyBytes
	if maxBody <= 0 {
		maxBody = config.DefaultMaxBodyBytes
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
		store:        opts.Store,
		notifier:     notifier,
		writeToken:   []byte(opts.WriteToken),
		phoneToken:   []byte(opts.PhoneToken),
		maxBodyBytes: maxBody,
		writeLimiter: opts.WriteLimiter,
		readLimiter:  opts.ReadLimiter,
		logger:       logger,
		now:          nowFn,
	}
}

type logRecord struct {
	route     string
	status    int
	errorCode string
	suppress  bool
}

// ServeHTTP 分发全部路由，统一错误格式与脱敏日志。
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := s.now()
	rec := &logRecord{
		route:  "unmatched",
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

	switch r.URL.Path {
	case "/health":
		rec.route = "/health"
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			s.writeMethodNotAllowed(w, rec, "GET, HEAD")
			return
		}
		s.handleHealth(w, r, rec)

	case "/api/v1/messages":
		rec.route = "/api/v1/messages"
		switch r.Method {
		case http.MethodPost:
			s.handlePostMessage(w, r, rec)
		case http.MethodGet:
			s.handleGetMessages(w, r, rec)
		default:
			s.writeMethodNotAllowed(w, rec, "GET, POST")
		}

	default:
		s.writeError(w, rec, http.StatusNotFound, "not_found")
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request, rec *logRecord) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if err := s.store.Ping(); err != nil {
		rec.status = http.StatusInternalServerError
		rec.errorCode = "storage_unavailable"
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"status":"error"}` + "\n"))
		return
	}
	rec.status = http.StatusOK
	rec.suppress = true
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write([]byte(`{"status":"ok"}` + "\n"))
}

type messageRequest struct {
	Channel   *string `json:"channel"`
	Priority  *string `json:"priority"`
	Sensitive *bool   `json:"sensitive"`
	Title     *string `json:"title"`
	Summary   *string `json:"summary"`
	Body      *string `json:"body"`
	Source    *string `json:"source"`
	DedupeKey *string `json:"dedupe_key"`
}

type writeResponse struct {
	Status    string `json:"status"`
	ID        string `json:"id"`
	Seq       int64  `json:"seq"`
	CreatedAt string `json:"created_at"`
}

type messageResponse struct {
	ID        string `json:"id"`
	Channel   string `json:"channel"`
	Priority  string `json:"priority"`
	Sensitive bool   `json:"sensitive"`
	Title     string `json:"title"`
	Summary   string `json:"summary"`
	Body      string `json:"body"`
	Source    string `json:"source"`
	CreatedAt string `json:"created_at"`
}

type listResponse struct {
	Cursor   string            `json:"cursor"`
	HasMore  bool              `json:"has_more"`
	Messages []messageResponse `json:"messages"`
}

type errorResponse struct {
	Error string `json:"error"`
}

func (s *Server) handlePostMessage(w http.ResponseWriter, r *http.Request, rec *logRecord) {
	if !s.matchToken(r, s.writeToken) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		s.writeError(w, rec, http.StatusUnauthorized, "unauthorized")
		return
	}

	if s.writeLimiter != nil {
		if allowed, retryAfter := s.writeLimiter.Allow("write"); !allowed {
			s.writeRateLimited(w, rec, retryAfter)
			return
		}
	}

	if !isJSONContentType(r.Header.Get("Content-Type")) {
		s.writeError(w, rec, http.StatusUnsupportedMediaType, "unsupported_media_type")
		return
	}

	limited := http.MaxBytesReader(w, r.Body, config.MaxRequestBodyBytes)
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

	var payload messageRequest
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&payload); err != nil {
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}
	// 拒绝根对象之后的多余 JSON token。
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		return
	}

	msg, err := s.buildMessage(&payload)
	if err != nil {
		if tooLarge(err) {
			s.writeError(w, rec, http.StatusRequestEntityTooLarge, "payload_too_large")
		} else {
			s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
		}
		return
	}

	result, err := s.store.Insert(msg)
	if err != nil {
		s.logger.Error("store insert failed", "error", err.Error())
		s.writeError(w, rec, http.StatusInternalServerError, "internal_error")
		return
	}

	if !result.Duplicate {
		// 所有新写入消息（含 silent）均触发异步合并唤醒。
		s.notifier.Notify(result.Message.ID)
	}

	status := http.StatusOK
	state := "duplicate"
	if !result.Duplicate {
		status = http.StatusCreated
		state = "created"
	}
	s.writeJSON(w, rec, status, writeResponse{
		Status:    state,
		ID:        result.Message.ID,
		Seq:       result.Message.Seq,
		CreatedAt: result.Message.CreatedAt().Format(time.RFC3339),
	})
}

type validationError struct{ tooLarge bool }

func (e *validationError) Error() string { return "invalid message fields" }

func tooLarge(err error) bool {
	var ve *validationError
	return errors.As(err, &ve) && ve.tooLarge
}

func fieldErr() error      { return &validationError{} }
func fieldTooLarge() error { return &validationError{tooLarge: true} }

func (s *Server) buildMessage(p *messageRequest) (store.Message, error) {
	msg := store.Message{
		Priority:  "normal",
		Sensitive: false,
		Summary:   "",
		Source:    "",
	}

	channel := strings.TrimSpace(deref(p.Channel))
	if channel == "" || utf8.RuneCountInString(channel) > maxChannelRunes {
		return store.Message{}, fieldErr()
	}
	for _, r := range channel {
		if unicode.IsControl(r) {
			return store.Message{}, fieldErr()
		}
	}
	msg.Channel = channel

	if p.Priority != nil {
		priority := strings.TrimSpace(*p.Priority)
		if priority == "" {
			priority = "normal"
		}
		if priority != "urgent" && priority != "normal" && priority != "silent" {
			return store.Message{}, fieldErr()
		}
		msg.Priority = priority
	}

	if p.Sensitive != nil {
		msg.Sensitive = *p.Sensitive
	}

	title := deref(p.Title)
	if title == "" || utf8.RuneCountInString(title) > maxTitleRunes {
		return store.Message{}, fieldErr()
	}
	msg.Title = title

	if p.Summary != nil {
		if utf8.RuneCountInString(*p.Summary) > maxSummaryRunes {
			return store.Message{}, fieldErr()
		}
		msg.Summary = *p.Summary
	}

	if p.Body == nil || len(*p.Body) == 0 {
		return store.Message{}, fieldErr()
	}
	if len(*p.Body) > s.maxBodyBytes {
		return store.Message{}, fieldTooLarge()
	}
	if strings.IndexByte(*p.Body, 0) >= 0 {
		return store.Message{}, fieldErr()
	}
	msg.Body = *p.Body

	if p.Source != nil {
		if utf8.RuneCountInString(*p.Source) > maxSourceRunes {
			return store.Message{}, fieldErr()
		}
		msg.Source = *p.Source
	}

	if p.DedupeKey != nil {
		if utf8.RuneCountInString(*p.DedupeKey) > maxDedupeKeyRunes {
			return store.Message{}, fieldErr()
		}
		key := strings.TrimSpace(*p.DedupeKey)
		if key != "" {
			msg.DedupeKey = &key
		}
	}

	msg.CreatedAtMs = s.now().UnixMilli()
	return msg, nil
}

func (s *Server) handleGetMessages(w http.ResponseWriter, r *http.Request, rec *logRecord) {
	if !s.matchToken(r, s.phoneToken) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		s.writeError(w, rec, http.StatusUnauthorized, "unauthorized")
		return
	}

	if s.readLimiter != nil {
		if allowed, retryAfter := s.readLimiter.Allow("phone"); !allowed {
			s.writeRateLimited(w, rec, retryAfter)
			return
		}
	}

	limit := DefaultLimit
	if raw := r.URL.Query().Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > MaxLimit {
			s.writeError(w, rec, http.StatusBadRequest, "invalid_request")
			return
		}
		limit = n
	}

	page, err := s.store.List(store.ListParams{
		SinceCursor: r.URL.Query().Get("since"),
		Limit:       limit,
	})
	if err != nil {
		s.logger.Error("store list failed", "error", err.Error())
		s.writeError(w, rec, http.StatusInternalServerError, "internal_error")
		return
	}

	messages := make([]messageResponse, 0, len(page.List))
	for _, m := range page.List {
		messages = append(messages, messageResponse{
			ID:        m.ID,
			Channel:   m.Channel,
			Priority:  m.Priority,
			Sensitive: m.Sensitive,
			Title:     m.Title,
			Summary:   m.Summary,
			Body:      m.Body,
			Source:    m.Source,
			CreatedAt: m.CreatedAt().Format(time.RFC3339),
		})
	}

	s.writeJSON(w, rec, http.StatusOK, listResponse{
		Cursor:   page.Cursor,
		HasMore:  page.HasMore,
		Messages: messages,
	})
}

// matchToken 以恒定时间比较校验 Bearer 令牌。
func (s *Server) matchToken(r *http.Request, expected []byte) bool {
	auth := r.Header.Get("Authorization")
	if auth == "" {
		return false
	}
	scheme, token, ok := strings.Cut(auth, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") || token == "" ||
		strings.ContainsAny(token, " \t\r\n") {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(token), expected) == 1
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

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// hasUnpairedSurrogate 扫描原始 JSON 字符串字面量中未配对的 \uD800..\uDFFF 代理对，
// 防止 encoding/json 将其静默替换为 U+FFFD。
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
			i++ // 跳过转义字符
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
