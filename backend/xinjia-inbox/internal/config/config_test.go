package config

import (
	"strings"
	"testing"
	"time"
)

const (
	validWrite = "write_token_0123456789abcdef0123456789abcdef"
	validPhone = "phone_token_fedcba9876543210fedcba9876543210"
)

func envMap(m map[string]string) func(string) (string, bool) {
	return func(key string) (string, bool) {
		v, ok := m[key]
		return v, ok
	}
}

func baseEnv() map[string]string {
	return map[string]string{
		"WRITE_TOKEN": validWrite,
		"PHONE_TOKEN": validPhone,
	}
}

func TestDefaults(t *testing.T) {
	cfg, err := LoadFromEnv(envMap(baseEnv()))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.ListenAddr != DefaultListenAddr {
		t.Errorf("ListenAddr = %q, want %q", cfg.ListenAddr, DefaultListenAddr)
	}
	if cfg.DBPath != DefaultDBPath {
		t.Errorf("DBPath = %q, want %q", cfg.DBPath, DefaultDBPath)
	}
	if cfg.RetentionTTL != 168*time.Hour {
		t.Errorf("RetentionTTL = %v, want 168h", cfg.RetentionTTL)
	}
	if cfg.MaxBodyBytes != 16384 {
		t.Errorf("MaxBodyBytes = %d, want 16384", cfg.MaxBodyBytes)
	}
	if cfg.NtfyEnabled {
		t.Error("NtfyEnabled default must be false")
	}
}

func TestMissingTokensRejected(t *testing.T) {
	_, err := LoadFromEnv(envMap(map[string]string{}))
	if err == nil || !strings.Contains(err.Error(), "WRITE_TOKEN is required") {
		t.Fatalf("err = %v, want WRITE_TOKEN required", err)
	}
	if !strings.Contains(err.Error(), "PHONE_TOKEN is required") {
		t.Fatalf("err = %v, want PHONE_TOKEN required", err)
	}
}

func TestShortTokensRejected(t *testing.T) {
	_, err := LoadFromEnv(envMap(map[string]string{
		"WRITE_TOKEN": "short",
		"PHONE_TOKEN": validPhone,
	}))
	if err == nil || !strings.Contains(err.Error(), "WRITE_TOKEN must be at least 43") {
		t.Fatalf("err = %v, want min length error", err)
	}
}

func TestEqualTokensRejected(t *testing.T) {
	_, err := LoadFromEnv(envMap(map[string]string{
		"WRITE_TOKEN": validWrite,
		"PHONE_TOKEN": validWrite,
	}))
	if err == nil || !strings.Contains(err.Error(), "must be distinct") {
		t.Fatalf("err = %v, want distinct error", err)
	}
}

func TestPlaceholderTokensRejected(t *testing.T) {
	// .env.example 的占位令牌恰好 52 字符且互不相同，若不显式拒绝会直接通过启动校验。
	for _, tc := range []struct{ write, phone string }{
		{"REPLACE_WITH_AT_LEAST_32_RANDOM_BYTES_ENCODED_WRITE", validPhone},
		{validWrite, "REPLACE_WITH_AT_LEAST_32_RANDOM_BYTES_ENCODED_PHONE"},
		{"REPLACE_WITH_AT_LEAST_32_RANDOM_BYTES_ENCODED_WRITE",
			"REPLACE_WITH_AT_LEAST_32_RANDOM_BYTES_ENCODED_PHONE"},
	} {
		_, err := LoadFromEnv(envMap(map[string]string{
			"WRITE_TOKEN": tc.write,
			"PHONE_TOKEN": tc.phone,
		}))
		if err == nil || !strings.Contains(err.Error(), "placeholder value") {
			t.Fatalf("err = %v, want placeholder rejection", err)
		}
	}
}

func TestInvalidRetentionAndBodyBytes(t *testing.T) {
	env := baseEnv()
	env["RETENTION_TTL"] = "0s"
	env["MAX_BODY_BYTES"] = "999999"
	_, err := LoadFromEnv(envMap(env))
	if err == nil || !strings.Contains(err.Error(), "RETENTION_TTL must be positive") {
		t.Fatalf("err = %v, want retention error", err)
	}
	if !strings.Contains(err.Error(), "MAX_BODY_BYTES") {
		t.Fatalf("err = %v, want max body bytes error", err)
	}
}

