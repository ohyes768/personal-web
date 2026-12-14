package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	AppDirName          = "ClipboardSync"
	ConfigFileName      = "config.json"
	StateFileName       = "state.json"
	LogFileName         = "clipboard-sync.log"
	DefaultHotkey       = "Ctrl+Alt+V"
	DefaultPollInterval = 2
	MinPollInterval     = 1
	MaxPollInterval     = 60
)

// Win32 modifier constants (mirrored here so config validation is platform-independent).
const (
	ModAlt      uint32 = 0x0001
	ModControl  uint32 = 0x0002
	ModShift    uint32 = 0x0004
	ModWin      uint32 = 0x0008
	ModNoRepeat uint32 = 0x4000
)

var (
	ErrEmptyServerURL     = errors.New("server_url is required")
	ErrInvalidServerURL   = errors.New("invalid server_url")
	ErrInvalidToken       = errors.New("invalid token")
	ErrInvalidHotkey      = errors.New("invalid hotkey")
	ErrInvalidPollSeconds = errors.New("poll_interval_seconds out of range")
	ErrCredentialNotFound = errors.New("credential not found")
)

// Config holds persisted user settings stored in config.json.
// Device tokens are never stored in Config; they live in the Windows Credential Manager.
type Config struct {
	ServerURL           string `json:"server_url"`
	Hotkey              string `json:"hotkey"`
	PollIntervalSeconds int    `json:"poll_interval_seconds"`
	AutoReceive         bool   `json:"auto_receive"`
	StartAtLogin        bool   `json:"start_at_login"`
}

// DefaultConfig returns the initial defaults specified by the plan.
func DefaultConfig() Config {
	return Config{
		ServerURL:           "",
		Hotkey:              DefaultHotkey,
		PollIntervalSeconds: DefaultPollInterval,
		AutoReceive:         true,
		StartAtLogin:        false,
	}
}

// NormalizeAndValidate checks all fields of Config and returns a normalized copy.
// When requireServer is false, an empty ServerURL is accepted (first-run state).
func (c Config) NormalizeAndValidate(requireServer bool) (Config, error) {
	out := c
	if strings.TrimSpace(out.ServerURL) == "" {
		if requireServer {
			return Config{}, ErrEmptyServerURL
		}
		out.ServerURL = ""
	} else {
		canonical, err := ValidateServerURL(out.ServerURL)
		if err != nil {
			return Config{}, err
		}
		out.ServerURL = canonical
	}

	if strings.TrimSpace(out.Hotkey) == "" {
		out.Hotkey = DefaultHotkey
	}
	spec, err := ParseHotkey(out.Hotkey)
	if err != nil {
		return Config{}, err
	}
	out.Hotkey = spec.Canonical

	if out.PollIntervalSeconds == 0 {
		out.PollIntervalSeconds = DefaultPollInterval
	}
	if out.PollIntervalSeconds < MinPollInterval || out.PollIntervalSeconds > MaxPollInterval {
		return Config{}, fmt.Errorf("%w: must be between %d and %d", ErrInvalidPollSeconds, MinPollInterval, MaxPollInterval)
	}
	return out, nil
}

// ValidateServerURL validates that raw is an HTTPS origin only (optional port, no userinfo,
// no path other than optional trailing '/', no query, no fragment) and returns canonical form
// without a trailing slash.
func ValidateServerURL(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", ErrEmptyServerURL
	}
	if strings.ContainsAny(s, " \t\r\n?#") {
		return "", fmt.Errorf("%w: must not contain whitespace, query, or fragment", ErrInvalidServerURL)
	}
	u, err := url.Parse(s)
	if err != nil {
		return "", fmt.Errorf("%w: parse error", ErrInvalidServerURL)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return "", fmt.Errorf("%w: only https is allowed", ErrInvalidServerURL)
	}
	if u.Opaque != "" {
		return "", fmt.Errorf("%w: opaque URL not allowed", ErrInvalidServerURL)
	}
	if u.User != nil {
		return "", fmt.Errorf("%w: embedded credentials are not allowed", ErrInvalidServerURL)
	}
	if u.Host == "" {
		return "", fmt.Errorf("%w: host is required", ErrInvalidServerURL)
	}
	hostname := u.Hostname()
	if hostname == "" {
		return "", fmt.Errorf("%w: hostname is required", ErrInvalidServerURL)
	}
	if port := u.Port(); port != "" {
		p, err := strconv.Atoi(port)
		if err != nil || p < 1 || p > 65535 {
			return "", fmt.Errorf("%w: invalid port", ErrInvalidServerURL)
		}
	}
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", fmt.Errorf("%w: query and fragment are not allowed", ErrInvalidServerURL)
	}
	if u.RawPath != "" || (u.Path != "" && u.Path != "/") {
		return "", fmt.Errorf("%w: path is not allowed, provide origin only", ErrInvalidServerURL)
	}

	hostLower := strings.ToLower(hostname)
	var canonicalHost string
	if port := u.Port(); port != "" {
		canonicalHost = net.JoinHostPort(hostLower, port)
	} else if strings.Contains(hostLower, ":") {
		// IPv6 literal without port.
		canonicalHost = "[" + hostLower + "]"
	} else {
		canonicalHost = hostLower
	}
	return "https://" + canonicalHost, nil
}

