package config

import (
	"crypto/subtle"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultListenAddr      = ":8080"
	DefaultMessageTTL      = 5 * time.Minute
	DefaultMaxTextBytes    = 262144
	DefaultReaperInterval  = 10 * time.Second
	DefaultDedupTTL        = 10 * time.Minute
	DefaultDedupMaxEntries = 512
	DefaultWriteRatePerSec = 1.0
	DefaultWriteBurst      = 10
	DefaultReadRatePerSec  = 5.0
	DefaultReadBurst       = 30
	DefaultShutdownTimeout = 5 * time.Second

	// MinTokenLen corresponds to 32 random bytes encoded with unpadded base64url (43 chars).
	MinTokenLen     = 43
	MaxTextBytesCap = 1 << 20 // 1 MiB safety ceiling below the 2 MiB HTTP body limit
)

// Config holds validated runtime configuration for the clipboard-sync service.
type Config struct {
	ListenAddr       string
	PhoneToken       string
	WindowsToken     string
	MessageTTL       time.Duration
	MaxTextBytes     int
	ReaperInterval   time.Duration
	DedupTTL         time.Duration
	DedupMaxEntries  int
	RateLimitEnabled bool
	WriteRatePerSec  float64
	WriteBurst       int
	ReadRatePerSec   float64
	ReadBurst        int
	NtfyEnabled      bool
	NtfyBaseURL      string
	NtfyTopic        string
	NtfyToken        string
	ShutdownTimeout  time.Duration
}

// LogValue redacts secret fields so accidental structured logging cannot leak tokens.
func (c Config) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("listen_addr", c.ListenAddr),
		slog.Duration("message_ttl", c.MessageTTL),
		slog.Int("max_text_bytes", c.MaxTextBytes),
		slog.Duration("reaper_interval", c.ReaperInterval),
		slog.Duration("dedup_ttl", c.DedupTTL),
		slog.Int("dedup_max_entries", c.DedupMaxEntries),
		slog.Bool("rate_limit_enabled", c.RateLimitEnabled),
		slog.Bool("ntfy_enabled", c.NtfyEnabled),
		slog.String("ntfy_base_url", c.NtfyBaseURL),
		slog.String("ntfy_topic", c.NtfyTopic),
		slog.String("phone_token", "[REDACTED]"),
		slog.String("windows_token", "[REDACTED]"),
		slog.String("ntfy_token", "[REDACTED]"),
	)
}

// Load reads and validates configuration from process environment variables.
func Load() (Config, error) {
	return LoadFromEnv(os.LookupEnv)
}

