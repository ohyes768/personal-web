package api

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"clipboard-sync-windows/internal/config"
)

// Client talks to the NAS clipboard-sync HTTPS API.
type Client struct {
	baseURL    string
	token      string
	httpClient *http.Client
	timeout    time.Duration
	now        func() time.Time
}

// ClientOptions customizes Client construction.
type ClientOptions struct {
	ServerURL  string
	Token      string
	Timeout    time.Duration
	Transport  http.RoundTripper // Optional; nil uses secure TLS >= 1.2 default transport.
	Now        func() time.Time  // Optional clock for Retry-After HTTP-date parsing.
}

// NewClient constructs a reusable HTTPS API client.
// Redirects are always disabled and certificate verification is never bypassed.
func NewClient(opts ClientOptions) (*Client, error) {
	baseURL, err := config.ValidateServerURL(opts.ServerURL)
	if err != nil {
		return nil, err
	}
	if err := config.ValidateToken(opts.Token); err != nil {
		return nil, err
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = DefaultRequestTimeout
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	rt := opts.Transport
	if rt == nil {
		defaultTr := http.DefaultTransport.(*http.Transport).Clone()
		if defaultTr.TLSClientConfig == nil {
			defaultTr.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
		} else {
			defaultTr.TLSClientConfig.MinVersion = tls.VersionTLS12
			defaultTr.TLSClientConfig.InsecureSkipVerify = false
		}
		rt = defaultTr
	}

	httpClient := &http.Client{
		Transport: rt,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	return &Client{
		baseURL:    baseURL,
		token:      opts.Token,
		httpClient: httpClient,
		timeout:    timeout,
		now:        nowFn,
	}, nil
}

// BaseURL returns the canonical HTTPS origin.
func (c *Client) BaseURL() string {
	return c.baseURL
}

type sendRequestPayload struct {
	RequestID string `json:"request_id"`
	Text      string `json:"text"`
}

type receiptPayload struct {
	ID        string `json:"id"`
	CreatedAt string `json:"created_at"`
	ExpiresAt string `json:"expires_at"`
}

type latestPayload struct {
	ID        string `json:"id"`
	From      string `json:"from"`
	Text      string `json:"text"`
	CreatedAt string `json:"created_at"`
	ExpiresAt string `json:"expires_at"`
}

type errorPayload struct {
	Error string `json:"error"`
}

// MarshalSendPayload serializes a send snapshot once so retries send identical JSON bytes.
func MarshalSendPayload(requestID, text string) ([]byte, error) {
	if !IsValidHexID(requestID) {
		return nil, ErrInvalidID
	}
	if err := ValidateText(text); err != nil {
		return nil, err
	}
	return json.Marshal(sendRequestPayload{
		RequestID: requestID,
		Text:      text,
	})
}

// Send uploads a clipboard text snapshot using a caller-supplied 32-hex request_id.
func (c *Client) Send(ctx context.Context, requestID, text string) (Receipt, error) {
	payload, err := MarshalSendPayload(requestID, text)
	if err != nil {
		return Receipt{}, err
	}
	return c.SendRawPayload(ctx, payload)
}

// SendRawPayload uploads pre-serialized JSON payload bytes so retries reuse exact snapshot bytes.
func (c *Client) SendRawPayload(ctx context.Context, payload []byte) (Receipt, error) {
	reqCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.baseURL+"/api/v1/clipboard", bytes.NewReader(payload))
	if err != nil {
		return Receipt{}, &APIError{Kind: ErrKindProtocol, Message: "build send request failed", Err: err}
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	resp, body, err := c.doAndReadBounded(req)
	if err != nil {
		return Receipt{}, err
	}

	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		return Receipt{}, c.classifyHTTPStatus(resp, body)
	}

	var raw receiptPayload
	if err := decodeSingleJSON(body, &raw); err != nil {
		return Receipt{}, &APIError{Kind: ErrKindProtocol, StatusCode: resp.StatusCode, Message: "malformed receipt JSON", Err: ErrInvalidPayload}
	}
	if !IsValidHexID(raw.ID) {
		return Receipt{}, &APIError{Kind: ErrKindProtocol, StatusCode: resp.StatusCode, Message: "invalid receipt id", Err: ErrInvalidID}
	}
	createdAt, err := time.Parse(time.RFC3339, raw.CreatedAt)
	if err != nil {
		return Receipt{}, &APIError{Kind: ErrKindProtocol, StatusCode: resp.StatusCode, Message: "invalid receipt created_at", Err: ErrInvalidPayload}
	}
	expiresAt, err := time.Parse(time.RFC3339, raw.ExpiresAt)
	if err != nil {
		return Receipt{}, &APIError{Kind: ErrKindProtocol, StatusCode: resp.StatusCode, Message: "invalid receipt expires_at", Err: ErrInvalidPayload}
	}
	if !expiresAt.After(createdAt) {
		return Receipt{}, &APIError{Kind: ErrKindProtocol, StatusCode: resp.StatusCode, Message: "invalid receipt expiry window", Err: ErrInvalidPayload}
	}

	return Receipt{
		ID:           raw.ID,
		CreatedAt:    createdAt.UTC(),
		ExpiresAt:    expiresAt.UTC(),
		Deduplicated: resp.StatusCode == http.StatusOK,
	}, nil
}

// Latest fetches the latest pending message in the Windows inbox.
// Returns (nil, nil) on HTTP 204 (empty inbox).
func (c *Client) Latest(ctx context.Context) (*Message, error) {
	reqCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, c.baseURL+"/api/v1/clipboard/latest", nil)
	if err != nil {
		return nil, &APIError{Kind: ErrKindProtocol, Message: "build latest request failed", Err: err}
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")

	resp, body, err := c.doAndReadBounded(req)
	if err != nil {
		return nil, err
	}

	if resp.StatusCode == http.StatusNoContent {
		return nil, nil
	}
	if resp.StatusCode != http.StatusOK {
		return nil, c.classifyHTTPStatus(resp, body)
	}

	msg, err := parseAndValidateMessage(body, resp.StatusCode)
	if err != nil {
		return nil, err
	}
	return msg, nil
}

// TestConnection checks connectivity and authentication using GET /api/v1/clipboard/latest
// without modifying the clipboard or sending ACK. Body content is discarded.
func (c *Client) TestConnection(ctx context.Context) error {
	reqCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, c.baseURL+"/api/v1/clipboard/latest", nil)
	if err != nil {
		return &APIError{Kind: ErrKindProtocol, Message: "build connection test request failed", Err: err}
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")

	resp, body, err := c.doAndReadBounded(req)
	if err != nil {
		return err
	}
	if resp.StatusCode == http.StatusNoContent {
		return nil
	}
	if resp.StatusCode == http.StatusOK {
		// Verify we actually reached the clipboard JSON API rather than a proxy HTML page,
		// then discard the parsed message without writing clipboard or ACKing.
		if _, err := parseAndValidateMessage(body, resp.StatusCode); err != nil {
			return err
		}
		return nil
	}
	return c.classifyHTTPStatus(resp, body)
}

// Ack confirms receipt of message id on POST /api/v1/clipboard/{id}/ack.
func (c *Client) Ack(ctx context.Context, id string) error {
	if !IsValidHexID(id) {
		return ErrInvalidID
	}
	reqCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.baseURL+"/api/v1/clipboard/"+id+"/ack", nil)
	if err != nil {
		return &APIError{Kind: ErrKindProtocol, Message: "build ack request failed", Err: err}
	}
	req.Header.Set("Authorization", "Bearer "+c.token)

	resp, body, err := c.doAndReadBounded(req)
	if err != nil {
		return err
	}
	if resp.StatusCode == http.StatusNoContent {
		return nil
	}
	return c.classifyHTTPStatus(resp, body)
}