func TestMaxBodyBytesOverride(t *testing.T) {
	env := baseEnv()
	env["MAX_BODY_BYTES"] = "8192"
	env["DB_PATH"] = "/tmp/xinjia-test.db"
	env["RETENTION_TTL"] = "72h"
	cfg, err := LoadFromEnv(envMap(env))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.MaxBodyBytes != 8192 || cfg.DBPath != "/tmp/xinjia-test.db" || cfg.RetentionTTL != 72*time.Hour {
		t.Fatalf("cfg = %+v", cfg)
	}
}

func TestNtfyEnabledRequiresAllFields(t *testing.T) {
	env := baseEnv()
	env["NTFY_ENABLED"] = "true"
	env["NTFY_BASE_URL"] = "https://ntfy.example.com"
	_, err := LoadFromEnv(envMap(env))
	if err == nil || !strings.Contains(err.Error(), "NTFY_TOPIC is required") {
		t.Fatalf("err = %v, want NTFY_TOPIC required", err)
	}
	if !strings.Contains(err.Error(), "NTFY_TOKEN is required") {
		t.Fatalf("err = %v, want NTFY_TOKEN required", err)
	}
}

func TestNtfyTokenPlaceholderRejected(t *testing.T) {
	env := baseEnv()
	env["NTFY_ENABLED"] = "true"
	env["NTFY_BASE_URL"] = "https://ntfy.example.com"
	env["NTFY_TOPIC"] = "xinjia-notify"
	env["NTFY_TOKEN"] = "REPLACE_WITH_NTFY_PUBLISH_ONLY_TOKEN"
	_, err := LoadFromEnv(envMap(env))
	if err == nil || !strings.Contains(err.Error(), "placeholder value") {
		t.Fatalf("err = %v, want placeholder rejection", err)
	}
}

func TestNtfyEnabledOK(t *testing.T) {
	env := baseEnv()
	env["NTFY_ENABLED"] = "true"
	env["NTFY_BASE_URL"] = "http://ntfy.internal:2586/"
	env["NTFY_TOPIC"] = "xinjia-notify"
	env["NTFY_TOKEN"] = "tk_xinjia_publish_only"
	cfg, err := LoadFromEnv(envMap(env))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.NtfyBaseURL != "http://ntfy.internal:2586" {
		t.Errorf("NtfyBaseURL = %q (trailing slash must be trimmed)", cfg.NtfyBaseURL)
	}
	if cfg.NtfyTopic != "xinjia-notify" {
		t.Errorf("NtfyTopic = %q", cfg.NtfyTopic)
	}
}

func TestNtfyBaseURLRejectsCredentials(t *testing.T) {
	env := baseEnv()
	env["NTFY_ENABLED"] = "true"
	env["NTFY_BASE_URL"] = "https://user:pass@ntfy.example.com"
	env["NTFY_TOPIC"] = "topic"
	env["NTFY_TOKEN"] = "tk_secret"
	_, err := LoadFromEnv(envMap(env))
	if err == nil || !strings.Contains(err.Error(), "must not embed credentials") {
		t.Fatalf("err = %v, want credential rejection", err)
	}
}

func TestDisabledNtfyIgnoresNtfyFields(t *testing.T) {
	env := baseEnv()
	env["NTFY_ENABLED"] = "false"
	cfg, err := LoadFromEnv(envMap(env))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if cfg.NtfyBaseURL != "" || cfg.NtfyTopic != "" || cfg.NtfyToken != "" {
		t.Errorf("ntfy fields must stay empty when disabled: %+v", cfg)
	}
}

func TestLogValueRedactsSecrets(t *testing.T) {
	env := baseEnv()
	env["NTFY_ENABLED"] = "true"
	env["NTFY_BASE_URL"] = "http://ntfy.internal"
	env["NTFY_TOPIC"] = "xinjia-secret-topic"
	env["NTFY_TOKEN"] = "tk_super_secret"
	cfg, err := LoadFromEnv(envMap(env))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	out := cfg.LogValue().String()
	for _, secret := range []string{validWrite, validPhone, "tk_super_secret", "xinjia-secret-topic"} {
		if strings.Contains(out, secret) {
			t.Fatalf("LogValue leaked %q: %s", secret, out)
		}
	}
}