// LoadFromEnv reads and validates configuration using the provided lookup function.
func LoadFromEnv(lookup func(string) (string, bool)) (Config, error) {
	cfg := Config{
		ListenAddr:       DefaultListenAddr,
		MessageTTL:       DefaultMessageTTL,
		MaxTextBytes:     DefaultMaxTextBytes,
		ReaperInterval:   DefaultReaperInterval,
		DedupTTL:         DefaultDedupTTL,
		DedupMaxEntries:  DefaultDedupMaxEntries,
		RateLimitEnabled: true,
		WriteRatePerSec:  DefaultWriteRatePerSec,
		WriteBurst:       DefaultWriteBurst,
		ReadRatePerSec:   DefaultReadRatePerSec,
		ReadBurst:        DefaultReadBurst,
		NtfyEnabled:      false,
		ShutdownTimeout:  DefaultShutdownTimeout,
	}

	var errs []error

	if v, ok := lookupNonEmpty(lookup, "LISTEN_ADDR"); ok {
		cfg.ListenAddr = v
	}

	phoneToken, _ := lookup("PHONE_TOKEN")
	windowsToken, _ := lookup("WINDOWS_TOKEN")
	if err := validateDeviceToken("PHONE_TOKEN", phoneToken); err != nil {
		errs = append(errs, err)
	}
	if err := validateDeviceToken("WINDOWS_TOKEN", windowsToken); err != nil {
		errs = append(errs, err)
	}
	if phoneToken != "" && windowsToken != "" && subtle.ConstantTimeCompare([]byte(phoneToken), []byte(windowsToken)) == 1 {
		errs = append(errs, errors.New("PHONE_TOKEN and WINDOWS_TOKEN must be distinct"))
	}
	cfg.PhoneToken = phoneToken
	cfg.WindowsToken = windowsToken

	if d, ok, err := lookupDuration(lookup, "MESSAGE_TTL"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if d <= 0 {
			errs = append(errs, errors.New("MESSAGE_TTL must be positive"))
		} else {
			cfg.MessageTTL = d
		}
	}

	if n, ok, err := lookupInt(lookup, "MAX_TEXT_BYTES"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if n < 1 || n > MaxTextBytesCap {
			errs = append(errs, fmt.Errorf("MAX_TEXT_BYTES must be between 1 and %d", MaxTextBytesCap))
		} else {
			cfg.MaxTextBytes = n
		}
	}

	if d, ok, err := lookupDuration(lookup, "REAPER_INTERVAL"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if d <= 0 {
			errs = append(errs, errors.New("REAPER_INTERVAL must be positive"))
		} else {
			cfg.ReaperInterval = d
		}
	}

	if d, ok, err := lookupDuration(lookup, "DEDUP_TTL"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if d <= 0 {
			errs = append(errs, errors.New("DEDUP_TTL must be positive"))
		} else {
			cfg.DedupTTL = d
		}
	}

	if n, ok, err := lookupInt(lookup, "DEDUP_MAX_ENTRIES"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if n < 1 {
			errs = append(errs, errors.New("DEDUP_MAX_ENTRIES must be >= 1"))
		} else {
			cfg.DedupMaxEntries = n
		}
	}

	if b, ok, err := lookupBool(lookup, "RATE_LIMIT_ENABLED"); err != nil {
		errs = append(errs, err)
	} else if ok {
		cfg.RateLimitEnabled = b
	}

	if f, ok, err := lookupFloat(lookup, "RATE_LIMIT_WRITE_RPS"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if f <= 0 {
			errs = append(errs, errors.New("RATE_LIMIT_WRITE_RPS must be positive"))
		} else {
			cfg.WriteRatePerSec = f
		}
	}

	if n, ok, err := lookupInt(lookup, "RATE_LIMIT_WRITE_BURST"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if n < 1 {
			errs = append(errs, errors.New("RATE_LIMIT_WRITE_BURST must be >= 1"))
		} else {
			cfg.WriteBurst = n
		}
	}

	if f, ok, err := lookupFloat(lookup, "RATE_LIMIT_READ_RPS"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if f <= 0 {
			errs = append(errs, errors.New("RATE_LIMIT_READ_RPS must be positive"))
		} else {
			cfg.ReadRatePerSec = f
		}
	}

	if n, ok, err := lookupInt(lookup, "RATE_LIMIT_READ_BURST"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if n < 1 {
			errs = append(errs, errors.New("RATE_LIMIT_READ_BURST must be >= 1"))
		} else {
			cfg.ReadBurst = n
		}
	}

	if b, ok, err := lookupBool(lookup, "NTFY_ENABLED"); err != nil {
		errs = append(errs, err)
	} else if ok {
		cfg.NtfyEnabled = b
	}

	if cfg.NtfyEnabled {
		baseURL, ok := lookupNonEmpty(lookup, "NTFY_BASE_URL")
		if !ok {
			errs = append(errs, errors.New("NTFY_BASE_URL is required when NTFY_ENABLED=true"))
		} else {
			parsed, err := validateNtfyBaseURL(baseURL)
			if err != nil {
				errs = append(errs, err)
			} else {
				cfg.NtfyBaseURL = parsed
			}
		}

		topic, ok := lookupNonEmpty(lookup, "NTFY_TOPIC")
		if !ok {
			errs = append(errs, errors.New("NTFY_TOPIC is required when NTFY_ENABLED=true"))
		} else if !isValidNtfyTopic(topic) {
			errs = append(errs, errors.New("NTFY_TOPIC must be 1..64 ASCII letters, digits, underscores, or hyphens"))
		} else {
			cfg.NtfyTopic = topic
		}

		ntfyToken, _ := lookup("NTFY_TOKEN")
		if ntfyToken == "" {
			errs = append(errs, errors.New("NTFY_TOKEN is required when NTFY_ENABLED=true"))
		} else if !isPrintableNoSpaceASCII(ntfyToken) {
			errs = append(errs, errors.New("NTFY_TOKEN must contain only printable non-whitespace ASCII characters"))
		} else {
			cfg.NtfyToken = ntfyToken
		}
	}

	if d, ok, err := lookupDuration(lookup, "SHUTDOWN_TIMEOUT"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if d <= 0 {
			errs = append(errs, errors.New("SHUTDOWN_TIMEOUT must be positive"))
		} else {
			cfg.ShutdownTimeout = d
		}
	}

	if len(errs) > 0 {
		return Config{}, errors.Join(errs...)
	}
	return cfg, nil
}