func (c *Client) doAndReadBounded(req *http.Request) (*http.Response, []byte, error) {
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, nil, classifyTransportError(err)
	}
	defer resp.Body.Close()

	limited := io.LimitReader(resp.Body, MaxResponseBodyBytes+1)
	body, err := io.ReadAll(limited)
	if err != nil {
		return nil, nil, classifyTransportError(err)
	}
	if len(body) > MaxResponseBodyBytes {
		return nil, nil, &APIError{
			Kind:       ErrKindProtocol,
			StatusCode: resp.StatusCode,
			Message:    "response body exceeded 2 MiB limit",
		}
	}
	return resp, body, nil
}

func parseAndValidateMessage(body []byte, statusCode int) (*Message, error) {
	var raw latestPayload
	if err := decodeSingleJSON(body, &raw); err != nil {
		return nil, &APIError{Kind: ErrKindProtocol, StatusCode: statusCode, Message: "malformed latest message JSON", Err: ErrInvalidPayload}
	}
	if !IsValidHexID(raw.ID) {
		return nil, &APIError{Kind: ErrKindProtocol, StatusCode: statusCode, Message: "invalid message id", Err: ErrInvalidID}
	}
	if raw.From != "phone" {
		return nil, &APIError{Kind: ErrKindProtocol, StatusCode: statusCode, Message: "unexpected message sender", Err: ErrInvalidPayload}
	}
	if err := ValidateText(raw.Text); err != nil {
		return nil, &APIError{Kind: ErrKindProtocol, StatusCode: statusCode, Message: "invalid message text", Err: err}
	}
	createdAt, err := time.Parse(time.RFC3339, raw.CreatedAt)
	if err != nil {
		return nil, &APIError{Kind: ErrKindProtocol, StatusCode: statusCode, Message: "invalid created_at", Err: ErrInvalidPayload}
	}
	expiresAt, err := time.Parse(time.RFC3339, raw.ExpiresAt)
	if err != nil {
		return nil, &APIError{Kind: ErrKindProtocol, StatusCode: statusCode, Message: "invalid expires_at", Err: ErrInvalidPayload}
	}
	if !expiresAt.After(createdAt) {
		return nil, &APIError{Kind: ErrKindProtocol, StatusCode: statusCode, Message: "expires_at must be after created_at", Err: ErrInvalidPayload}
	}
	return &Message{
		ID:        raw.ID,
		From:      raw.From,
		Text:      raw.Text,
		CreatedAt: createdAt.UTC(),
		ExpiresAt: expiresAt.UTC(),
	}, nil
}