// ValidateToken verifies that token is non-empty printable non-whitespace ASCII.
func ValidateToken(token string) error {
	if token == "" {
		return fmt.Errorf("%w: token is empty", ErrInvalidToken)
	}
	if len(token) > 4096 {
		return fmt.Errorf("%w: token is too long", ErrInvalidToken)
	}
	for i := 0; i < len(token); i++ {
		if token[i] <= 0x20 || token[i] >= 0x7f {
			return fmt.Errorf("%w: token must contain printable non-whitespace ASCII only", ErrInvalidToken)
		}
	}
	return nil
}

// HotkeySpec represents a parsed Windows RegisterHotKey chord.
type HotkeySpec struct {
	Modifiers uint32 // Without ModNoRepeat; callers OR ModNoRepeat when registering.
	VK        uint32
	Canonical string
}

var namedVK = map[string]struct {
	vk   uint32
	name string
}{
	"SPACE":    {0x20, "Space"},
	"TAB":      {0x09, "Tab"},
	"INSERT":   {0x2D, "Insert"},
	"INS":      {0x2D, "Insert"},
	"DELETE":   {0x2E, "Delete"},
	"DEL":      {0x2E, "Delete"},
	"HOME":     {0x24, "Home"},
	"END":      {0x23, "End"},
	"PAGEUP":   {0x21, "PageUp"},
	"PGUP":     {0x21, "PageUp"},
	"PAGEDOWN": {0x22, "PageDown"},
	"PGDN":     {0x22, "PageDown"},
	"UP":       {0x26, "Up"},
	"DOWN":     {0x28, "Down"},
	"LEFT":     {0x25, "Left"},
	"RIGHT":    {0x27, "Right"},
	";":        {0xBA, ";"},
	"=":        {0xBB, "="},
	",":        {0xBC, ","},
	"-":        {0xBD, "-"},
	".":        {0xBE, "."},
	"/":        {0xBF, "/"},
	"`":        {0xC0, "`"},
	"[":        {0xDB, "["},
	"\\":       {0xDC, "\\"},
	"]":        {0xDD, "]"},
	"'":        {0xDE, "'"},
}

var vkToName = func() map[uint32]string {
	m := make(map[uint32]string, 96)
	for c := uint32('A'); c <= 'Z'; c++ {
		m[c] = string(rune(c))
	}
	for c := uint32('0'); c <= '9'; c++ {
		m[c] = string(rune(c))
	}
	for i := uint32(1); i <= 24; i++ {
		m[0x70+i-1] = fmt.Sprintf("F%d", i)
	}
	for _, entry := range namedVK {
		m[entry.vk] = entry.name
	}
	return m
}()

// ParseHotkey parses a chord string like "Ctrl+Alt+V" into Win32 modifiers and virtual key code.
func ParseHotkey(raw string) (HotkeySpec, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return HotkeySpec{}, fmt.Errorf("%w: empty hotkey", ErrInvalidHotkey)
	}
	parts := strings.Split(s, "+")
	var mods uint32
	var vk uint32
	var keyName string

	for _, p := range parts {
		tok := strings.TrimSpace(p)
		if tok == "" {
			return HotkeySpec{}, fmt.Errorf("%w: empty token in %q", ErrInvalidHotkey, raw)
		}
		upper := strings.ToUpper(tok)
		switch upper {
		case "CTRL", "CONTROL":
			if mods&ModControl != 0 {
				return HotkeySpec{}, fmt.Errorf("%w: duplicate modifier Ctrl", ErrInvalidHotkey)
			}
			mods |= ModControl
		case "ALT":
			if mods&ModAlt != 0 {
				return HotkeySpec{}, fmt.Errorf("%w: duplicate modifier Alt", ErrInvalidHotkey)
			}
			mods |= ModAlt
		case "SHIFT":
			if mods&ModShift != 0 {
				return HotkeySpec{}, fmt.Errorf("%w: duplicate modifier Shift", ErrInvalidHotkey)
			}
			mods |= ModShift
		case "WIN", "META", "SUPER":
			if mods&ModWin != 0 {
				return HotkeySpec{}, fmt.Errorf("%w: duplicate modifier Win", ErrInvalidHotkey)
			}
			mods |= ModWin
		default:
			if vk != 0 {
				return HotkeySpec{}, fmt.Errorf("%w: multiple non-modifier keys", ErrInvalidHotkey)
			}
			parsedVK, parsedName, ok := parseVirtualKey(upper)
			if !ok {
				return HotkeySpec{}, fmt.Errorf("%w: unsupported key %q", ErrInvalidHotkey, tok)
			}
			vk = parsedVK
			keyName = parsedName
		}
	}

	if mods == 0 {
		return HotkeySpec{}, fmt.Errorf("%w: at least one modifier (Ctrl/Alt/Shift/Win) is required", ErrInvalidHotkey)
	}
	if vk == 0 {
		return HotkeySpec{}, fmt.Errorf("%w: a main key is required", ErrInvalidHotkey)
	}

	return HotkeySpec{
		Modifiers: mods,
		VK:        vk,
		Canonical: formatHotkeyTokens(mods, keyName),
	}, nil
}

