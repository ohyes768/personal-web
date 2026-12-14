//go:build windows

package desktop

import (
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	HiddenWindowClassName   = "ClipboardSyncHiddenWnd"
	SettingsWindowClassName = "ClipboardSyncSettingsWnd"
	SingleInstanceMutexName = "Local\\ClipboardSync_SingleInstance"

	// Window messages
	wmDestroy          = 0x0002
	wmSize             = 0x0005
	wmSetFocus         = 0x0007
	wmClose            = 0x0010
	wmQuit             = 0x0012
	wmQueryEndSession  = 0x0011
	wmEndSession       = 0x0016
	wmSetFont          = 0x0030
	wmGetDlgCode       = 0x0087
	wmKeyDown          = 0x0100
	wmSysKeyDown       = 0x0104
	wmCommand          = 0x0111
	wmTimer            = 0x0113
	wmCtlColorStatic   = 0x0138
	wmPowerBroadcast   = 0x0218
	wmWTSSessionChange = 0x02B1
	wmHotKey           = 0x0312
	wmLButtonUp        = 0x0202
	wmLButtonDblClk    = 0x0203
	wmRButtonUp        = 0x0205
	wmContextMenu      = 0x007B
	wmNull             = 0x0000

	// Custom app messages posted to hidden window
	wmAppTrayCallback     = 0x8001
	wmAppPostFunc         = 0x8002
	wmAppActivateSettings = 0x8003
	wmAppClipQueue        = 0x8004

	// Hotkey IDs (alternating IDs enable register-new-before-release-old swap)
	hotkeyIDA = 1
	hotkeyIDB = 2

	// Timers
	timerIDClipboard = 1001

	// Shell_NotifyIcon constants
	nimAdd        = 0x00000000
	nimModify     = 0x00000001
	nimDelete     = 0x00000002
	nimSetVersion = 0x00000004

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004
	nifInfo    = 0x00000010
	nifShowTip = 0x00000080

	niifNone    = 0x00000000
	niifInfo    = 0x00000001
	niifWarning = 0x00000002
	niifError   = 0x00000003
	niifNoSound = 0x00000010

	notifyIconVersion4 = 4

	ninSelect           = 0x0400
	ninKeySelect        = 0x0401
	ninBalloonUserClick = 0x0405

	// WTS session change notifications
	notifyForThisSession = 0
	wtsConsoleConnect    = 0x1
	wtsConsoleDisconnect = 0x2
	wtsRemoteConnect     = 0x3
	wtsRemoteDisconnect  = 0x4
	wtsSessionLock       = 0x7
	wtsSessionUnlock     = 0x8

	// Power broadcast events
	pbtApmSuspend         = 0x0004
	pbtApmResumeSuspend   = 0x0007
	pbtApmResumeAutomatic = 0x0012

	// Window styles
	wsOverlapped   = 0x00000000
	wsPopup        = 0x80000000
	wsChild        = 0x40000000
	wsVisible      = 0x10000000
	wsDisabled     = 0x08000000
	wsCaption      = 0x00C00000
	wsBorder       = 0x00800000
	wsSysMenu      = 0x00080000
	wsMinimizeBox  = 0x00020000
	wsTabStop      = 0x00010000
	wsGroup        = 0x00020000
	wsExClientEdge = 0x00000200
	wsExAppWindow  = 0x00040000

	// Edit styles & messages
	esAutoHScroll  = 0x0080
	esPassword     = 0x0020
	esNumber       = 0x2000
	esReadOnly     = 0x0800
	emSetCueBanner = 0x1501

	// Button styles & messages
	bsPushButton    = 0x00000000
	bsDefPushButton = 0x00000001
	bsAutoCheckBox  = 0x00000003
	bmGetCheck      = 0x00F0
	bmSetCheck      = 0x00F1
	bstUnchecked    = 0
	bstChecked      = 1
	bnClicked       = 0
	enChange        = 0x0300

	// Static styles
	ssLeft      = 0x00000000
	ssEndEllips = 0x00004000

	// Menu flags
	mfString        = 0x00000000
	mfSeparator     = 0x00000800
	mfGrayed        = 0x00000001
	mfDisabled      = 0x00000002
	mfChecked       = 0x00000008
	tpmRightButton  = 0x0002
	tpmBottomAlign  = 0x0020
	tpmReturnCmd    = 0x0100
	tpmNonotify     = 0x0080

	// ShowWindow / SetWindowPos / MessageBox
	swHide        = 0
	swShow        = 5
	swRestore     = 9
	swpNoMove     = 0x0002
	swpNoSize     = 0x0001
	swpShowWindow = 0x0040

	mbOK          = 0x00000000
	mbOKCancel    = 0x00000001
	mbYesNoCancel = 0x00000003
	mbYesNo       = 0x00000004
	mbIconWarning = 0x00000030
	mbIconInfo    = 0x00000040
	mbIconQuest   = 0x00000020
	idOK          = 1
	idCancel      = 2
	idYes         = 6
	idNo          = 7

	// System metrics / colors / cursor
	smCxScreen   = 0
	smCyScreen   = 1
	colorBtnFace = 15
	idcArrow     = 32512
	gwlpWndProc  = ^uintptr(3) // -4

	// DPI awareness
	dpiAwarenessContextPerMonitorAwareV2 = ^uintptr(3) // (DPI_AWARENESS_CONTEXT)-4

	// Virtual keys for modifier state checks
	vkShift    = 0x10
	vkControl  = 0x11
	vkMenu     = 0x12 // Alt
	vkLWin     = 0x5B
	vkRWin     = 0x5C
	vkEscape   = 0x1B
	vkReturn   = 0x0D
)

