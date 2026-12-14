//go:build windows

package desktop

import (
	"fmt"
	"runtime"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"

	"clipboard-sync-windows/internal/clipboard"
	"clipboard-sync-windows/internal/config"
	csync "clipboard-sync-windows/internal/sync"
)

const (
	trayUID = 1

	menuIDPendingReceive = 1001
	menuIDSendNow        = 1002
	menuIDReceiveNow     = 1003
	menuIDToggleAuto     = 1004
	menuIDOpenSettings   = 1005
	menuIDOpenLogs       = 1006
	menuIDQuit           = 1007
)

// Callbacks bridges Win32 desktop UI events back to the application controller.
type Callbacks struct {
	OnReady            func(host *Host)
	OnHotkeySend       func(initialSeq clipboard.Sequence)
	OnManualSend       func()
	OnManualReceive    func(expectedID string)
	OnToggleAutoRecv   func(enabled bool)
	OnSessionActive    func(active bool)
	OnSystemSuspend    func()
	OnSystemResume     func()
	OnNetworkRecovered func()
	OnGetSettingsData  func() SettingsData
	OnTestConnection   func(serverURL, tokenInput string, done func(TestResult))
	OnSaveSettings     func(req SaveRequest) error
	OnUninstallCleanup func(clearLocalData bool) error
	OnOpenLogsDir      func()
	OnShutdown         func()
}

// Host owns the locked Win32 UI thread, hidden top-level message window, tray icon,
// global hotkey manager, non-blocking clipboard scheduler, session/power watchers, and Settings window.
type Host struct {
	callbacks Callbacks

	hwnd           windows.HWND
	taskbarCreated uint32
	icons          iconSet
	trayAdded      bool
	trayState      TrayIconState
	trayTip        string

	clip     *UIClipboard
	hotkeys  *HotkeyManager
	settings *settingsWindow
	netWatch *NetworkWatcher

	// Latest state mirrored onto UI thread for tray menu/tooltip/toast clicks.
	status          csync.StatusSnapshot
	hotkeyDesired   string
	balloonAction   balloonKind
	balloonTargetID string

	postMu    sync.Mutex
	postQueue []func()
	exiting   bool
}

type balloonKind int

const (
	balloonNone balloonKind = iota
	balloonPendingReceive
	balloonOpenSettings
)

var (
	activeHost     *Host
	hostWndProcCB  = syscall.NewCallback(hostWndProc)
)

// NewHost initializes a desktop Host (does not enter the message loop until Run is called).
func NewHost(cb Callbacks) *Host {
	return &Host{
		callbacks: cb,
		clip:      NewUIClipboard(),
		trayTip:   "ClipboardSync",
	}
}

// Clipboard returns the non-blocking UI-thread clipboard implementation.
func (h *Host) Clipboard() clipboard.Clipboard {
	return h.clip
}

