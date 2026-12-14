//go:build windows

package clipboard

import (
	"os"
	"runtime"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"

	"clipboard-sync-windows/internal/api"
)

func TestWin32PrepareBufferAndSequenceNonDestructive(t *testing.T) {
	buf, err := PrepareWriteBuffer("非破坏性缓冲分配测试 🚀\r\n第二行")
	if err != nil {
		t.Fatalf("PrepareWriteBuffer: %v", err)
	}
	if buf.hMem == 0 {
		t.Fatalf("expected non-zero HGLOBAL")
	}
	buf.Release()
	if buf.hMem != 0 {
		t.Fatalf("Release did not clear hMem")
	}
	// Double release must be safe.
	buf.Release()

	// GetWin32SequenceNumber does not modify clipboard.
	_ = GetWin32SequenceNumber()
}

// TestWin32RealClipboardRoundTrip exercises real OpenClipboard / EmptyClipboard / SetClipboardData /
// GetClipboardData / GetClipboardSequenceNumber. It only runs when CLIPBOARD_SYNC_REAL_CLIPBOARD_TEST=1
// is set in a dedicated test session, per the project plan.
func TestWin32RealClipboardRoundTrip(t *testing.T) {
	if os.Getenv("CLIPBOARD_SYNC_REAL_CLIPBOARD_TEST") != "1" {
		t.Skip("set CLIPBOARD_SYNC_REAL_CLIPBOARD_TEST=1 to run real Windows clipboard test")
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	hwnd, cleanup := createTestClipboardWindow(t)
	defer cleanup()

	samples := []string{
		"中文与Emoji测试 🚀🔥 \"quotes\" \\slash\\\r\n第二行\n第三行  ",
		strings.Repeat("a", api.MaxTextBytes),
	}
	for _, want := range samples {
		buf, err := PrepareWriteBuffer(want)
		if err != nil {
			t.Fatalf("PrepareWriteBuffer(len=%d): %v", len(want), err)
		}
		seqBefore := GetWin32SequenceNumber()
		outcome, err := TryWriteOnce(hwnd, buf, func(cur Sequence) error {
			if seqBefore.Available && cur.Value != seqBefore.Value {
				t.Fatalf("unexpected sequence change before write")
			}
			return nil
		})
		buf.Release()
		if err != nil || outcome != TryOK {
			t.Fatalf("TryWriteOnce: outcome=%v err=%v", outcome, err)
		}

		seqAfter := GetWin32SequenceNumber()
		if seqBefore.Available && seqAfter.Available && seqAfter.Value == seqBefore.Value {
			t.Fatalf("expected sequence number to change after write")
		}

		snap, outcome, err := TryReadOnce(hwnd, seqAfter)
		if err != nil || outcome != TryOK {
			t.Fatalf("TryReadOnce: outcome=%v err=%v", outcome, err)
		}
		if snap.Text != want {
			t.Fatalf("roundtrip mismatch: got len=%d want len=%d", len(snap.Text), len(want))
		}

		// Verify sequence mismatch detection during read.
		if seqAfter.Available {
			wrong := Sequence{Value: seqAfter.Value + 1, Available: true}
			_, outcome, err := TryReadOnce(hwnd, wrong)
			if outcome != TryAbort || err != ErrSequenceChanged {
				t.Fatalf("expected ErrSequenceChanged on stale seq, got outcome=%v err=%v", outcome, err)
			}
		}
	}
}

func createTestClipboardWindow(t *testing.T) (windows.HWND, func()) {
	t.Helper()
	className, _ := windows.UTF16PtrFromString("STATIC")
	title, _ := windows.UTF16PtrFromString("ClipboardSyncTestWnd")
	procCreateWindowExW := modUser32.NewProc("CreateWindowExW")
	procDestroyWindow := modUser32.NewProc("DestroyWindow")

	h, _, err := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(title)),
		0,
		0, 0, 0, 0,
		0, 0, 0, 0,
	)
	if h == 0 {
		t.Fatalf("CreateWindowExW failed: %v", err)
	}
	hwnd := windows.HWND(h)
	return hwnd, func() {
		_, _, _ = procDestroyWindow.Call(uintptr(hwnd))
	}
}