var (
	modUser32   = windows.NewLazySystemDLL("user32.dll")
	modKernel32 = windows.NewLazySystemDLL("kernel32.dll")
	modShell32  = windows.NewLazySystemDLL("shell32.dll")
	modGdi32    = windows.NewLazySystemDLL("gdi32.dll")
	modWtsapi32 = windows.NewLazySystemDLL("wtsapi32.dll")
	modOle32    = windows.NewLazySystemDLL("ole32.dll")
	modIphlpapi = windows.NewLazySystemDLL("iphlpapi.dll")

	procRegisterClassExW              = modUser32.NewProc("RegisterClassExW")
	procUnregisterClassW              = modUser32.NewProc("UnregisterClassW")
	procCreateWindowExW               = modUser32.NewProc("CreateWindowExW")
	procDestroyWindow                 = modUser32.NewProc("DestroyWindow")
	procDefWindowProcW                = modUser32.NewProc("DefWindowProcW")
	procGetMessageW                   = modUser32.NewProc("GetMessageW")
	procTranslateMessage              = modUser32.NewProc("TranslateMessage")
	procDispatchMessageW              = modUser32.NewProc("DispatchMessageW")
	procIsDialogMessageW              = modUser32.NewProc("IsDialogMessageW")
	procPostQuitMessage               = modUser32.NewProc("PostQuitMessage")
	procPostMessageW                  = modUser32.NewProc("PostMessageW")
	procSendMessageW                  = modUser32.NewProc("SendMessageW")
	procRegisterWindowMessageW        = modUser32.NewProc("RegisterWindowMessageW")
	procFindWindowW                   = modUser32.NewProc("FindWindowW")
	procGetWindowThreadProcessId      = modUser32.NewProc("GetWindowThreadProcessId")
	procAllowSetForegroundWindow      = modUser32.NewProc("AllowSetForegroundWindow")
	procSetForegroundWindow           = modUser32.NewProc("SetForegroundWindow")
	procShowWindow                    = modUser32.NewProc("ShowWindow")
	procEnableWindow                  = modUser32.NewProc("EnableWindow")
	procSetFocus                      = modUser32.NewProc("SetFocus")
	procGetWindowTextLengthW          = modUser32.NewProc("GetWindowTextLengthW")
	procGetWindowTextW                = modUser32.NewProc("GetWindowTextW")
	procSetWindowTextW                = modUser32.NewProc("SetWindowTextW")
	procGetSystemMetrics              = modUser32.NewProc("GetSystemMetrics")
	procGetDpiForWindow               = modUser32.NewProc("GetDpiForWindow")
	procSetProcessDpiAwarenessContext = modUser32.NewProc("SetProcessDpiAwarenessContext")
	procLoadCursorW                   = modUser32.NewProc("LoadCursorW")
	procRegisterHotKey                = modUser32.NewProc("RegisterHotKey")
	procUnregisterHotKey              = modUser32.NewProc("UnregisterHotKey")
	procSetTimer                      = modUser32.NewProc("SetTimer")
	procKillTimer                     = modUser32.NewProc("KillTimer")
	procCreatePopupMenu               = modUser32.NewProc("CreatePopupMenu")
	procAppendMenuW                   = modUser32.NewProc("AppendMenuW")
	procTrackPopupMenuEx              = modUser32.NewProc("TrackPopupMenuEx")
	procDestroyMenu                   = modUser32.NewProc("DestroyMenu")
	procGetCursorPos                  = modUser32.NewProc("GetCursorPos")
	procCreateIconIndirect            = modUser32.NewProc("CreateIconIndirect")
	procDestroyIcon                   = modUser32.NewProc("DestroyIcon")
	procMessageBoxW                   = modUser32.NewProc("MessageBoxW")
	procGetKeyState                   = modUser32.NewProc("GetKeyState")
	procSetWindowLongPtrW             = modUser32.NewProc("SetWindowLongPtrW")
	procCallWindowProcW               = modUser32.NewProc("CallWindowProcW")
	procGetSysColorBrush              = modUser32.NewProc("GetSysColorBrush")

	procGetModuleHandleW = modKernel32.NewProc("GetModuleHandleW")

	procShellNotifyIconW = modShell32.NewProc("Shell_NotifyIconW")
	procShellExecuteW    = modShell32.NewProc("ShellExecuteW")

	procCreateDIBSection = modGdi32.NewProc("CreateDIBSection")
	procCreateBitmap     = modGdi32.NewProc("CreateBitmap")
	procDeleteObject     = modGdi32.NewProc("DeleteObject")
	procCreateFontW      = modGdi32.NewProc("CreateFontW")
	procSetBkMode        = modGdi32.NewProc("SetBkMode")
	procSetTextColor     = modGdi32.NewProc("SetTextColor")

	procWTSRegisterSessionNotification   = modWtsapi32.NewProc("WTSRegisterSessionNotification")
	procWTSUnRegisterSessionNotification = modWtsapi32.NewProc("WTSUnRegisterSessionNotification")

	procCoInitializeEx   = modOle32.NewProc("CoInitializeEx")
	procCoUninitialize   = modOle32.NewProc("CoUninitialize")
	procCoCreateInstance = modOle32.NewProc("CoCreateInstance")

	procNotifyAddrChange = modIphlpapi.NewProc("NotifyAddrChange")
)