// Run locks the calling goroutine to its OS thread, creates the hidden window & tray icon,
// runs the Win32 message loop until Quit is invoked, and releases all native resources on exit.
func (h *Host) Run() error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	enablePerMonitorDPI()
	hInst := getModuleHandle()
	h.icons = createIconSet()
	defer h.icons.destroy()

	// Register TaskbarCreated so we recreate the tray icon automatically if explorer.exe restarts.
	tbMsg, _, _ := procRegisterWindowMessageW.Call(uintptr(unsafe.Pointer(mustUTF16Ptr("TaskbarCreated"))))
	h.taskbarCreated = uint32(tbMsg)

	wc := wndClassExW{
		CbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		LpfnWndProc:   hostWndProcCB,
		HInstance:     hInst,
		HIcon:         h.icons.normal,
		HIconSm:       h.icons.normal,
		LpszClassName: mustUTF16Ptr(HiddenWindowClassName),
	}
	if atom, _, err := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc))); atom == 0 {
		return fmt.Errorf("RegisterClassExW(hidden): %w", err)
	}
	defer procUnregisterClassW.Call(uintptr(unsafe.Pointer(mustUTF16Ptr(HiddenWindowClassName))), uintptr(hInst))

	activeHost = h
	defer func() {
		if activeHost == h {
			activeHost = nil
		}
	}()

	// Create a hidden top-level window (NOT HWND_MESSAGE) so we receive TaskbarCreated,
	// WM_POWERBROADCAST, and WTS session lock/unlock/user-switch notifications.
	hwndRaw, _, err := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(mustUTF16Ptr(HiddenWindowClassName))),
		uintptr(unsafe.Pointer(mustUTF16Ptr("ClipboardSync"))),
		wsOverlapped,
		0, 0, 0, 0,
		0, 0, uintptr(hInst), 0,
	)
	if hwndRaw == 0 {
		return fmt.Errorf("CreateWindowExW(hidden): %w", err)
	}
	h.hwnd = windows.HWND(hwndRaw)
	h.clip.AttachHWND(h.hwnd)
	h.hotkeys = newHotkeyManager(h.hwnd)

	// Register for WTS session notifications (lock/unlock/user switch).
	wtsRegistered := false
	if r1, _, _ := procWTSRegisterSessionNotification.Call(uintptr(h.hwnd), notifyForThisSession); r1 != 0 {
		wtsRegistered = true
	}

	// Build settings window lazily kept hidden until opened.
	if sw, err := newSettingsWindow(h); err == nil {
		h.settings = sw
	}

	// Add tray icon.
	h.addTrayIcon()

	// Start Windows IP change watcher for immediate poll on network recovery.
	if nw, err := StartNetworkWatcher(func() {
		if h.callbacks.OnNetworkRecovered != nil {
			h.callbacks.OnNetworkRecovered()
		}
	}); err == nil {
		h.netWatch = nw
	}

	// Notify application controller that the UI thread, HWND, and clipboard scheduler are live.
	if h.callbacks.OnReady != nil {
		h.callbacks.OnReady(h)
	}

	// Standard Win32 message loop; passes keyboard navigation to Settings dialog when visible.
	var m msgStruct
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		if h.settings != nil && h.settings.hwnd != 0 && !h.settings.capturingHK {
			handled, _, _ := procIsDialogMessageW.Call(uintptr(h.settings.hwnd), uintptr(unsafe.Pointer(&m)))
			if handled != 0 {
				continue
			}
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}

	// Orderly native cleanup on exit (local clipboard is NEVER modified).
	if h.netWatch != nil {
		h.netWatch.Stop()
		h.netWatch = nil
	}
	if h.callbacks.OnShutdown != nil {
		h.callbacks.OnShutdown()
	}
	h.clip.Close()
	h.hotkeys.Unregister()
	h.removeTrayIcon()
	if wtsRegistered {
		procWTSUnRegisterSessionNotification.Call(uintptr(h.hwnd))
	}
	if h.settings != nil {
		h.settings.Destroy()
		h.settings = nil
	}
	if h.hwnd != 0 {
		procDestroyWindow.Call(uintptr(h.hwnd))
		h.hwnd = 0
	}
	return nil
}

// Post schedules fn to run safely on the locked UI thread. Safe from any goroutine.
func (h *Host) Post(fn func()) {
	if fn == nil {
		return
	}
	h.postMu.Lock()
	if h.exiting || h.hwnd == 0 {
		h.postMu.Unlock()
		return
	}
	hwnd := h.hwnd
	h.postQueue = append(h.postQueue, fn)
	h.postMu.Unlock()
	procPostMessageW.Call(uintptr(hwnd), wmAppPostFunc, 0, 0)
}

func (h *Host) drainPosted() {
	for {
		h.postMu.Lock()
		if len(h.postQueue) == 0 {
			h.postMu.Unlock()
			return
		}
		batch := h.postQueue
		h.postQueue = nil
		h.postMu.Unlock()

		for _, fn := range batch {
			fn()
		}
	}
}

// ApplyHotkey attempts to register spec on the UI thread (must be called on UI thread or via Post).
func (h *Host) ApplyHotkey(spec config.HotkeySpec) error {
	h.hotkeyDesired = spec.Canonical
	err := h.hotkeys.Apply(spec)
	if h.settings != nil {
		h.settings.UpdateHotkeyStatus(h.hotkeys.Status(h.hotkeyDesired))
	}
	h.refreshTrayAppearance()
	return err
}

// HotkeyStatus returns the current hotkey registration status (call on UI thread).
func (h *Host) HotkeyStatus() HotkeyStatus {
	if h.hotkeys == nil {
		return HotkeyStatus{Hotkey: h.hotkeyDesired}
	}
	return h.hotkeys.Status(h.hotkeyDesired)
}

// UpdateStatus mirrors an Engine StatusSnapshot onto the UI thread and updates tray visuals.
func (h *Host) UpdateStatus(st csync.StatusSnapshot) {
	h.Post(func() {
		h.status = st
		h.refreshTrayAppearance()
	})
}

