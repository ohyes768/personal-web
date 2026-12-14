package api

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"clipboard-sync-windows/internal/config"
)

const (
	MaxTextBytes          = 262144    // 256 KiB UTF-8
	MaxResponseBodyBytes  = 2 << 20   // 2 MiB response read ceiling
	DefaultRequestTimeout = 5 * time.Second
)

var (
	ErrEmptyText      = errors.New("clipboard text is empty")
	ErrInvalidUTF8    = errors.New("clipboard text is not valid UTF-8")
	ErrContainsNUL    = errors.New("clipboard text contains NUL character")
	ErrTextTooLarge   = errors.New("clipboard text exceeds 262144 bytes")
	ErrInvalidID      = errors.New("invalid 32-char lowercase hex ID")
	ErrInvalidPayload = errors.New("invalid response payload")
)

// ErrorKind categorizes API failures for retry, backoff, and user notifications.
type ErrorKind string

const (
	ErrKindBadRequest  ErrorKind = "bad_request"  // 400, 413, 415
	ErrKindAuth        ErrorKind = "auth"         // 401, 403
	ErrKindRateLimited ErrorKind = "rate_limited" // 429
	ErrKindTransient   ErrorKind = "transient"    // 5xx, timeout, dial/EOF network errors
	ErrKindTLS         ErrorKind = "tls"          // x509 / TLS verification errors
	ErrKindRedirect    ErrorKind = "redirect"     // 3xx (redirects disabled)
	ErrKindNotFound    ErrorKind = "not_found"    // 404
	ErrKindProtocol    ErrorKind = "protocol"     // unexpected status, >2MiB body, invalid JSON/schema
)

// APIError is a sanitized error returned by Client methods.
// It never contains clipboard text, auth tokens, or raw HTTP response bodies.
type APIError struct {
	Kind       ErrorKind
	StatusCode int
	ServerCode string
	RetryAfter time.Duration
	Message    string
	Err        error
}

func (e *APIError) Error() string {
	if e == nil {
		return ""
	}
	if e.StatusCode > 0 {
		if e.ServerCode != "" {
			return fmt.Sprintf("api %s (http %d, code=%s): %s", e.Kind, e.StatusCode, e.ServerCode, e.Message)
		}
		return fmt.Sprintf("api %s (http %d): %s", e.Kind, e.StatusCode, e.Message)
	}
	return fmt.Sprintf("api %s: %s", e.Kind, e.Message)
}

func (e *APIError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

// KindOf extracts the ErrorKind from err if it wraps an *APIError.
func KindOf(err error) (ErrorKind, bool) {
	var ae *APIError
	if errors.As(err, &ae) {
		return ae.Kind, true
	}
	return "", false
}

// Receipt is returned by POST /api/v1/clipboard.
type Receipt struct {
	ID           string
	CreatedAt    time.Time
	ExpiresAt    time.Time
	Deduplicated bool // true on HTTP 200 retry hit, false on HTTP 201 created
}

// Message is returned by GET /api/v1/clipboard/latest.
type Message struct {
	ID        string
	From      string
	Text      string
	CreatedAt time.Time
	ExpiresAt time.Time
}

// ValidateText verifies text conforms to protocol limits (1..262144 UTF-8 bytes, valid UTF-8, no U+0000).
// Spaces, newlines, and Emoji are preserved verbatim.
func ValidateText(text string) error {
	if len(text) == 0 {
		return ErrEmptyText
	}
	if !utf8.ValidString(text) {
		return ErrInvalidUTF8
	}
	if strings.IndexByte(text, 0) >= 0 {
		return ErrContainsNUL
	}
	if len(text) > MaxTextBytes {
		return ErrTextTooLarge
	}
	return nil
}

// IsValidHexID reports whether id is a 32-character lowercase hexadecimal string.
func IsValidHexID(id string) bool {
	return config.IsValidHexID32(id)
}

// NewRequestID generates a 16-byte cryptographically random ID formatted as 32 lowercase hex characters.
func NewRequestID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("generate request_id: %w", err)
	}
	return hex.EncodeToString(b[:]), nil
}
