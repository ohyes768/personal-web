//go:build windows

package desktop

import (
	"context"
	"errors"
	"sync"
	"time"

	"golang.org/x/sys/windows"

	"clipboard-sync-windows/internal/clipboard"
)

type clipOpKind int

const (
	clipOpRead clipOpKind = iota
	clipOpWrite
)

type clipReadResult struct {
	snap clipboard.Snapshot
	err  error
}

type clipOp struct {
	kind        clipOpKind
	ctx         context.Context
	deadline    time.Time
	expected    clipboard.Sequence
	buf         *clipboard.PreparedBuffer
	beforeWrite clipboard.BeforeWriteFunc
	readRes     chan clipReadResult
	writeRes    chan error
}

// UIClipboard implements clipboard.Clipboard by dispatching all OpenClipboard operations
// onto the locked UI message-loop thread and retrying busy contention with Win32 SetTimer
// instead of sleeping, so the UI loop stays completely non-blocking and operations are serialized.
type UIClipboard struct {
	mu           sync.Mutex
	hwnd         windows.HWND
	closed       bool
	queue        []*clipOp
	active       *clipOp
	retryBudget  time.Duration
	retryTickMs  uint32
}

// NewUIClipboard creates a serialized non-blocking Win32 clipboard scheduler.
func NewUIClipboard() *UIClipboard {
	return &UIClipboard{
		retryBudget: clipboard.DefaultRetryBudget,
		retryTickMs: uint32(clipboard.DefaultRetryInterval / time.Millisecond),
	}
}

// AttachHWND binds the hidden top-level message window handle (called on the UI thread).
func (c *UIClipboard) AttachHWND(hwnd windows.HWND) {
	c.mu.Lock()
	c.hwnd = hwnd
	c.mu.Unlock()
}

// SequenceNumber reads GetClipboardSequenceNumber directly (thread-safe in Win32).
func (c *UIClipboard) SequenceNumber() clipboard.Sequence {
	return clipboard.GetWin32SequenceNumber()
}

// ReadText captures CF_UNICODETEXT on the UI thread with non-blocking 500ms busy retry.
func (c *UIClipboard) ReadText(ctx context.Context, initial *clipboard.Sequence) (clipboard.Snapshot, error) {
	var exp clipboard.Sequence
	if initial != nil {
		exp = *initial
	} else {
		exp = clipboard.GetWin32SequenceNumber()
	}

	op := &clipOp{
		kind:     clipOpRead,
		ctx:      ctx,
		deadline: time.Now().Add(c.retryBudget),
		expected: exp,
		readRes:  make(chan clipReadResult, 1),
	}
	if err := c.enqueue(op); err != nil {
		return clipboard.Snapshot{}, err
	}

	select {
	case res := <-op.readRes:
		return res.snap, res.err
	case <-ctx.Done():
		return clipboard.Snapshot{}, ctx.Err()
	}
}

