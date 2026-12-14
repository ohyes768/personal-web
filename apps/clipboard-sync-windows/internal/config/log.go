package config

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const (
	DefaultLogMaxBytes   int64 = 1 << 20 // 1 MiB per file
	DefaultLogMaxBackups int   = 3
)

// RotatingWriter is a bounded-size, thread-safe log file writer.
type RotatingWriter struct {
	mu         sync.Mutex
	path       string
	maxBytes   int64
	maxBackups int
	file       *os.File
	size       int64
}

// NewRotatingWriter opens (or creates) a log file with size-based rotation.
func NewRotatingWriter(path string, maxBytes int64, maxBackups int) (*RotatingWriter, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultLogMaxBytes
	}
	if maxBackups < 1 {
		maxBackups = DefaultLogMaxBackups
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("create log dir: %w", err)
	}
	w := &RotatingWriter{
		path:       path,
		maxBytes:   maxBytes,
		maxBackups: maxBackups,
	}
	if err := w.openLocked(); err != nil {
		return nil, err
	}
	return w, nil
}

func (w *RotatingWriter) openLocked() error {
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("open log file: %w", err)
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return fmt.Errorf("stat log file: %w", err)
	}
	w.file = f
	w.size = info.Size()
	return nil
}

func (w *RotatingWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()

	if w.file == nil {
		if err := w.openLocked(); err != nil {
			return 0, err
		}
	}
	if w.size+int64(len(p)) > w.maxBytes && w.size > 0 {
		if err := w.rotateLocked(); err != nil {
			return 0, err
		}
	}
	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}

func (w *RotatingWriter) rotateLocked() error {
	if w.file != nil {
		_ = w.file.Close()
		w.file = nil
	}
	// Remove oldest backup.
	oldest := fmt.Sprintf("%s.%d", w.path, w.maxBackups)
	_ = os.Remove(oldest)

	// Shift backups upward: .(N-1) -> .N
	for i := w.maxBackups - 1; i >= 1; i-- {
		src := fmt.Sprintf("%s.%d", w.path, i)
		dst := fmt.Sprintf("%s.%d", w.path, i+1)
		if _, err := os.Stat(src); err == nil {
			_ = replaceFileAtomic(src, dst)
		}
	}
	if _, err := os.Stat(w.path); err == nil {
		_ = replaceFileAtomic(w.path, w.path+".1")
	}
	return w.openLocked()
}

func (w *RotatingWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		return nil
	}
	err := w.file.Close()
	w.file = nil
	return err
}

// NewSanitizedLogger builds an slog.Logger backed by a bounded rotating log file.
// Defense-in-depth redacts any attribute key that could hold clipboard content or secrets.
func NewSanitizedLogger(logPath string, level slog.Level) (*slog.Logger, io.Closer, error) {
	rw, err := NewRotatingWriter(logPath, DefaultLogMaxBytes, DefaultLogMaxBackups)
	if err != nil {
		return nil, nil, err
	}
	logger := NewSanitizedLoggerWithWriter(rw, level)
	return logger, rw, nil
}

// NewSanitizedLoggerWithWriter builds a sanitized slog.Logger writing to w (useful in tests).
func NewSanitizedLoggerWithWriter(w io.Writer, level slog.Level) *slog.Logger {
	h := slog.NewTextHandler(w, &slog.HandlerOptions{
		Level: level,
		ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
			if isSensitiveLogKey(a.Key) {
				return slog.String(a.Key, "[REDACTED]")
			}
			return a
		},
	})
	return slog.New(h)
}

func isSensitiveLogKey(key string) bool {
	k := strings.ToLower(strings.TrimSpace(key))
	for _, needle := range []string{"token", "authorization", "password", "secret", "clipboard", "body", "text", "header"} {
		if strings.Contains(k, needle) {
			return true
		}
	}
	return false
}

// RemoveLogs deletes clipboard-sync.log and any rotated backups inside dir.
func RemoveLogs(dir string) error {
	base := filepath.Join(dir, LogFileName)
	var errs []error
	if err := os.Remove(base); err != nil && !errors.Is(err, os.ErrNotExist) {
		errs = append(errs, err)
	}
	for i := 1; i <= DefaultLogMaxBackups+2; i++ {
		p := fmt.Sprintf("%s.%d", base, i)
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