type wndClassExW struct {
	CbSize        uint32
	Style         uint32
	LpfnWndProc   uintptr
	CbClsExtra    int32
	CbWndExtra    int32
	HInstance     windows.Handle
	HIcon         windows.Handle
	HCursor       windows.Handle
	HbrBackground windows.Handle
	LpszMenuName  *uint16
	LpszClassName *uint16
	HIconSm       windows.Handle
}

type point struct {
	X int32
	Y int32
}

type msgStruct struct {
	HWnd    windows.HWND
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      point
}

type notifyIconDataW struct {
	CbSize           uint32
	HWnd             windows.HWND
	UID              uint32
	UFlags           uint32
	UCallbackMessage uint32
	HIcon            windows.Handle
	SzTip            [128]uint16
	DwState          uint32
	DwStateMask      uint32
	SzInfo           [256]uint16
	UVersion         uint32
	SzInfoTitle      [64]uint16
	DwInfoFlags      uint32
	GuidItem         windows.GUID
	HBalloonIcon     windows.Handle
}

type iconInfo struct {
	FIcon    int32
	XHotspot uint32
	YHotspot uint32
	HbmMask  windows.Handle
	HbmColor windows.Handle
}

type bitmapInfoHeader struct {
	BiSize          uint32
	BiWidth         int32
	BiHeight        int32
	BiPlanes        uint16
	BiBitCount      uint16
	BiCompression   uint32
	BiSizeImage     uint32
	BiXPelsPerMeter int32
	BiYPelsPerMeter int32
	BiClrUsed       uint32
	BiClrImportant  uint32
}

func getModuleHandle() windows.Handle {
	h, _, _ := procGetModuleHandleW.Call(0)
	return windows.Handle(h)
}

func mustUTF16Ptr(s string) *uint16 {
	p, err := windows.UTF16PtrFromString(s)
	if err != nil {
		p, _ = windows.UTF16PtrFromString("")
	}
	return p
}

func copyUTF16Fixed(dst []uint16, s string) {
	for i := range dst {
		dst[i] = 0
	}
	if len(dst) <= 1 || s == "" {
		return
	}
	src := syscall.StringToUTF16(s)
	maxCopy := len(dst) - 1
	if len(src)-1 < maxCopy {
		maxCopy = len(src) - 1
	}
	copy(dst[:maxCopy], src[:maxCopy])
	dst[maxCopy] = 0
}

func getWindowText(hwnd windows.HWND) string {
	n, _, _ := procGetWindowTextLengthW.Call(uintptr(hwnd))
	if n == 0 {
		return ""
	}
	buf := make([]uint16, n+1)
	procGetWindowTextW.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	return windows.UTF16ToString(buf)
}

func setWindowText(hwnd windows.HWND, text string) {
	procSetWindowTextW.Call(uintptr(hwnd), uintptr(unsafe.Pointer(mustUTF16Ptr(text))))
}

func enablePerMonitorDPI() {
	if procSetProcessDpiAwarenessContext.Find() == nil {
		_, _, _ = procSetProcessDpiAwarenessContext.Call(dpiAwarenessContextPerMonitorAwareV2)
	}
}

func windowDPI(hwnd windows.HWND) int32 {
	if hwnd != 0 && procGetDpiForWindow.Find() == nil {
		if dpi, _, _ := procGetDpiForWindow.Call(uintptr(hwnd)); dpi >= 72 {
			return int32(dpi)
		}
	}
	return 96
}

func scaleDPI(px, dpi int32) int32 {
	return (px*dpi + 48) / 96
}

func loword(v uintptr) uint16 { return uint16(v & 0xFFFF) }
func hiword(v uintptr) uint16 { return uint16((v >> 16) & 0xFFFF) }