// WriteText prepares a NUL-terminated UTF-16 HGLOBAL before enqueueing and writes it on
// the UI thread with non-blocking 500ms busy retry.
func (c *UIClipboard) WriteText(ctx context.Context, text string, beforeWrite clipboard.BeforeWriteFunc) error {
	buf, err := clipboard.PrepareWriteBuffer(text)
	if err != nil {
		return err
	}
	op := &clipOp{
		kind:        clipOpWrite,
		ctx:         ctx,
		deadline:    time.Now().Add(c.retryBudget),
		buf:         buf,
		beforeWrite: beforeWrite,
		writeRes:    make(chan error, 1),
	}
	if err := c.enqueue(op); err != nil {
		buf.Release()
		return err
	}

	select {
	case err := <-op.writeRes:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *UIClipboard) enqueue(op *clipOp) error {
	c.mu.Lock()
	if c.closed || c.hwnd == 0 {
		c.mu.Unlock()
		return errors.New("desktop clipboard scheduler unavailable")
	}
	hwnd := c.hwnd
	c.queue = append(c.queue, op)
	c.mu.Unlock()

	procPostMessageW.Call(uintptr(hwnd), wmAppClipQueue, 0, 0)
	return nil
}

// ProcessQueue runs on the UI thread upon receiving wmAppClipQueue.
func (c *UIClipboard) ProcessQueue() {
	c.mu.Lock()
	if c.active != nil {
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()
	c.startNextOnUIThread()
}

// OnTimer runs on the UI thread upon receiving WM_TIMER for timerIDClipboard.
func (c *UIClipboard) OnTimer() {
	c.mu.Lock()
	op := c.active
	hwnd := c.hwnd
	c.mu.Unlock()
	if op == nil {
		if hwnd != 0 {
			procKillTimer.Call(uintptr(hwnd), timerIDClipboard)
		}
		return
	}
	c.stepActiveOnUIThread(op, hwnd)
}

// Close cancels all queued and active clipboard operations and frees any unreleased HGLOBALs.
// Must be called on the UI thread during window teardown.
func (c *UIClipboard) Close() {
	c.mu.Lock()
	c.closed = true
	hwnd := c.hwnd
	active := c.active
	c.active = nil
	queued := c.queue
	c.queue = nil
	c.mu.Unlock()

	if hwnd != 0 {
		procKillTimer.Call(uintptr(hwnd), timerIDClipboard)
	}
	if active != nil {
		finishClipOp(active, clipboard.Snapshot{}, context.Canceled)
	}
	for _, op := range queued {
		finishClipOp(op, clipboard.Snapshot{}, context.Canceled)
	}
}

func (c *UIClipboard) startNextOnUIThread() {
	for {
		c.mu.Lock()
		if c.closed || c.active != nil || len(c.queue) == 0 {
			c.mu.Unlock()
			return
		}
		op := c.queue[0]
		c.queue[0] = nil
		c.queue = c.queue[1:]
		c.active = op
		hwnd := c.hwnd
		c.mu.Unlock()

		done := c.stepActiveOnUIThread(op, hwnd)
		if !done {
			// Timer armed for retry; return immediately to GetMessageW.
			return
		}
	}
}

// stepActiveOnUIThread executes one non-blocking attempt of op. Returns true if op finished.
func (c *UIClipboard) stepActiveOnUIThread(op *clipOp, hwnd windows.HWND) bool {
	if op.ctx.Err() != nil {
		c.completeActive(op, hwnd, clipboard.Snapshot{}, op.ctx.Err())
		return true
	}

	switch op.kind {
	case clipOpRead:
		snap, outcome, err := clipboard.TryReadOnce(hwnd, op.expected)
		switch outcome {
		case clipboard.TryOK:
			c.completeActive(op, hwnd, snap, nil)
			return true
		case clipboard.TryAbort:
			c.completeActive(op, hwnd, clipboard.Snapshot{}, err)
			return true
		case clipboard.TryBusy:
			if time.Now().After(op.deadline) {
				c.completeActive(op, hwnd, clipboard.Snapshot{}, clipboard.ErrBusy)
				return true
			}
			procSetTimer.Call(uintptr(hwnd), timerIDClipboard, uintptr(c.retryTickMs), 0)
			return false
		}

	case clipOpWrite:
		outcome, err := clipboard.TryWriteOnce(hwnd, op.buf, op.beforeWrite)
		switch outcome {
		case clipboard.TryOK:
			c.completeActive(op, hwnd, clipboard.Snapshot{}, nil)
			return true
		case clipboard.TryAbort:
			c.completeActive(op, hwnd, clipboard.Snapshot{}, err)
			return true
		case clipboard.TryBusy:
			if time.Now().After(op.deadline) {
				c.completeActive(op, hwnd, clipboard.Snapshot{}, clipboard.ErrBusy)
				return true
			}
			procSetTimer.Call(uintptr(hwnd), timerIDClipboard, uintptr(c.retryTickMs), 0)
			return false
		}
	}
	c.completeActive(op, hwnd, clipboard.Snapshot{}, errors.New("unknown clipboard op"))
	return true
}

func (c *UIClipboard) completeActive(op *clipOp, hwnd windows.HWND, snap clipboard.Snapshot, err error) {
	if hwnd != 0 {
		procKillTimer.Call(uintptr(hwnd), timerIDClipboard)
	}
	c.mu.Lock()
	if c.active == op {
		c.active = nil
	}
	c.mu.Unlock()
	finishClipOp(op, snap, err)
}

func finishClipOp(op *clipOp, snap clipboard.Snapshot, err error) {
	if op.buf != nil {
		op.buf.Release()
	}
	if op.kind == clipOpRead {
		select {
		case op.readRes <- clipReadResult{snap: snap, err: err}:
		default:
		}
	} else {
		select {
		case op.writeRes <- err:
		default:
		}
	}
}
