package clipboard

import (
	"context"
	"sync"

	"clipboard-sync-windows/internal/api"
)

// MockClipboard is a deterministic in-memory Clipboard for unit and integration tests.
type MockClipboard struct {
	mu                  sync.Mutex
	text                string
	hasText             bool
	seq                 uint32
	seqAvailable        bool
	busyReadsRemaining  int
	busyWritesRemaining int
	busyReadAlways      bool
	busyWriteAlways     bool
	failEmpty           bool
	failWriteAfterEmpty bool

	ReadAttempts  int
	WriteAttempts int
	WriteCount    int

	// Optional hooks invoked right before acquiring the clipboard lock (without holding mu).
	OnBeforeReadAttempt  func(attempt int)
	OnBeforeWriteAttempt func(attempt int)
}

// NewMockClipboard creates an initialized MockClipboard starting at sequence 1.
func NewMockClipboard(initialText string) *MockClipboard {
	m := &MockClipboard{
		seq:          1,
		seqAvailable: true,
	}
	if initialText != "" {
		m.text = initialText
		m.hasText = true
	}
	return m
}

func (m *MockClipboard) SequenceNumber() Sequence {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.seqAvailable {
		return Sequence{Value: 0, Available: false}
	}
	return Sequence{Value: m.seq, Available: true}
}

// SetLocalText simulates the user copying plain text locally (increments sequence number).
func (m *MockClipboard) SetLocalText(text string) Sequence {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.text = text
	m.hasText = true
	m.bumpSeqLocked()
	return Sequence{Value: m.seq, Available: m.seqAvailable}
}

// SetLocalNonText simulates the user copying non-text data such as an image.
func (m *MockClipboard) SetLocalNonText() Sequence {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.text = ""
	m.hasText = false
	m.bumpSeqLocked()
	return Sequence{Value: m.seq, Available: m.seqAvailable}
}

// CurrentText returns the current simulated text and whether CF_UNICODETEXT is present.
func (m *MockClipboard) CurrentText() (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.text, m.hasText
}

// SetSeqAvailable toggles whether GetClipboardSequenceNumber reports a valid sequence.
func (m *MockClipboard) SetSeqAvailable(avail bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.seqAvailable = avail
}

// SetBusyReads makes the next n ReadText attempts encounter clipboard busy.
func (m *MockClipboard) SetBusyReads(n int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.busyReadsRemaining = n
}

// SetBusyReadAlways forces all ReadText attempts to fail with ErrBusy.
func (m *MockClipboard) SetBusyReadAlways(always bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.busyReadAlways = always
}

// SetBusyWrites makes the next n WriteText attempts encounter clipboard busy.
func (m *MockClipboard) SetBusyWrites(n int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.busyWritesRemaining = n
}

// SetBusyWriteAlways forces all WriteText attempts to fail with ErrBusy.
func (m *MockClipboard) SetBusyWriteAlways(always bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.busyWriteAlways = always
}

// SetFailEmpty simulates EmptyClipboard failure (clipboard preserved).
func (m *MockClipboard) SetFailEmpty(fail bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.failEmpty = fail
}

// SetFailWriteAfterEmpty simulates SetClipboardData failure after EmptyClipboard cleared contents.
func (m *MockClipboard) SetFailWriteAfterEmpty(fail bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.failWriteAfterEmpty = fail
}

func (m *MockClipboard) bumpSeqLocked() {
	m.seq++
	if m.seq == 0 {
		m.seq = 1
	}
}

func (m *MockClipboard) ReadText(ctx context.Context, initial *Sequence) (Snapshot, error) {
	var expected Sequence
	if initial != nil {
		expected = *initial
	} else {
		expected = m.SequenceNumber()
	}

	const maxAttempts = 25
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return Snapshot{}, err
		}
		m.mu.Lock()
		hook := m.OnBeforeReadAttempt
		m.mu.Unlock()
		if hook != nil {
			hook(attempt)
		}

		m.mu.Lock()
		m.ReadAttempts++
		if m.busyReadAlways {
			m.mu.Unlock()
			if attempt == maxAttempts {
				return Snapshot{}, ErrBusy
			}
			continue
		}
		if m.busyReadsRemaining > 0 {
			m.busyReadsRemaining--
			m.mu.Unlock()
			if attempt == maxAttempts {
				return Snapshot{}, ErrBusy
			}
			continue
		}

		cur := Sequence{Value: m.seq, Available: m.seqAvailable}
		if !m.seqAvailable {
			cur.Value = 0
		}
		if expected.Available && (!cur.Available || cur.Value != expected.Value) {
			m.mu.Unlock()
			return Snapshot{}, ErrSequenceChanged
		}
		if !m.hasText {
			m.mu.Unlock()
			return Snapshot{}, ErrNoTextFormat
		}
		txt := m.text
		m.mu.Unlock()

		if err := api.ValidateText(txt); err != nil {
			return Snapshot{}, mapTextError(err)
		}
		return Snapshot{Text: txt, Sequence: cur}, nil
	}
	return Snapshot{}, ErrBusy
}

func (m *MockClipboard) WriteText(ctx context.Context, text string, beforeWrite BeforeWriteFunc) error {
	// Validate and prepare UTF-16 buffer BEFORE acquiring clipboard.
	if _, err := EncodeUTF16NullTerminated(text); err != nil {
		return err
	}

	const maxAttempts = 25
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		m.mu.Lock()
		hook := m.OnBeforeWriteAttempt
		m.mu.Unlock()
		if hook != nil {
			hook(attempt)
		}

		m.mu.Lock()
		m.WriteAttempts++
		if m.busyWriteAlways {
			m.mu.Unlock()
			if attempt == maxAttempts {
				return ErrBusy
			}
			continue
		}
		if m.busyWritesRemaining > 0 {
			m.busyWritesRemaining--
			m.mu.Unlock()
			if attempt == maxAttempts {
				return ErrBusy
			}
			continue
		}

		cur := Sequence{Value: m.seq, Available: m.seqAvailable}
		if !m.seqAvailable {
			cur.Value = 0
		}
		if beforeWrite != nil {
			// Run pre-write validation while simulating OpenClipboard lock.
			if err := beforeWrite(cur); err != nil {
				m.mu.Unlock()
				return err
			}
		}
		if m.failEmpty {
			m.mu.Unlock()
			return ErrEmptyFailed
		}
		if m.failWriteAfterEmpty {
			// EmptyClipboard succeeded, clearing local content, then SetClipboardData failed.
			m.text = ""
			m.hasText = false
			m.bumpSeqLocked()
			m.mu.Unlock()
			return ErrWriteAfterEmptyFailed
		}
		m.text = text
		m.hasText = true
		m.bumpSeqLocked()
		m.WriteCount++
		m.mu.Unlock()
		return nil
	}
	return ErrBusy
}