func validateDeviceToken(name, token string) error {
	if token == "" {
		return fmt.Errorf("%s is required", name)
	}
	if !isPrintableNoSpaceASCII(token) {
		return fmt.Errorf("%s must contain only printable non-whitespace ASCII characters", name)
	}
	if len(token) < MinTokenLen {
		return fmt.Errorf("%s must be at least %d characters (at least 32 random bytes encoded)", name, MinTokenLen)
	}
	return nil
}

func validateNtfyBaseURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", errors.New("NTFY_BASE_URL is not a valid URL")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", errors.New("NTFY_BASE_URL must use http or https scheme")
	}
	if u.Host == "" {
		return "", errors.New("NTFY_BASE_URL must include a host")
	}
	if u.User != nil {
		return "", errors.New("NTFY_BASE_URL must not embed credentials; use NTFY_TOKEN instead")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("NTFY_BASE_URL must not contain query parameters or fragment")
	}
	return strings.TrimRight(u.String(), "/"), nil
}

func isValidNtfyTopic(s string) bool {
	if len(s) == 0 || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		isDigit := c >= '0' && c <= '9'
		if !isAlpha && !isDigit && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

func isPrintableNoSpaceASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] <= 0x20 || s[i] >= 0x7f {
			return false
		}
	}
	return true
}

func lookupNonEmpty(lookup func(string) (string, bool), key string) (string, bool) {
	v, ok := lookup(key)
	if !ok {
		return "", false
	}
	v = strings.TrimSpace(v)
	if v == "" {
		return "", false
	}
	return v, true
}

func lookupDuration(lookup func(string) (string, bool), key string) (time.Duration, bool, error) {
	v, ok := lookupNonEmpty(lookup, key)
	if !ok {
		return 0, false, nil
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		return 0, true, fmt.Errorf("%s must be a valid Go duration (e.g. 5m, 10s)", key)
	}
	return d, true, nil
}

func lookupInt(lookup func(string) (string, bool), key string) (int, bool, error) {
	v, ok := lookupNonEmpty(lookup, key)
	if !ok {
		return 0, false, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return 0, true, fmt.Errorf("%s must be an integer", key)
	}
	return n, true, nil
}

func lookupFloat(lookup func(string) (string, bool), key string) (float64, bool, error) {
	v, ok := lookupNonEmpty(lookup, key)
	if !ok {
		return 0, false, nil
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil {
		return 0, true, fmt.Errorf("%s must be a number", key)
	}
	return f, true, nil
}

func lookupBool(lookup func(string) (string, bool), key string) (bool, bool, error) {
	v, ok := lookupNonEmpty(lookup, key)
	if !ok {
		return false, false, nil
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		return false, true, fmt.Errorf("%s must be a boolean (true/false)", key)
	}
	return b, true, nil
}
