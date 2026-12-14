//go:build windows

package desktop

import (
	"fmt"

	"golang.org/x/sys/windows"

	"clipboard-sync-windows/internal/config"
)

// HotkeyStatus describes the live global hotkey registration state.
type HotkeyStatus struct {
	Registered bool
	Hotkey     string
	Error      string
}

// HotkeyManager manages RegisterHotKey / UnregisterHotKey on the UI thread.
// When changing hotkeys, it validates/registers the new chord BEFORE releasing the old chord
// using alternating Win32 hotkey IDs. Always enables MOD_NOREPEAT.
type HotkeyManager struct {
	hwnd       windows.HWND
	activeID   int
	registered bool
	spec       config.HotkeySpec
	lastErr    string
}

func newHotkeyManager(hwnd windows.HWND) *HotkeyManager {
	return &HotkeyManager{
		hwnd:     hwnd,
		activeID: hotkeyIDA,
	}
}

// Apply registers spec (with MOD_NOREPEAT). If a different hotkey is already registered,
// it registers the new chord on the alternate ID first, and only unregisters the old chord
// once the new registration succeeds.
func (m *HotkeyManager) Apply(spec config.HotkeySpec) error {
	if m.hwnd == 0 {
		m.lastErr = "窗口未初始化"
		return fmt.Errorf("hotkey window not ready")
	}

	if m.registered && m.spec.Modifiers == spec.Modifiers && m.spec.VK == spec.VK {
		m.lastErr = ""
		return nil
	}

	nextID := hotkeyIDA
	if m.registered && m.activeID == hotkeyIDA {
		nextID = hotkeyIDB
	}

	mods := spec.Modifiers | config.ModNoRepeat
	r1, _, callErr := procRegisterHotKey.Call(
		uintptr(m.hwnd),
		uintptr(nextID),
		uintptr(mods),
		uintptr(spec.VK),
	)
	if r1 == 0 {
		m.lastErr = fmt.Sprintf("快捷键 %s 已被其他程序占用", spec.Canonical)
		return fmt.Errorf("RegisterHotKey(%s) failed: %w", spec.Canonical, callErr)
	}

	// New hotkey succeeded; now release the previous hotkey if one was registered.
	if m.registered && m.activeID != nextID {
		_, _, _ = procUnregisterHotKey.Call(uintptr(m.hwnd), uintptr(m.activeID))
	}
	m.activeID = nextID
	m.registered = true
	m.spec = spec
	m.lastErr = ""
	return nil
}

// Unregister releases any currently registered hotkey so other applications can claim it.
func (m *HotkeyManager) Unregister() {
	if m.hwnd == 0 || !m.registered {
		return
	}
	_, _, _ = procUnregisterHotKey.Call(uintptr(m.hwnd), uintptr(m.activeID))
	m.registered = false
}

// Status returns the current HotkeyStatus snapshot.
func (m *HotkeyManager) Status(desired string) HotkeyStatus {
	if m.registered {
		return HotkeyStatus{
			Registered: true,
			Hotkey:     m.spec.Canonical,
		}
	}
	hk := desired
	if hk == "" {
		hk = m.spec.Canonical
	}
	return HotkeyStatus{
		Registered: false,
		Hotkey:     hk,
		Error:      m.lastErr,
	}
}