// Notify displays a Windows tray balloon/toast notification on the UI thread.
func (h *Host) Notify(n csync.Notification) {
	h.Post(func() {
		var flags uint32 = niifInfo
		switch n.Kind {
		case csync.NotifyError, csync.NotifyAuthError:
			flags = niifError
		case csync.NotifyWarning:
			flags = niifWarning
		case csync.NotifyPendingReceive:
			flags = niifInfo
		case csync.NotifySuccess:
			flags = niifInfo | niifNoSound
		default:
			flags = niifInfo | niifNoSound
		}

		if n.PendingID != "" {
			h.balloonAction = balloonPendingReceive
			h.balloonTargetID = n.PendingID
		} else if n.Kind == csync.NotifyAuthError || n.Kind == csync.NotifyError {
			h.balloonAction = balloonOpenSettings
			h.balloonTargetID = ""
		} else {
			h.balloonAction = balloonNone
			h.balloonTargetID = ""
		}
		h.showBalloon(n.Title, n.Message, flags)
	})
}

// ShowSettings opens and foregrounds the Settings window on the UI thread.
func (h *Host) ShowSettings() {
	h.Post(func() {
		h.showSettingsOnUIThread()
	})
}

func (h *Host) showSettingsOnUIThread() {
	if h.settings == nil {
		return
	}
	var data SettingsData
	if h.callbacks.OnGetSettingsData != nil {
		data = h.callbacks.OnGetSettingsData()
	}
	data.HotkeyStatus = h.HotkeyStatus()
	h.settings.Show(data)
}

// Quit stops the message loop cleanly. Safe from any goroutine.
func (h *Host) Quit() {
	h.postMu.Lock()
	if h.exiting {
		h.postMu.Unlock()
		return
	}
	h.exiting = true
	hwnd := h.hwnd
	h.postMu.Unlock()

	if hwnd != 0 {
		procPostMessageW.Call(uintptr(hwnd), wmClose, 0, 0)
	}
}

// OpenDirectory opens dir in Windows Explorer.
func OpenDirectory(dir string) {
	procShellExecuteW.Call(
		0,
		uintptr(unsafe.Pointer(mustUTF16Ptr("open"))),
		uintptr(unsafe.Pointer(mustUTF16Ptr(dir))),
		0,
		0,
		swShow,
	)
}

func (h *Host) addTrayIcon() {
	if h.hwnd == 0 {
		return
	}
	nid := notifyIconDataW{
		CbSize:           uint32(unsafe.Sizeof(notifyIconDataW{})),
		HWnd:             h.hwnd,
		UID:              trayUID,
		UFlags:           nifMessage | nifIcon | nifTip | nifShowTip,
		UCallbackMessage: wmAppTrayCallback,
		HIcon:            h.icons.get(h.trayState),
	}
	copyUTF16Fixed(nid.SzTip[:], h.trayTip)
	if r1, _, _ := procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&nid))); r1 != 0 {
		h.trayAdded = true
		nid.UVersion = notifyIconVersion4
		_, _, _ = procShellNotifyIconW.Call(nimSetVersion, uintptr(unsafe.Pointer(&nid)))
	}
}

func (h *Host) removeTrayIcon() {
	if h.hwnd == 0 || !h.trayAdded {
		return
	}
	nid := notifyIconDataW{
		CbSize: uint32(unsafe.Sizeof(notifyIconDataW{})),
		HWnd:   h.hwnd,
		UID:    trayUID,
	}
	_, _, _ = procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
	h.trayAdded = false
}