func decodeSingleJSON(body []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errors.New("trailing JSON data")
	}
	return nil
}

func (c *Client) classifyHTTPStatus(resp *http.Response, body []byte) *APIError {
	code := extractSanitizedServerCode(body)
	status := resp.StatusCode

	switch {
	case status >= 300 && status <= 399:
		return &APIError{
			Kind:       ErrKindRedirect,
			StatusCode: status,
			Message:    "unexpected HTTP redirect",
		}
	case status == http.StatusBadRequest || status == http.StatusRequestEntityTooLarge || status == http.StatusUnsupportedMediaType:
		return &APIError{
			Kind:       ErrKindBadRequest,
			StatusCode: status,
			ServerCode: code,
			Message:    http.StatusText(status),
		}
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return &APIError{
			Kind:       ErrKindAuth,
			StatusCode: status,
			ServerCode: code,
			Message:    "authentication or proxy authorization failed",
		}
	case status == http.StatusNotFound:
		return &APIError{
			Kind:       ErrKindNotFound,
			StatusCode: status,
			ServerCode: code,
			Message:    "endpoint not found",
		}
	case status == http.StatusTooManyRequests:
		ra := parseRetryAfter(resp.Header.Get("Retry-After"), c.now())
		return &APIError{
			Kind:       ErrKindRateLimited,
			StatusCode: status,
			ServerCode: code,
			RetryAfter: ra,
			Message:    "rate limited",
		}
	case status >= 500 && status <= 599:
		return &APIError{
			Kind:       ErrKindTransient,
			StatusCode: status,
			ServerCode: code,
			Message:    "server error",
		}
	default:
		return &APIError{
			Kind:       ErrKindProtocol,
			StatusCode: status,
			ServerCode: code,
			Message:    fmt.Sprintf("unexpected HTTP status %d", status),
		}
	}
}

func extractSanitizedServerCode(body []byte) string {
	if len(body) == 0 || len(body) > 4096 {
		return ""
	}
	var ep errorPayload
	if err := json.Unmarshal(body, &ep); err != nil {
		return ""
	}
	code := strings.TrimSpace(ep.Error)
	if len(code) == 0 || len(code) > 64 {
		return ""
	}
	for i := 0; i < len(code); i++ {
		ch := code[i]
		if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-') {
			return ""
		}
	}
	return code
}

func parseRetryAfter(header string, now time.Time) time.Duration {
	v := strings.TrimSpace(header)
	if v == "" {
		return 0
	}
	if secs, err := strconv.Atoi(v); err == nil {
		if secs <= 0 {
			return 0
		}
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(v); err == nil {
		d := t.Sub(now)
		if d <= 0 {
			return 0
		}
		return d
	}
	return 0
}

func classifyTransportError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.Canceled) {
		return err
	}
	if isTLSError(err) {
		return &APIError{
			Kind:    ErrKindTLS,
			Message: "TLS certificate or handshake verification failed",
			Err:     err,
		}
	}
	return &APIError{
		Kind:    ErrKindTransient,
		Message: "network or timeout error",
		Err:     err,
	}
}

func isTLSError(err error) bool {
	var (
		unknownAuth x509.UnknownAuthorityError
		certInvalid x509.CertificateInvalidError
		hostErr     x509.HostnameError
		sysRoots    x509.SystemRootsError
		recHdr      tls.RecordHeaderError
		certVerify  *tls.CertificateVerificationError
	)
	if errors.As(err, &unknownAuth) ||
		errors.As(err, &certInvalid) ||
		errors.As(err, &hostErr) ||
		errors.As(err, &sysRoots) ||
		errors.As(err, &recHdr) ||
		errors.As(err, &certVerify) {
		return true
	}
	// Match stdlib TLS alert errors (e.g. remote error: tls: bad certificate).
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "tls:") || strings.Contains(msg, "x509:")
}
