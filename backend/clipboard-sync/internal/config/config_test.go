package config

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
	"time"
)

const (
	validPhoneToken   = "phone_token_0123456789abcdef0123456789abcdef"
	validWindowsToken = "windows_token_fedcba9876543210fedcba98765432"
)

func envLookup(m map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) {
		v, ok := m[k]
		return v, ok
	}
}

func TestLoadFromEnvDefaults(t *testing.T) {
	cfg, err := LoadFromEnv(envLookup(map[string]string{
		"PHONE_TOKEN":   validPhoneToken,
		"WINDOWS_TOKEN": validWindowsToken,
	}))
	if err != nil {
		t.Fatalf("expected valid config, got error: %v", err)
	}
	if cfg.ListenAddr != ":8080" {
		t.Fatalf("ListenAddr = %q, want :8080", cfg.ListenAddr)
	}
	if cfg.MessageTTL != 5*time.Minute {
		t.Fatalf("MessageTTL = %v, want 5m", cfg.MessageTTL)
	}
	if cfg.MaxTextBytes != 262144 {
		t.Fatalf("MaxTextBytes = %d, want 262144", cfg.MaxTextBytes)
	}
	if cfg.ReaperInterval != 10*time.Second {
		t.Fatalf("ReaperInterval = %v, want 10s", cfg.ReaperInterval)
	}
	if cfg.DedupTTL != 10*time.Minute || cfg.DedupMaxEntries != 512 {
		t.Fatalf("unexpected dedup defaults: ttl=%v max=%d", cfg.DedupTTL, cfg.DedupMaxEntries)
	}
	if cfg.NtfyEnabled {
		t.Fatalf("NtfyEnabled = true, want false")
	}
}

func TestLoadFromEnvTokenValidation(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
		want string
	}{
		{
			name: "missing both tokens",
			env:  map[string]string{},
			want: "PHONE_TOKEN is required",
		},
		{
			name: "missing windows token",
			env: map[string]string{
				"PHONE_TOKEN": validPhoneToken,
			},
			want: "WINDOWS_TOKEN is required",
		},
		{
			name: "short token rejected",
			env: map[string]string{
				"PHONE_TOKEN":   "too-short",
				"WINDOWS_TOKEN": validWindowsToken,
			},
			want: "at least 43 characters",
		},
		{
			name: "whitespace in token rejected",
			env: map[string]string{
				"PHONE_TOKEN":   validPhoneToken + " ",
				"WINDOWS_TOKEN": validWindowsToken,
			},
			want: "printable non-whitespace",
		},
		{
			name: "identical tokens rejected",
			env: map[string]string{
				"PHONE_TOKEN":   validPhoneToken,
				"WINDOWS_TOKEN": validPhoneToken,
			},
			want: "must be distinct",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := LoadFromEnv(envLookup(tc.env))
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.want)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.want)
			}
			// Never echo secret token values in error messages.
			if strings.Contains(err.Error(), validPhoneToken) || strings.Contains(err.Error(), validWindowsToken) {
				t.Fatalf("error leaked secret token: %q", err.Error())
			}
		})
	}
}

func TestLoadFromEnvNtfyValidation(t *testing.T) {
	base := func(extra map[string]string) map[string]string {
		m := map[string]string{
			"PHONE_TOKEN":   validPhoneToken,
			"WINDOWS_TOKEN": validWindowsToken,
			"NTFY_ENABLED":  "true",
		}
		for k, v := range extra {
			m[k] = v
		}
		return m
	}

	if _, err := LoadFromEnv(envLookup(base(nil))); err == nil {
		t.Fatal("expected error when ntfy enabled without url/topic/token")
	}

	if _, err := LoadFromEnv(envLookup(base(map[string]string{
		"NTFY_BASE_URL": "ftp://ntfy.example.com",
		"NTFY_TOPIC":    "clip_notify",
		"NTFY_TOKEN":    "tk_secret",
	}))); err == nil || !strings.Contains(err.Error(), "http or https") {
		t.Fatalf("expected scheme error, got %v", err)
	}

	if _, err := LoadFromEnv(envLookup(base(map[string]string{
		"NTFY_BASE_URL": "https://user:pass@ntfy.example.com",
		"NTFY_TOPIC":    "clip_notify",
		"NTFY_TOKEN":    "tk_secret",
	}))); err == nil || !strings.Contains(err.Error(), "must not embed credentials") {
		t.Fatalf("expected embedded creds error, got %v", err)
	}

	if _, err := LoadFromEnv(envLookup(base(map[string]string{
		"NTFY_BASE_URL": "https://ntfy.example.com/",
		"NTFY_TOPIC":    "bad/topic",
		"NTFY_TOKEN":    "tk_secret",
	}))); err == nil || !strings.Contains(err.Error(), "NTFY_TOPIC") {
		t.Fatalf("expected topic validation error, got %v", err)
	}

	cfg, err := LoadFromEnv(envLookup(base(map[string]string{
		"NTFY_BASE_URL": "https://ntfy.example.com///",
		"NTFY_TOPIC":    "clip-notify_1",
		"NTFY_TOKEN":    "tk_secret_value",
	})))
	if err != nil {
		t.Fatalf("expected valid ntfy config, got %v", err)
	}
	if cfg.NtfyBaseURL != "https://ntfy.example.com" {
		t.Fatalf("NtfyBaseURL = %q, want trailing slashes trimmed", cfg.NtfyBaseURL)
	}
}

func TestConfigLogValueRedactsSecrets(t *testing.T) {
	cfg, err := LoadFromEnv(envLookup(map[string]string{
		"PHONE_TOKEN":   validPhoneToken,
		"WINDOWS_TOKEN": validWindowsToken,
		"NTFY_ENABLED":  "true",
		"NTFY_BASE_URL": "https://ntfy.example.com",
		"NTFY_TOPIC":    "clip-topic",
		"NTFY_TOKEN":    "tk_super_secret_ntfy_token",
	}))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var buf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&buf, nil))
	logger.Info("startup", "cfg", cfg)

	out := buf.String()
	for _, secret := range []string{validPhoneToken, validWindowsToken, "tk_super_secret_ntfy_token"} {
		if strings.Contains(out, secret) {
			t.Fatalf("slog output leaked secret %q: %s", secret, out)
		}
	}
}
