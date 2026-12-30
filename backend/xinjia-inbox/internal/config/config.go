// Package config 解析并校验 xinjia-inbox 的环境变量配置。
//
// 令牌等敏感字段通过 slog.LogValue 脱敏：任何结构化日志都不得出现
// WRITE_TOKEN / PHONE_TOKEN / NTFY_TOKEN / NTFY_TOPIC（零泄露日志纪律）。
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
	DefaultListenAddr   = ":8081"
	DefaultDBPath       = "/data/xinjia.db"
	DefaultRetentionTTL = 168 * time.Hour
	DefaultMaxBodyBytes = 16384
	// MinTokenLen 对应 32 字节随机数据的无填充 base64url 编码（43 字符）。
	MinTokenLen = 43

	// MaxRequestBodyBytes 是 POST /api/v1/messages 的原始请求体上限（64 KiB，
	// 为 JSON 转义与元数据留出余量；body 字段本身的上限由 MAX_BODY_BYTES 控制）。
	MaxRequestBodyBytes int64 = 64 << 10

	// MaxBodyBytesCap 为 MAX_BODY_BYTES 的安全上限：不得超过原始请求体上限。
	MaxBodyBytesCap = int(MaxRequestBodyBytes)

	DefaultRetentionInterval = 10 * time.Minute
	DefaultShutdownTimeout   = 5 * time.Second
)

// Config 持有经校验的运行时配置。
type Config struct {
	ListenAddr        string
	DBPath            string
	RetentionTTL      time.Duration
	RetentionInterval time.Duration
	MaxBodyBytes      int
	WriteToken        string
	PhoneToken        string
	NtfyEnabled       bool
	NtfyBaseURL       string
	NtfyTopic         string
	NtfyToken         string
	ShutdownTimeout   time.Duration
}

// LogValue 将敏感字段脱敏，杜绝令牌与 ntfy 主题进入任何日志。
func (c Config) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("listen_addr", c.ListenAddr),
		slog.String("db_path", c.DBPath),
		slog.Duration("retention_ttl", c.RetentionTTL),
		slog.Duration("retention_interval", c.RetentionInterval),
		slog.Int("max_body_bytes", c.MaxBodyBytes),
		slog.String("write_token", "[REDACTED]"),
		slog.String("phone_token", "[REDACTED]"),
		slog.Bool("ntfy_enabled", c.NtfyEnabled),
		slog.String("ntfy_base_url", c.NtfyBaseURL),
		slog.String("ntfy_topic", "[REDACTED]"),
		slog.String("ntfy_token", "[REDACTED]"),
	)
}

// Load 从进程环境变量读取并校验配置。
func Load() (Config, error) {
	return LoadFromEnv(os.LookupEnv)
}

// LoadFromEnv 使用注入的 lookup 函数读取并校验配置（便于测试）。
func LoadFromEnv(lookup func(string) (string, bool)) (Config, error) {
	cfg := Config{
		ListenAddr:        DefaultListenAddr,
		DBPath:            DefaultDBPath,
		RetentionTTL:      DefaultRetentionTTL,
		RetentionInterval: DefaultRetentionInterval,
		MaxBodyBytes:      DefaultMaxBodyBytes,
		NtfyEnabled:       false,
		ShutdownTimeout:   DefaultShutdownTimeout,
	}

	var errs []error

	if v, ok := lookupNonEmpty(lookup, "LISTEN_ADDR"); ok {
		cfg.ListenAddr = v
	}

	if v, ok := lookupNonEmpty(lookup, "DB_PATH"); ok {
		cfg.DBPath = v
	}

	if d, ok, err := lookupDuration(lookup, "RETENTION_TTL"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if d <= 0 {
			errs = append(errs, errors.New("RETENTION_TTL must be positive (e.g. 168h)"))
		} else {
			cfg.RetentionTTL = d
		}
	}

	if d, ok, err := lookupDuration(lookup, "RETENTION_INTERVAL"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if d <= 0 {
			errs = append(errs, errors.New("RETENTION_INTERVAL must be positive"))
		} else {
			cfg.RetentionInterval = d
		}
	}

	if n, ok, err := lookupInt(lookup, "MAX_BODY_BYTES"); err != nil {
		errs = append(errs, err)
	} else if ok {
		if n < 1 || n > MaxBodyBytesCap {
			errs = append(errs, fmt.Errorf("MAX_BODY_BYTES must be between 1 and %d", MaxBodyBytesCap))
		} else {
			cfg.MaxBodyBytes = n
		}
	}

	writeToken, _ := lookup("WRITE_TOKEN")
	phoneToken, _ := lookup("PHONE_TOKEN")
	if err := validateToken("WRITE_TOKEN", writeToken); err != nil {
		errs = append(errs, err)
	}
	if err := validateToken("PHONE_TOKEN", phoneToken); err != nil {
		errs = append(errs, err)
	}
	if writeToken != "" && phoneToken != "" &&
		subtle.ConstantTimeCompare([]byte(writeToken), []byte(phoneToken)) == 1 {
		errs = append(errs, errors.New("WRITE_TOKEN and PHONE_TOKEN must be distinct"))
	}
	cfg.WriteToken = writeToken
	cfg.PhoneToken = phoneToken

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
		} else if strings.Contains(ntfyToken, PlaceholderPrefix) {
			errs = append(errs, fmt.Errorf("NTFY_TOKEN is still the placeholder value from .env.example; generate a real publish-only token"))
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

// PlaceholderPrefix 是 .env.example 中占位令牌的统一前缀：占位值恰好满足
// 长度/字符集校验，若漏改直接上线会以公开已知令牌暴露接口，启动时必须拒绝。
const PlaceholderPrefix = "REPLACE_WITH"

func validateToken(name, token string) error {
	if token == "" {
		return fmt.Errorf("%s is required", name)
	}
	if strings.Contains(token, PlaceholderPrefix) {
		return fmt.Errorf("%s is still the placeholder value from .env.example; generate a real random token (e.g. openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')", name)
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
		return 0, true, fmt.Errorf("%s must be a valid Go duration (e.g. 168h, 10m)", key)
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
