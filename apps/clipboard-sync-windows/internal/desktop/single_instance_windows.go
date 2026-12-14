//go:build windows

package desktop

import (
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// InstanceLock holds a named per-user Windows mutex enforcing single-instance execution.
type InstanceLock struct {
	handle windows.Handle
}

// AcquireSingleInstance acquires a named Windows mutex.
// Returns (lock, true, nil) if this process is the sole owner, or (nil, false, nil) if another
// instance is already running.
func AcquireSingleInstance(name string) (*InstanceLock, bool, error) {
	if name == "" {
		name = SingleInstanceMutexName
	}
	ptr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, false, err
	}
	h, err := windows.CreateMutex(nil, false, ptr)
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		if h != 0 {
			_ = windows.CloseHandle(h)
		}
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("CreateMutex(%q): %w", name, err)
	}
	return &InstanceLock{handle: h}, true, nil
}

// Release releases and closes the single-instance mutex handle.
func (l *InstanceLock) Release() {
	if l == nil || l.handle == 0 {
		return
	}
	_ = windows.CloseHandle(l.handle)
	l.handle = 0
}

// ActivateExistingInstance locates an already-running instance's hidden window and posts
// wmAppActivateSettings so it pops open and foregrounds its Settings dialog.
func ActivateExistingInstance(className string) bool {
	if className == "" {
		className = HiddenWindowClassName
	}
	hwnd, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(mustUTF16Ptr(className))), 0)
	if hwnd == 0 {
		return false
	}
	var pid uint32
	_, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid != 0 {
		_, _, _ = procAllowSetForegroundWindow.Call(uintptr(pid))
	}
	r1, _, _ := procPostMessageW.Call(hwnd, wmAppActivateSettings, 0, 0)
	return r1 != 0
}
