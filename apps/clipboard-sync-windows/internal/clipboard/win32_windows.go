//go:build windows

package clipboard

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"

	"clipboard-sync-windows/internal/api"
)

const (
	cfUnicodeText uint32 = 13
	gmemMoveable  uint32 = 0x0002
	// Maximum UTF-16 byte size we inspect before rejecting as oversized.
	// Worst case: 262144 ASCII bytes -> 262144 UTF-16 code units = 524288 bytes + 2 NUL bytes.
	// Allow headroom for surrogate pairs / allocator rounding before UTF-8 byte check.
	maxInspectUTF16Bytes uintptr = (api.MaxTextBytes + 16) * 4
)

var (
	modUser32                       = windows.NewLazySystemDLL("user32.dll")
	modKernel32                     = windows.NewLazySystemDLL("kernel32.dll")
	procOpenClipboard               = modUser32.NewProc("OpenClipboard")
	procCloseClipboard              = modUser32.NewProc("CloseClipboard")
	procEmptyClipboard              = modUser32.NewProc("EmptyClipboard")
	procGetClipboardData            = modUser32.NewProc("GetClipboardData")
	procSetClipboardData            = modUser32.NewProc("SetClipboardData")
	procIsClipboardFormatAvailable  = modUser32.NewProc("IsClipboardFormatAvailable")
	procGetClipboardSequenceNumber  = modUser32.NewProc("GetClipboardSequenceNumber")
	procGlobalAlloc                 = modKernel32.NewProc("GlobalAlloc")
	procGlobalFree                  = modKernel32.NewProc("GlobalFree")
	procGlobalLock                  = modKernel32.NewProc("GlobalLock")
	procGlobalUnlock                = modKernel32.NewProc("GlobalUnlock")
	procGlobalSize                  = modKernel32.NewProc("GlobalSize")
	procRtlMoveMemory               = modKernel32.NewProc("RtlMoveMemory")
)

// TryOutcome reports whether a single non-blocking Win32 clipboard attempt succeeded,
// encountered busy contention (retryable via timer), or terminated with a final error.
type TryOutcome int

const (
	TryOK TryOutcome = iota
	TryBusy
	TryAbort
)

// PreparedBuffer holds a Win32 HGLOBAL containing a NUL-terminated UTF-16 string
// prepared BEFORE OpenClipboard is called.
type PreparedBuffer struct {
	hMem     uintptr
	consumed bool
}

// PrepareWriteBuffer validates text, encodes UTF-16 + NUL, and allocates/populates HGLOBAL.
// Callers MUST call Release() on every path; once transferred to SetClipboardData, Release is a no-op.
func PrepareWriteBuffer(text string) (*PreparedBuffer, error) {
	u16, err := EncodeUTF16NullTerminated(text)
	if err != nil {
		return nil, err
	}
	byteLen := uintptr(len(u16) * 2)
	hMem, _, allocErr := procGlobalAlloc.Call(uintptr(gmemMoveable), byteLen)
	if hMem == 0 {
		return nil, fmt.Errorf("GlobalAlloc failed: %w", allocErr)
	}
	ptr, _, lockErr := procGlobalLock.Call(hMem)
	if ptr == 0 {
		_, _, _ = procGlobalFree.Call(hMem)
		return nil, fmt.Errorf("GlobalLock failed: %w", lockErr)
	}
	_, _, _ = procRtlMoveMemory.Call(ptr, uintptr(unsafe.Pointer(&u16[0])), byteLen)
	_, _, _ = procGlobalUnlock.Call(hMem)

	return &PreparedBuffer{hMem: hMem}, nil
}

// Release frees the HGLOBAL if ownership was NOT transferred to Windows via SetClipboardData.
func (b *PreparedBuffer) Release() {
	if b == nil || b.consumed || b.hMem == 0 {
		return
	}
	_, _, _ = procGlobalFree.Call(b.hMem)
	b.hMem = 0
}

// GetWin32SequenceNumber reads GetClipboardSequenceNumber().
// Per Win32 documentation, 0 indicates unavailable/failure.
func GetWin32SequenceNumber() Sequence {
	r1, _, _ := procGetClipboardSequenceNumber.Call()
	seq := uint32(r1)
	if seq == 0 {
		return Sequence{Value: 0, Available: false}
	}
	return Sequence{Value: seq, Available: true}
}

