package clipboard

import (
	"context"
	"errors"
	"time"
	"unicode/utf16"

	"clipboard-sync-windows/internal/api"
)

const (
	DefaultRetryBudget   = 500 * time.Millisecond
	DefaultRetryInterval = 20 * time.Millisecond
)

var (
	ErrBusy                  = errors.New("clipboard is busy")
	ErrSequenceChanged       = errors.New("clipboard changed during capture")
	ErrNoTextFormat          = errors.New("clipboard does not contain plain text")
	ErrEmptyText             = errors.New("clipboard text is empty")
	ErrTextTooLarge          = errors.New("clipboard text exceeds size limit")
	ErrInvalidText           = errors.New("clipboard text is invalid")
	ErrEmptyFailed           = errors.New("EmptyClipboard failed")
	ErrWriteAfterEmptyFailed = errors.New("SetClipboardData failed after EmptyClipboard")
)

// Sequence represents a Windows clipboard sequence number observation.
type Sequence struct {
	Value     uint32
	Available bool
}

// Snapshot is a captured plain-text clipboard snapshot and its sequence state.
type Snapshot struct {
	Text     string
	Sequence Sequence
}

// BeforeWriteFunc is called while holding exclusive OpenClipboard access and before
// EmptyClipboard is invoked. Returning a non-nil error aborts the write without modifying
// the local clipboard.
type BeforeWriteFunc func(current Sequence) error

// Clipboard abstracts Windows clipboard operations so unit tests run with a mock clipboard.
type Clipboard interface {
	SequenceNumber() Sequence
	ReadText(ctx context.Context, initial *Sequence) (Snapshot, error)
	WriteText(ctx context.Context, text string, beforeWrite BeforeWriteFunc) error
}

// EncodeUTF16NullTerminated validates text and encodes it into a NUL-terminated UTF-16 slice.
func EncodeUTF16NullTerminated(text string) ([]uint16, error) {
	if err := api.ValidateText(text); err != nil {
		return nil, mapTextError(err)
	}
	u16 := utf16.Encode([]rune(text))
	u16 = append(u16, 0)
	return u16, nil
}

// DecodeUTF16NullTerminated decodes a UTF-16 slice up to the first NUL terminator (or end of slice).
func DecodeUTF16NullTerminated(u16 []uint16) string {
	end := len(u16)
	for i, v := range u16 {
		if v == 0 {
			end = i
			break
		}
	}
	return string(utf16.Decode(u16[:end]))
}

func mapTextError(err error) error {
	switch {
	case errors.Is(err, api.ErrEmptyText):
		return ErrEmptyText
	case errors.Is(err, api.ErrTextTooLarge):
		return ErrTextTooLarge
	default:
		return ErrInvalidText
	}
}