func (h *Host) refreshTrayAppearance() {
	if h.hwnd == 0 || !h.trayAdded {
		return
	}
	hkStatus := h.HotkeyStatus()
	state := IconNormal
	tip := "ClipboardSync"

	switch {
	case !h.status.Configured:
		state = IconPaused
		tip = "ClipboardSync · 未配置"
	case h.status.AuthSuspended:
		state = IconError
		tip = "ClipboardSync · 认证失效（点击设置检查令牌）"
	case !h.status.SessionActive:
		state = IconPaused
		tip = "ClipboardSync · 会话已锁定"
	case h.status.PendingPromptID != "":
		state = IconPending
		tip = "ClipboardSync · 手机有新内容待接收"
	case !h.status.AutoReceive:
		state = IconPaused
		tip = "ClipboardSync · 已暂停自动接收"
	case h.status.FaultKind != "":
		state = IconError
		tip = "ClipboardSync · 连接异常"
	case !hkStatus.Registered && hkStatus.Hotkey != "":
		state = IconError
		tip = fmt.Sprintf("ClipboardSync · 快捷键冲突 (%s)", hkStatus.Hotkey)
	case h.status.Online:
		state = IconNormal
		tip = fmt.Sprintf("ClipboardSync · 在线 (%s)", hkStatus.Hotkey)
	default:
		state = IconNormal
		tip = "ClipboardSync · 正在连接"
	}

	h.trayState = state
	h.trayTip = tip

	nid := notifyIconDataW{
		CbSize: uint32(unsafe.Sizeof(notifyIconDataW{})),
		HWnd:   h.hwnd,
		UID:    trayUID,
		UFlags: nifIcon | nifTip | nifShowTip,
		HIcon:  h.icons.get(state),
	}
	copyUTF16Fixed(nid.SzTip[:], tip)
	_, _, _ = procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid)))
}

func (h *Host) showBalloon(title, message string, infoFlags uint32) {
	if h.hwnd == 0 || !h.trayAdded {
		return
	}
	if title == "" {
		title = "ClipboardSync"
	}
	nid := notifyIconDataW{
		CbSize:      uint32(unsafe.Sizeof(notifyIconDataW{})),
		HWnd:        h.hwnd,
		UID:         trayUID,
		UFlags:      nifInfo | nifShowTip,
		DwInfoFlags: infoFlags,
	}
	copyUTF16Fixed(nid.SzInfoTitle[:], title)
	copyUTF16Fixed(nid.SzInfo[:], message)
	_, _, _ = procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid)))
}

func (h *Host) showTrayMenu() {
	menuRaw, _, _ := procCreatePopupMenu.Call()
	if menuRaw == 0 {
		return
	}
	defer procDestroyMenu.Call(menuRaw)

	appendItem := func(flags uintptr, id uintptr, text string) {
		var ptr uintptr
		if text != "" {
			ptr = uintptr(unsafe.Pointer(mustUTF16Ptr(text)))
		}
		procAppendMenuW.Call(menuRaw, flags, id, ptr)
	}

	// Concise status line
	appendItem(mfString|mfDisabled|mfGrayed, 0, h.trayTip)
	appendItem(mfSeparator, 0, "")

	hkStatus := h.HotkeyStatus()
	manualDisabled := !h.status.Configured || !h.status.SessionActive || h.status.AuthSuspended
	manualFlag := uintptr(mfString)
	if manualDisabled {
		manualFlag |= mfDisabled | mfGrayed
	}

	if h.status.PendingPromptID != "" {
		appendItem(manualFlag, menuIDPendingReceive, "点击接收手机新内容")
	}

	sendLabel := "发送当前文本"
	if hkStatus.Registered && hkStatus.Hotkey != "" {
		sendLabel = fmt.Sprintf("发送当前文本 (%s)", hkStatus.Hotkey)
	} else if hkStatus.Hotkey != "" {
		sendLabel = fmt.Sprintf("发送当前文本 [热键冲突: %s]", hkStatus.Hotkey)
	}
	appendItem(manualFlag, menuIDSendNow, sendLabel)
	appendItem(manualFlag, menuIDReceiveNow, "立即接收")

	autoFlag := uintptr(mfString)
	autoLabel := "暂停自动接收"
	if !h.status.AutoReceive {
		autoLabel = "恢复自动接收"
		autoFlag |= mfChecked
	}
	appendItem(autoFlag, menuIDToggleAuto, autoLabel)

	appendItem(mfSeparator, 0, "")
	appendItem(mfString, menuIDOpenSettings, "设置...")
	appendItem(mfString, menuIDOpenLogs, "打开配置与日志目录")
	appendItem(mfSeparator, 0, "")
	appendItem(mfString, menuIDQuit, "退出")

	var pt point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	procSetForegroundWindow.Call(uintptr(h.hwnd))

	cmd, _, _ := procTrackPopupMenuEx.Call(
		menuRaw,
		tpmRightButton|tpmBottomAlign|tpmReturnCmd|tpmNonotify,
		uintptr(pt.X),
		uintptr(pt.Y),
		uintptr(h.hwnd),
		0,
	)
	// Classic Win32 requirement so menu dismisses cleanly when clicking elsewhere.
	procPostMessageW.Call(uintptr(h.hwnd), wmNull, 0, 0)

	switch cmd {
	case menuIDPendingReceive:
		if h.callbacks.OnManualReceive != nil {
			h.callbacks.OnManualReceive(h.status.PendingPromptID)
		}
	case menuIDSendNow:
		if h.callbacks.OnManualSend != nil {
			h.callbacks.OnManualSend()
		}
	case menuIDReceiveNow:
		if h.callbacks.OnManualReceive != nil {
			h.callbacks.OnManualReceive("")
		}
	case menuIDToggleAuto:
		if h.callbacks.OnToggleAutoRecv != nil {
			h.callbacks.OnToggleAutoRecv(!h.status.AutoReceive)
		}
	case menuIDOpenSettings:
		h.showSettingsOnUIThread()
	case menuIDOpenLogs:
		if h.callbacks.OnOpenLogsDir != nil {
			h.callbacks.OnOpenLogsDir()
		}
	case menuIDQuit:
		h.Quit()
	}
}

