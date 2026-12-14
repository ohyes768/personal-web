package config

import (
	"bytes"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateServerURL(t *testing.T) {
	valid := []struct {
		in   string
		want string
	}{
		{"https://clip.example.com", "https://clip.example.com"},
		{"https://CLIP.Example.COM/", "https://clip.example.com"},
		{"  https://clip.example.com:9443/  ", "https://clip.example.com:9443"},
		{"https://127.0.0.1:8443", "https://127.0.0.1:8443"},
		{"https://[::1]:8443/", "https://[::1]:8443"},
		{"https://[::1]", "https://[::1]"},
	}
	for _, tc := range valid {
		got, err := ValidateServerURL(tc.in)
		if err != nil {
			t.Errorf("ValidateServerURL(%q) unexpected error: %v", tc.in, err)
			continue
		}
		if got != tc.want {
			t.Errorf("ValidateServerURL(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	invalid := []string{
		"",
		"   ",
		"http://clip.example.com",
		"ftp://clip.example.com",
		"clip.example.com",
		"https://",
		"https://user:pass@clip.example.com",
		"https://user@clip.example.com",
		"https://clip.example.com/api",
		"https://clip.example.com/sub/",
		"https://clip.example.com?token=abc",
		"https://clip.example.com/?",
		"https://clip.example.com#frag",
		"https://clip.example.com:99999",
		"https://clip.example.com:0",
		"https://clip.example.com:abc",
	}
	for _, in := range invalid {
		if got, err := ValidateServerURL(in); err == nil {
			t.Errorf("ValidateServerURL(%q) = %q, expected error", in, got)
		}
	}
}

func TestParseAndFormatHotkey(t *testing.T) {
	spec, err := ParseHotkey("alt+ctrl+v")
	if err != nil {
		t.Fatalf("ParseHotkey failed: %v", err)
	}
	if spec.Modifiers != (ModControl | ModAlt) || spec.VK != 'V' || spec.Canonical != "Ctrl+Alt+V" {
		t.Fatalf("unexpected spec: %+v", spec)
	}

	formatted, err := FormatHotkey(spec.Modifiers, spec.VK)
	if err != nil || formatted != "Ctrl+Alt+V" {
		t.Fatalf("FormatHotkey = (%q, %v), want Ctrl+Alt+V", formatted, err)
	}

	specF, err := ParseHotkey("Ctrl+Shift+F9")
	if err != nil || specF.VK != 0x78 || specF.Canonical != "Ctrl+Shift+F9" {
		t.Fatalf("F9 parse failed: %+v, %v", specF, err)
	}

	badHotkeys := []string{"", "V", "Ctrl+", "Ctrl+Ctrl+V", "Ctrl+A+B", "Ctrl+UnknownKey"}
	for _, bad := range badHotkeys {
		if _, err := ParseHotkey(bad); err == nil {
			t.Errorf("ParseHotkey(%q) expected error", bad)
		}
	}
}

func TestConfigAndStatePersistence(t *testing.T) {
	dir := t.TempDir()
	store, err := NewStore(dir)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	// Missing config returns defaults.
	cfg, existed, err := store.LoadConfig()
	if err != nil || existed {
		t.Fatalf("LoadConfig missing: cfg=%+v existed=%v err=%v", cfg, existed, err)
	}
	if cfg.Hotkey != "Ctrl+Alt+V" || cfg.PollIntervalSeconds != 2 || !cfg.AutoReceive || cfg.StartAtLogin {
		t.Fatalf("unexpected default config: %+v", cfg)
	}

	// Save and reload config.
	cfg.ServerURL = "https://CLIP.Example.com:9443/"
	cfg.AutoReceive = false
	cfg.StartAtLogin = true
	if err := store.SaveConfig(cfg); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	loaded, existed, err := store.LoadConfig()
	if err != nil || !existed {
		t.Fatalf("LoadConfig saved: existed=%v err=%v", existed, err)
	}
	if loaded.ServerURL != "https://clip.example.com:9443" || loaded.AutoReceive || !loaded.StartAtLogin {
		t.Fatalf("loaded mismatch: %+v", loaded)
	}

	// Confirm config.json never contains token fields.
	raw, err := os.ReadFile(store.ConfigPath())
	if err != nil {
		t.Fatalf("read config.json: %v", err)
	}
	if strings.Contains(strings.ToLower(string(raw)), "token") {
		t.Fatalf("config.json must not store token: %s", string(raw))
	}

	// State save and server isolation.
	id := "9f5299069dc041dc91b161a2af0821ca"
	if err := store.SaveState(State{ServerID: loaded.ServerURL, LastWrittenID: id}); err != nil {
		t.Fatalf("SaveState: %v", err)
	}
	st, err := store.LoadState(loaded.ServerURL)
	if err != nil || st.LastWrittenID != id {
		t.Fatalf("LoadState same server: st=%+v err=%v", st, err)
	}
	// Switching servers returns empty state so old server IDs do not collide.
	stOther, err := store.LoadState("https://other.example.com")
	if err != nil || stOther.LastWrittenID != "" {
		t.Fatalf("LoadState different server should be empty: st=%+v err=%v", stOther, err)
	}

	// ClearLocalData deletes config, state, and logs.
	if err := os.WriteFile(store.LogPath(), []byte("log"), 0o600); err != nil {
		t.Fatalf("write dummy log: %v", err)
	}
	if err := store.ClearLocalData(); err != nil {
		t.Fatalf("ClearLocalData: %v", err)
	}
	for _, p := range []string{store.ConfigPath(), store.StatePath(), store.LogPath()} {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("expected %s to be deleted, stat err=%v", p, err)
		}
	}
}

func TestRotatingWriterAndSanitizedLogger(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, LogFileName)
	rw, err := NewRotatingWriter(logPath, 128, 2)
	if err != nil {
		t.Fatalf("NewRotatingWriter: %v", err)
	}
	for i := 0; i < 20; i++ {
		if _, err := rw.Write([]byte("01234567890123456789012345678901\n")); err != nil {
			t.Fatalf("Write %d: %v", i, err)
		}
	}
	if err := rw.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	if _, err := os.Stat(logPath); err != nil {
		t.Fatalf("active log missing: %v", err)
	}
	if _, err := os.Stat(logPath + ".1"); err != nil {
		t.Fatalf("backup .1 missing: %v", err)
	}
	if _, err := os.Stat(logPath + ".2"); err != nil {
		t.Fatalf("backup .2 missing: %v", err)
	}
	if _, err := os.Stat(logPath + ".3"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("backup .3 should not exist, err=%v", err)
	}

	// Sanitizer redacts sensitive keys.
	var buf bytes.Buffer
	logger := NewSanitizedLoggerWithWriter(&buf, slog.LevelInfo)
	logger.Info("send",
		slog.Int("status", 201),
		slog.String("token", "SUPER_SECRET_TOKEN_XYZ"),
		slog.String("clipboard_text", "SENSITIVE_CLIPBOARD_BODY"),
		slog.String("authorization", "Bearer SECRET"),
	)
	out := buf.String()
	for _, leak := range []string{"SUPER_SECRET_TOKEN_XYZ", "SENSITIVE_CLIPBOARD_BODY", "Bearer SECRET"} {
		if strings.Contains(out, leak) {
			t.Fatalf("log leaked sensitive value %q: %s", leak, out)
		}
	}
	if !strings.Contains(out, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] in log output: %s", out)
	}
}