// FormatHotkey formats Win32 modifiers and VK code into a canonical chord string.
func FormatHotkey(mods uint32, vk uint32) (string, error) {
	mods &= ModAlt | ModControl | ModShift | ModWin
	if mods == 0 {
		return "", fmt.Errorf("%w: at least one modifier is required", ErrInvalidHotkey)
	}
	name, ok := vkToName[vk]
	if !ok {
		return "", fmt.Errorf("%w: unsupported virtual key 0x%X", ErrInvalidHotkey, vk)
	}
	return formatHotkeyTokens(mods, name), nil
}

func formatHotkeyTokens(mods uint32, keyName string) string {
	var b []string
	if mods&ModControl != 0 {
		b = append(b, "Ctrl")
	}
	if mods&ModAlt != 0 {
		b = append(b, "Alt")
	}
	if mods&ModShift != 0 {
		b = append(b, "Shift")
	}
	if mods&ModWin != 0 {
		b = append(b, "Win")
	}
	b = append(b, keyName)
	return strings.Join(b, "+")
}

func parseVirtualKey(upper string) (uint32, string, bool) {
	if len(upper) == 1 {
		c := upper[0]
		if c >= 'A' && c <= 'Z' {
			return uint32(c), upper, true
		}
		if c >= '0' && c <= '9' {
			return uint32(c), upper, true
		}
	}
	if strings.HasPrefix(upper, "F") && len(upper) >= 2 && len(upper) <= 3 {
		if n, err := strconv.Atoi(upper[1:]); err == nil && n >= 1 && n <= 24 {
			return uint32(0x70 + n - 1), fmt.Sprintf("F%d", n), true
		}
	}
	if entry, ok := namedVK[upper]; ok {
		return entry.vk, entry.name, true
	}
	return 0, "", false
}

// DefaultAppDir returns %LOCALAPPDATA%\ClipboardSync on Windows (or user config dir fallback).
func DefaultAppDir() (string, error) {
	if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
		return filepath.Join(localAppData, AppDirName), nil
	}
	base, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("resolve app data dir: %w", err)
	}
	return filepath.Join(base, AppDirName), nil
}

// Store manages config.json, state.json, and log paths under one application directory.
type Store struct {
	dir string
}

// NewStore creates a Store rooted at dir. If dir is empty, DefaultAppDir is used.
func NewStore(dir string) (*Store, error) {
	if strings.TrimSpace(dir) == "" {
		var err error
		dir, err = DefaultAppDir()
		if err != nil {
			return nil, err
		}
	}
	return &Store{dir: dir}, nil
}

// Dir returns the storage directory path.
func (s *Store) Dir() string {
	return s.dir
}

// ConfigPath returns the full path to config.json.
func (s *Store) ConfigPath() string {
	return filepath.Join(s.dir, ConfigFileName)
}

// StatePath returns the full path to state.json.
func (s *Store) StatePath() string {
	return filepath.Join(s.dir, StateFileName)
}

// LogPath returns the full path to clipboard-sync.log.
func (s *Store) LogPath() string {
	return filepath.Join(s.dir, LogFileName)
}

// LoadConfig loads config.json. If it does not exist, returns DefaultConfig(), false, nil.
func (s *Store) LoadConfig() (Config, bool, error) {
	data, err := os.ReadFile(s.ConfigPath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return DefaultConfig(), false, nil
		}
		return Config{}, false, fmt.Errorf("read config: %w", err)
	}
	cfg := DefaultConfig()
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return Config{}, true, fmt.Errorf("parse config: %w", err)
	}
	norm, err := cfg.NormalizeAndValidate(false)
	if err != nil {
		return Config{}, true, err
	}
	return norm, true, nil
}

// SaveConfig validates and atomically writes config.json.
func (s *Store) SaveConfig(cfg Config) error {
	norm, err := cfg.NormalizeAndValidate(false)
	if err != nil {
		return err
	}
	data, err := json.MarshalIndent(norm, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal config: %w", err)
	}
	data = append(data, '\n')
	return writeFileAtomic(s.ConfigPath(), data, 0o600)
}

// ClearLocalData removes config.json, state.json, and rotating log files under s.dir.
// It ignores missing files and tries to remove s.dir if it becomes empty.
func (s *Store) ClearLocalData() error {
	var errs []error
	for _, p := range []string{s.ConfigPath(), s.StatePath()} {
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	if err := RemoveLogs(s.dir); err != nil {
		errs = append(errs, err)
	}
	// Best-effort remove app directory if now empty.
	_ = os.Remove(s.dir)
	return errors.Join(errs...)
}