func hostWndProc(hwnd windows.HWND, msg uint32, wParam, lParam uintptr) uintptr {
	h := activeHost
	if h == nil {
		r, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(msg), wParam, lParam)
		return r
	}

	// Explorer restarted -> re-register tray icon!
	if h.taskbarCreated != 0 && msg == h.taskbarCreated {
		h.trayAdded = false
		h.addTrayIcon()
		h.refreshTrayAppearance()
		return 0
	}

	switch msg {
	case wmAppPostFunc:
		h.drainPosted()
		return 0

	case wmAppClipQueue:
		h.clip.ProcessQueue()
		return 0

	case wmTimer:
		if wParam == timerIDClipboard {
			h.clip.OnTimer()
			return 0
		}

	case wmAppActivateSettings:
		h.showSettingsOnUIThread()
		return 0

	case wmHotKey:
		// Capture clipboard sequence number IMMEDIATELY upon receiving WM_HOTKEY.
		seq := clipboard.GetWin32SequenceNumber()
		if h.callbacks.OnHotkeySend != nil {
			h.callbacks.OnHotkeySend(seq)
		}
		return 0

	case wmAppTrayCallback:
		// With NOTIFYICON_VERSION_4, loword(lParam) carries the event code.
		ev := uint32(loword(lParam))
		switch ev {
		case wmRButtonUp, wmContextMenu:
			h.showTrayMenu()
		case wmLButtonDblClk, ninSelect, ninKeySelect:
			if h.status.PendingPromptID != "" && h.callbacks.OnManualReceive != nil {
				h.callbacks.OnManualReceive(h.status.PendingPromptID)
			} else {
				h.showSettingsOnUIThread()
			}
		case ninBalloonUserClick:
			switch h.balloonAction {
			case balloonPendingReceive:
				targetID := h.balloonTargetID
				h.balloonAction = balloonNone
				h.balloonTargetID = ""
				if h.callbacks.OnManualReceive != nil {
					h.callbacks.OnManualReceive(targetID)
				}
			case balloonOpenSettings:
				h.balloonAction = balloonNone
				h.showSettingsOnUIThread()
			}
		}
		return 0

	case wmWTSSessionChange:
		switch wParam {
		case wtsSessionLock, wtsConsoleDisconnect, wtsRemoteDisconnect:
			if h.callbacks.OnSessionActive != nil {
				h.callbacks.OnSessionActive(false)
			}
		case wtsSessionUnlock, wtsConsoleConnect, wtsRemoteConnect:
			if h.callbacks.OnSessionActive != nil {
				h.callbacks.OnSessionActive(true)
			}
		}
		return 0

	case wmPowerBroadcast:
		switch wParam {
		case pbtApmSuspend:
			if h.callbacks.OnSystemSuspend != nil {
				h.callbacks.OnSystemSuspend()
			}
		case pbtApmResumeAutomatic, pbtApmResumeSuspend:
			if h.callbacks.OnSystemResume != nil {
				h.callbacks.OnSystemResume()
			}
		}
		return 1

	case wmQueryEndSession:
		return 1

	case wmEndSession:
		if wParam != 0 {
			procPostQuitMessage.Call(0)
		}
		return 0

	case wmClose:
		procPostQuitMessage.Call(0)
		return 0

	case wmDestroy:
		procPostQuitMessage.Call(0)
		return 0
	}

	r, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(msg), wParam, lParam)
	return r
}