// TryReadOnce performs a single non-blocking OpenClipboard -> read CF_UNICODETEXT -> CloseClipboard
// attempt on hwnd. Caller handles busy retries via Win32 SetTimer without sleeping.
func TryReadOnce(hwnd windows.HWND, expected Sequence) (Snapshot, TryOutcome, error) {
	if hwnd == 0 {
		return Snapshot{}, TryAbort, fmt.Errorf("invalid clipboard owner HWND")
	}
	r1, _, _ := procOpenClipboard.Call(uintptr(hwnd))
	if r1 == 0 {
		return Snapshot{}, TryBusy, nil
	}
	defer procCloseClipboard.Call()

	cur := GetWin32SequenceNumber()
	if expected.Available && (!cur.Available || cur.Value != expected.Value) {
		return Snapshot{}, TryAbort, ErrSequenceChanged
	}

	avail, _, _ := procIsClipboardFormatAvailable.Call(uintptr(cfUnicodeText))
	if avail == 0 {
		return Snapshot{}, TryAbort, ErrNoTextFormat
	}

	hData, _, _ := procGetClipboardData.Call(uintptr(cfUnicodeText))
	if hData == 0 {
		return Snapshot{}, TryAbort, ErrNoTextFormat
	}

	byteSize, _, _ := procGlobalSize.Call(hData)
	if byteSize == 0 {
		return Snapshot{}, TryAbort, ErrEmptyText
	}
	if byteSize > maxInspectUTF16Bytes {
		return Snapshot{}, TryAbort, ErrTextTooLarge
	}

	ptr, _, lockErr := procGlobalLock.Call(hData)
	if ptr == 0 {
		return Snapshot{}, TryAbort, fmt.Errorf("GlobalLock clipboard data failed: %w", lockErr)
	}
	defer procGlobalUnlock.Call(hData)

	u16Len := int(byteSize / 2)
	if u16Len == 0 {
		return Snapshot{}, TryAbort, ErrEmptyText
	}
	src := make([]uint16, u16Len)
	_, _, _ = procRtlMoveMemory.Call(uintptr(unsafe.Pointer(&src[0])), ptr, uintptr(u16Len*2))
	text := DecodeUTF16NullTerminated(src)
	if err := api.ValidateText(text); err != nil {
		return Snapshot{}, TryAbort, mapTextError(err)
	}
	return Snapshot{Text: text, Sequence: cur}, TryOK, nil
}

// TryWriteOnce performs a single non-blocking OpenClipboard -> beforeWrite -> EmptyClipboard ->
// SetClipboardData -> CloseClipboard attempt on hwnd using a pre-allocated PreparedBuffer.
// On TryOK, ownership of buf.hMem is transferred to Windows; on TryAbort, caller frees buf.
func TryWriteOnce(hwnd windows.HWND, buf *PreparedBuffer, beforeWrite BeforeWriteFunc) (TryOutcome, error) {
	if hwnd == 0 {
		return TryAbort, fmt.Errorf("invalid clipboard owner HWND")
	}
	if buf == nil || buf.hMem == 0 || buf.consumed {
		return TryAbort, fmt.Errorf("invalid prepared clipboard buffer")
	}

	r1, _, _ := procOpenClipboard.Call(uintptr(hwnd))
	if r1 == 0 {
		return TryBusy, nil
	}
	defer procCloseClipboard.Call()

	cur := GetWin32SequenceNumber()
	if beforeWrite != nil {
		if err := beforeWrite(cur); err != nil {
			return TryAbort, err
		}
	}

	emptyOK, _, emptyErr := procEmptyClipboard.Call()
	if emptyOK == 0 {
		return TryAbort, fmt.Errorf("%w: %v", ErrEmptyFailed, emptyErr)
	}

	setOK, _, setErr := procSetClipboardData.Call(uintptr(cfUnicodeText), buf.hMem)
	if setOK == 0 {
		// Original clipboard contents were already emptied; buf still belongs to our process.
		return TryAbort, fmt.Errorf("%w: %v", ErrWriteAfterEmptyFailed, setErr)
	}
	// Ownership transferred to the Windows clipboard subsystem.
	buf.consumed = true
	return TryOK, nil
}
