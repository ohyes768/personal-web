//go:build windows

package desktop

import (
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"clipboard-sync-windows/internal/config"
)

func TestAutostartShortcutLifecycle(t *testing.T) {
	startupDir := t.TempDir()
	mgr, err := NewAutostartManager(startupDir)
	if err != nil {
		t.Fatalf("NewAutostartManager: %v", err)
	}

	// Create two dummy target paths to test initial creation and move detection.
	exeDir1 := filepath.Join(t.TempDir(), "v1")
	exeDir2 := filepath.Join(t.TempDir(), "v2")
	if err := os.MkdirAll(exeDir1, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(exeDir2, 0o755); err != nil {
		t.Fatal(err)
	}
	exe1 := filepath.Join(exeDir1, "clipboard-sync.exe")
	exe2 := filepath.Join(exeDir2, "clipboard-sync.exe")
	if err := os.WriteFile(exe1, []byte("stub"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe2, []byte("stub"), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, exists, err := mgr.CurrentTarget(); err != nil || exists {
		t.Fatalf("expected no shortcut initially: exists=%v err=%v", exists, err)
	}

	// Enable autostart for exe1.
	if err := mgr.Sync(true, exe1); err != nil {
		t.Fatalf("Sync(true, exe1): %v", err)
	}
	got, exists, err := mgr.CurrentTarget()
	if err != nil || !exists || !sameWindowsPath(got, exe1) {
		t.Fatalf("CurrentTarget = (%q, %v, %v), want %q", got, exists, err, exe1)
	}

	// Simulate moving exe to exe2 -> Sync must update shortcut target.
	if err := mgr.Sync(true, exe2); err != nil {
		t.Fatalf("Sync(true, exe2): %v", err)
	}
	got2, exists, err := mgr.CurrentTarget()
	if err != nil || !exists || !sameWindowsPath(got2, exe2) {
		t.Fatalf("CurrentTarget after move = (%q, %v, %v), want %q", got2, exists, err, exe2)
	}

	// Disable removes shortcut cleanly (and repeating Disable is idempotent).
	if err := mgr.Sync(false, exe2); err != nil {
		t.Fatalf("Sync(false): %v", err)
	}
	if _, exists, err := mgr.CurrentTarget(); err != nil || exists {
		t.Fatalf("shortcut should be removed: exists=%v err=%v", exists, err)
	}
	if err := mgr.Disable(); err != nil {
		t.Fatalf("idempotent Disable failed: %v", err)
	}
}

func TestSingleInstanceMutex(t *testing.T) {
	var b [8]byte
	_, _ = rand.Read(b[:])
	name := "Local\\ClipboardSyncTest_" + hex.EncodeToString(b[:])

	lock1, acquired, err := AcquireSingleInstance(name)
	if err != nil || !acquired || lock1 == nil {
		t.Fatalf("first AcquireSingleInstance = (%v, %v, %v)", lock1, acquired, err)
	}

	// Second acquisition while first is held must report already running.
	lock2, acquired2, err := AcquireSingleInstance(name)
	if err != nil || acquired2 || lock2 != nil {
		t.Fatalf("second AcquireSingleInstance = (%v, %v, %v), want not acquired", lock2, acquired2, err)
	}

	lock1.Release()

	// After Release, mutex can be acquired again.
	lock3, acquired3, err := AcquireSingleInstance(name)
	if err != nil || !acquired3 || lock3 == nil {
		t.Fatalf("re-acquire after release = (%v, %v, %v)", lock3, acquired3, err)
	}
	lock3.Release()
}

func TestHotkeyManagerRegisterSwapConflictAndRelease(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	hwnd1 := createTempTestWindow(t)
	defer procDestroyWindow.Call(uintptr(hwnd1))
	hwnd2 := createTempTestWindow(t)
	defer procDestroyWindow.Call(uintptr(hwnd2))

	spec1, err := config.ParseHotkey("Ctrl+Alt+Shift+F11")
	if err != nil {
		t.Fatal(err)
	}
	spec2, err := config.ParseHotkey("Ctrl+Alt+Shift+F12")
	if err != nil {
		t.Fatal(err)
	}

	hm := newHotkeyManager(hwnd1)
	defer hm.Unregister()

	if err := hm.Apply(spec1); err != nil {
		t.Skipf("could not register test hotkey %s on this session: %v", spec1.Canonical, err)
	}
	if st := hm.Status(spec1.Canonical); !st.Registered || st.Hotkey != spec1.Canonical {
		t.Fatalf("unexpected status after register: %+v", st)
	}

	// Occupy spec2 on hwnd2 to simulate hotkey conflict with another app.
	r1, _, _ := procRegisterHotKey.Call(uintptr(hwnd2), 99, uintptr(spec2.Modifiers|config.ModNoRepeat), uintptr(spec2.VK))
	if r1 == 0 {
		t.Skipf("could not occupy conflict hotkey %s", spec2.Canonical)
	}
	defer procUnregisterHotKey.Call(uintptr(hwnd2), 99)

	// Attempting to change hm to conflicting spec2 MUST fail while keeping spec1 registered!
	if err := hm.Apply(spec2); err == nil {
		t.Fatalf("expected conflict error when switching to occupied hotkey %s", spec2.Canonical)
	}
	if st := hm.Status(spec1.Canonical); !st.Registered || st.Hotkey != spec1.Canonical {
		t.Fatalf("old hotkey must remain intact after conflict failure: %+v", st)
	}

	// Free spec2 from hwnd2; now atomic swap to spec2 must succeed and free spec1!
	procUnregisterHotKey.Call(uintptr(hwnd2), 99)
	if err := hm.Apply(spec2); err != nil {
		t.Fatalf("swap to freed hotkey %s failed: %v", spec2.Canonical, err)
	}
	if st := hm.Status(spec2.Canonical); !st.Registered || st.Hotkey != spec2.Canonical {
		t.Fatalf("unexpected status after swap: %+v", st)
	}

	// Confirm spec1 was released so hwnd2 can register it immediately.
	rSpec1, _, _ := procRegisterHotKey.Call(uintptr(hwnd2), 100, uintptr(spec1.Modifiers|config.ModNoRepeat), uintptr(spec1.VK))
	if rSpec1 == 0 {
		t.Fatalf("old hotkey %s was not released after swap", spec1.Canonical)
	}
	procUnregisterHotKey.Call(uintptr(hwnd2), 100)

	// Confirm Unregister releases spec2 so another app can register it immediately.
	hm.Unregister()
	rSpec2, _, _ := procRegisterHotKey.Call(uintptr(hwnd2), 101, uintptr(spec2.Modifiers|config.ModNoRepeat), uintptr(spec2.VK))
	if rSpec2 == 0 {
		t.Fatalf("hotkey %s was not released on Unregister", spec2.Canonical)
	}
	procUnregisterHotKey.Call(uintptr(hwnd2), 101)
}

func TestIconSetAndNetworkWatcher(t *testing.T) {
	icons := createIconSet()
	defer icons.destroy()
	for _, st := range []TrayIconState{IconNormal, IconPaused, IconPending, IconError} {
		if icons.get(st) == 0 {
			t.Fatalf("icon handle for state %d is zero", st)
		}
	}

	nw, err := StartNetworkWatcher(func() {})
	if err != nil {
		t.Fatalf("StartNetworkWatcher: %v", err)
	}
	time.Sleep(30 * time.Millisecond)
	nw.Stop()
}

func TestHostMessageLoopLifecycle(t *testing.T) {
	readyCh := make(chan struct{})
	postedCh := make(chan struct{})
	shutdownCh := make(chan struct{})

	var h *Host
	h = NewHost(Callbacks{
		OnReady: func(host *Host) {
			close(readyCh)
			host.Post(func() {
				close(postedCh)
				host.Quit()
			})
		},
		OnShutdown: func() {
			close(shutdownCh)
		},
	})

	errCh := make(chan error, 1)
	go func() {
		errCh <- h.Run()
	}()

	select {
	case <-readyCh:
	case <-time.After(3 * time.Second):
		t.Fatal("Host OnReady timed out")
	}
	select {
	case <-postedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("Host Post callback timed out")
	}
	select {
	case <-shutdownCh:
	case <-time.After(3 * time.Second):
		t.Fatal("Host OnShutdown timed out")
	}
	if err := <-errCh; err != nil {
		t.Fatalf("Host.Run returned error: %v", err)
	}
}

func createTempTestWindow(t *testing.T) windows.HWND {
	t.Helper()
	h, _, err := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(mustUTF16Ptr("STATIC"))),
		uintptr(unsafe.Pointer(mustUTF16Ptr("ClipboardSyncHotkeyTest"))),
		0,
		0, 0, 0, 0,
		0, 0, 0, 0,
	)
	if h == 0 {
		t.Fatalf("CreateWindowExW failed: %v", err)
	}
	return windows.HWND(h)
}
