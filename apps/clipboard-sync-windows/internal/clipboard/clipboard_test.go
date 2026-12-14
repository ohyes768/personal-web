package clipboard

import (
	"context"
	"errors"
	"strings"
	"testing"

	"clipboard-sync-windows/internal/api"
)

func TestUTF16EncodeDecodeRoundTrip(t *testing.T) {
	samples := []string{
		"hello world",
		"  leading and trailing spaces  ",
		"第一行\r\n第二行\n第三行\t\"quotes\" \\backslash\\",
		"Emoji: 🚀🔥👨‍👩‍👧‍👦🎉 中文混合 https://example.com/?a=1&b=2",
		strings.Repeat("a", api.MaxTextBytes),
	}
	for _, s := range samples {
		u16, err := EncodeUTF16NullTerminated(s)
		if err != nil {
			t.Fatalf("EncodeUTF16NullTerminated failed for len=%d: %v", len(s), err)
		}
		if len(u16) == 0 || u16[len(u16)-1] != 0 {
			t.Fatalf("missing NUL terminator")
		}
		got := DecodeUTF16NullTerminated(u16)
		if got != s {
			t.Fatalf("roundtrip mismatch: got len=%d want len=%d", len(got), len(s))
		}
	}

	if _, err := EncodeUTF16NullTerminated(""); !errors.Is(err, ErrEmptyText) {
		t.Fatalf("empty err=%v, want ErrEmptyText", err)
	}
	if _, err := EncodeUTF16NullTerminated(strings.Repeat("x", api.MaxTextBytes+1)); !errors.Is(err, ErrTextTooLarge) {
		t.Fatalf("oversized err=%v, want ErrTextTooLarge", err)
	}
	if _, err := EncodeUTF16NullTerminated("bad\x00nul"); !errors.Is(err, ErrInvalidText) {
		t.Fatalf("nul err=%v, want ErrInvalidText", err)
	}
}

func TestMockClipboardSequenceAndBusyBehavior(t *testing.T) {
	cb := NewMockClipboard("initial text")
	ctx := context.Background()

	// Busy twice, then succeeds if sequence unchanged.
	cb.SetBusyReads(2)
	snap, err := cb.ReadText(ctx, nil)
	if err != nil || snap.Text != "initial text" {
		t.Fatalf("ReadText after busy = (%+v, %v)", snap, err)
	}

	// Sequence changes during busy retry -> aborts with ErrSequenceChanged.
	cb.SetBusyReads(2)
	cb.OnBeforeReadAttempt = func(attempt int) {
		if attempt == 2 {
			cb.SetLocalText("new copy during retry")
		}
	}
	_, err = cb.ReadText(ctx, nil)
	cb.OnBeforeReadAttempt = nil
	if !errors.Is(err, ErrSequenceChanged) {
		t.Fatalf("expected ErrSequenceChanged, got %v", err)
	}

	// Non-text format (image) rejected with ErrNoTextFormat.
	cb.SetLocalNonText()
	if _, err := cb.ReadText(ctx, nil); !errors.Is(err, ErrNoTextFormat) {
		t.Fatalf("expected ErrNoTextFormat, got %v", err)
	}

	// WriteText aborts cleanly when beforeWrite returns error.
	cb.SetLocalText("keep me")
	sentinel := errors.New("abort write")
	err = cb.WriteText(ctx, "incoming", func(Sequence) error { return sentinel })
	if !errors.Is(err, sentinel) {
		t.Fatalf("expected sentinel, got %v", err)
	}
	if cur, ok := cb.CurrentText(); !ok || cur != "keep me" {
		t.Fatalf("local clipboard was modified despite abort: (%q, %v)", cur, ok)
	}

	// EmptyClipboard succeeds then SetClipboardData fails -> ErrWriteAfterEmptyFailed.
	cb.SetFailWriteAfterEmpty(true)
	err = cb.WriteText(ctx, "incoming", nil)
	if !errors.Is(err, ErrWriteAfterEmptyFailed) {
		t.Fatalf("expected ErrWriteAfterEmptyFailed, got %v", err)
	}
}
