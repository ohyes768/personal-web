//go:build windows

package desktop

import (
	"fmt"
	"strconv"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"

	"clipboard-sync-windows/internal/config"
)

// SettingsData populates the native Win32 Settings window.
type SettingsData struct {
	Config       config.Config
	HasSavedToken bool
	ConnStatus   string
	AuthStatus   string
	HotkeyStatus HotkeyStatus
}

// SaveRequest carries user edits from the Settings window (token is empty if left unchanged).
type SaveRequest struct {
	Config       config.Config
	TokenInput   string
	TokenChanged bool
}

// TestResult updates the separate Connection and Authentication status lines in Settings.
type TestResult struct {
	ConnStatus string
	AuthStatus string
	OK         bool
}

const (
	ctrlEditServerURL = 2001
	ctrlEditToken     = 2002
	ctrlEditHotkey    = 2003
	ctrlBtnCaptureHK  = 2004
	ctrlEditPollSec   = 2005
	ctrlChkAutoRecv   = 2006
	ctrlChkAutostart  = 2007
	ctrlLblConnVal    = 2008
	ctrlLblAuthVal    = 2009
	ctrlLblHotkeyVal  = 2010
	ctrlBtnTest       = 2011
	ctrlBtnSave       = 2012
	ctrlBtnCancel     = 2013
	ctrlBtnUninstall  = 2014
)

type settingsWindow struct {
	host       *Host
	hwnd       windows.HWND
	font       windows.Handle
	boldFont   windows.Handle
	smallFont  windows.Handle
	bgBrush    windows.Handle

	editServerURL windows.HWND
	editToken     windows.HWND
	editHotkey    windows.HWND
	btnCaptureHK  windows.HWND
	editPollSec   windows.HWND
	chkAutoRecv   windows.HWND
	chkAutostart  windows.HWND
	lblConnVal    windows.HWND
	lblAuthVal    windows.HWND
	lblHotkeyVal  windows.HWND
	btnTest       windows.HWND
	btnSave       windows.HWND
	btnCancel     windows.HWND
	btnUninstall  windows.HWND

	savedServerURL string
	hasSavedToken  bool
	capturingHK    bool
	origEditHKProc uintptr
	testing        bool
	saving         bool
}

var (
	settingsWindowOnce syncOnceFlag
	activeSettingsWnd  *settingsWindow
	hotkeyEditSubProc  = syscall.NewCallback(hotkeyEditSubclassProc)
	settingsWndProcCB  = syscall.NewCallback(settingsWndProc)
)

type syncOnceFlag struct {
	done bool
}

func newSettingsWindow(host *Host) (*settingsWindow, error) {
	sw := &settingsWindow{host: host}
	hInst := getModuleHandle()

	if !settingsWindowOnce.done {
		cursor, _, _ := procLoadCursorW.Call(0, idcArrow)
		bgBrush, _, _ := procGetSysColorBrush.Call(colorBtnFace)
		wc := wndClassExW{
			CbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
			LpfnWndProc:   settingsWndProcCB,
			HInstance:     hInst,
			HIcon:         host.icons.normal,
			HIconSm:       host.icons.normal,
			HCursor:       windows.Handle(cursor),
			HbrBackground: windows.Handle(bgBrush),
			LpszClassName: mustUTF16Ptr(SettingsWindowClassName),
		}
		if atom, _, err := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc))); atom == 0 {
			return nil, fmt.Errorf("RegisterClassExW(settings): %w", err)
		}
		settingsWindowOnce.done = true
	}

	activeSettingsWnd = sw
	dpi := windowDPI(host.hwnd)
	w := scaleDPI(520, dpi)
	h := scaleDPI(435, dpi)
	screenW, _, _ := procGetSystemMetrics.Call(smCxScreen)
	screenH, _, _ := procGetSystemMetrics.Call(smCyScreen)
	x := (int32(screenW) - w) / 2
	y := (int32(screenH) - h) / 2
	if x < 0 {
		x = 100
	}
	if y < 0 {
		y = 100
	}

	style := uintptr(wsOverlapped | wsCaption | wsSysMenu | wsMinimizeBox)
	hwndRaw, _, err := procCreateWindowExW.Call(
		wsExAppWindow,
		uintptr(unsafe.Pointer(mustUTF16Ptr(SettingsWindowClassName))),
		uintptr(unsafe.Pointer(mustUTF16Ptr("ClipboardSync 设置"))),
		style,
		uintptr(x), uintptr(y), uintptr(w), uintptr(h),
		0, 0, uintptr(hInst), 0,
	)
	if hwndRaw == 0 {
		return nil, fmt.Errorf("CreateWindowExW(settings): %w", err)
	}
	sw.hwnd = windows.HWND(hwndRaw)
	sw.bgBrush = windows.Handle(func() uintptr { b, _, _ := procGetSysColorBrush.Call(colorBtnFace); return b }())
	sw.buildControls(hInst, dpi)
	return sw, nil
}

func (sw *settingsWindow) createFont(dpi int32, pt int32, weight int32) windows.Handle {
	height := -((pt * dpi) / 72)
	h, _, _ := procCreateFontW.Call(
		uintptr(height), 0, 0, 0,
		uintptr(weight),
		0, 0, 0,
		1, // DEFAULT_CHARSET
		0, 0, 5, 0,
		uintptr(unsafe.Pointer(mustUTF16Ptr("Microsoft YaHei UI"))),
	)
	return windows.Handle(h)
}

func (sw *settingsWindow) buildControls(hInst windows.Handle, dpi int32) {
	s := func(px int32) int32 { return scaleDPI(px, dpi) }
	sw.font = sw.createFont(dpi, 9, 400)
	sw.boldFont = sw.createFont(dpi, 9, 600)
	sw.smallFont = sw.createFont(dpi, 8, 400)

	addCtrl := func(exStyle uintptr, className, text string, style uintptr, x, y, w, h int32, id uintptr, font windows.Handle) windows.HWND {
		hw, _, _ := procCreateWindowExW.Call(
			exStyle,
			uintptr(unsafe.Pointer(mustUTF16Ptr(className))),
			uintptr(unsafe.Pointer(mustUTF16Ptr(text))),
			wsChild|wsVisible|style,
			uintptr(s(x)), uintptr(s(y)), uintptr(s(w)), uintptr(s(h)),
			uintptr(sw.hwnd),
			id,
			uintptr(hInst),
			0,
		)
		hwnd := windows.HWND(hw)
		if font != 0 {
			procSendMessageW.Call(uintptr(hwnd), wmSetFont, uintptr(font), 1)
		}
		return hwnd
	}

	labelX, editX, labelW, editW := int32(20), int32(124), int32(98), int32(360)
	rowY := int32(18)

	// Row 1: Server URL
	addCtrl(0, "STATIC", "服务地址", ssLeft, labelX, rowY+4, labelW, 20, 0, sw.font)
	sw.editServerURL = addCtrl(wsExClientEdge, "EDIT", "", esAutoHScroll|wsTabStop, editX, rowY, editW, 26, ctrlEditServerURL, sw.font)
	setCueBanner(sw.editServerURL, "https://clip.example.com")
	rowY += 38

	// Row 2: Windows Token (masked)
	addCtrl(0, "STATIC", "电脑令牌", ssLeft, labelX, rowY+4, labelW, 20, 0, sw.font)
	sw.editToken = addCtrl(wsExClientEdge, "EDIT", "", esAutoHScroll|esPassword|wsTabStop, editX, rowY, editW, 26, ctrlEditToken, sw.font)
	setCueBanner(sw.editToken, "请输入电脑专用令牌（保存在 Windows 凭据管理器）")
	rowY += 38

	// Row 3: Hotkey + Capture button
	addCtrl(0, "STATIC", "发送快捷键", ssLeft, labelX, rowY+4, labelW, 20, 0, sw.font)
	sw.editHotkey = addCtrl(wsExClientEdge, "EDIT", "", esAutoHScroll|wsTabStop, editX, rowY, 250, 26, ctrlEditHotkey, sw.font)
	sw.btnCaptureHK = addCtrl(0, "BUTTON", "录制组合键", bsPushButton|wsTabStop, editX+260, rowY, 100, 26, ctrlBtnCaptureHK, sw.font)
	// Subclass hotkey edit for interactive chord capture.
	sw.origEditHKProc, _, _ = procSetWindowLongPtrW.Call(uintptr(sw.editHotkey), gwlpWndProc, hotkeyEditSubProc)
	rowY += 38

	// Row 4: Poll interval
	addCtrl(0, "STATIC", "轮询间隔(秒)", ssLeft, labelX, rowY+4, labelW, 20, 0, sw.font)
	sw.editPollSec = addCtrl(wsExClientEdge, "EDIT", "2", esNumber|wsTabStop, editX, rowY, 80, 26, ctrlEditPollSec, sw.font)
	sw.chkAutoRecv = addCtrl(0, "BUTTON", "启用自动接收", bsAutoCheckBox|wsTabStop, editX+105, rowY+3, 120, 22, ctrlChkAutoRecv, sw.font)
	sw.chkAutostart = addCtrl(0, "BUTTON", "登录时自启", bsAutoCheckBox|wsTabStop, editX+235, rowY+3, 125, 22, ctrlChkAutostart, sw.font)
	rowY += 42

	// Status rows (separate connection, auth, and hotkey status per plan)
	addCtrl(0, "STATIC", "连接状态", ssLeft, labelX, rowY, labelW, 20, 0, sw.boldFont)
	sw.lblConnVal = addCtrl(0, "STATIC", "未测试", ssLeft|ssEndEllips, editX, rowY, editW, 20, ctrlLblConnVal, sw.font)
	rowY += 24

	addCtrl(0, "STATIC", "认证状态", ssLeft, labelX, rowY, labelW, 20, 0, sw.boldFont)
	sw.lblAuthVal = addCtrl(0, "STATIC", "未测试", ssLeft|ssEndEllips, editX, rowY, editW, 20, ctrlLblAuthVal, sw.font)
	rowY += 24

	addCtrl(0, "STATIC", "快捷键状态", ssLeft, labelX, rowY, labelW, 20, 0, sw.boldFont)
	sw.lblHotkeyVal = addCtrl(0, "STATIC", "未注册", ssLeft|ssEndEllips, editX, rowY, editW, 20, ctrlLblHotkeyVal, sw.font)
	rowY += 32

	// Privacy boundary notice (required on first configuration by plan section 5)
	addCtrl(0, "STATIC", "提示：写入剪贴板的内容可能进入 Windows 剪贴板历史或跨设备同步；本程序不会修改系统设置。", ssLeft, labelX, rowY, 464, 34, 0, sw.smallFont)
	rowY += 46

	// Bottom action buttons
	sw.btnUninstall = addCtrl(0, "BUTTON", "卸载清理...", bsPushButton|wsTabStop, labelX, rowY, 96, 30, ctrlBtnUninstall, sw.font)
	sw.btnTest = addCtrl(0, "BUTTON", "测试连接", bsPushButton|wsTabStop, 212, rowY, 86, 30, ctrlBtnTest, sw.font)
	sw.btnSave = addCtrl(0, "BUTTON", "保存", bsDefPushButton|wsTabStop, 308, rowY, 84, 30, ctrlBtnSave, sw.font)
	sw.btnCancel = addCtrl(0, "BUTTON", "取消", bsPushButton|wsTabStop, 400, rowY, 84, 30, ctrlBtnCancel, sw.font)
}

func setCueBanner(edit windows.HWND, text string) {
	procSendMessageW.Call(uintptr(edit), emSetCueBanner, 1, uintptr(unsafe.Pointer(mustUTF16Ptr(text))))
}

func (sw *settingsWindow) Show(data SettingsData) {
	if sw == nil || sw.hwnd == 0 {
		return
	}
	sw.savedServerURL = data.Config.ServerURL
	sw.hasSavedToken = data.HasSavedToken
	sw.stopCaptureMode()

	setWindowText(sw.editServerURL, data.Config.ServerURL)
	setWindowText(sw.editToken, "")
	sw.refreshTokenCueBanner()
	setWindowText(sw.editHotkey, data.Config.Hotkey)
	setWindowText(sw.editPollSec, strconv.Itoa(data.Config.PollIntervalSeconds))

	setCheck(sw.chkAutoRecv, data.Config.AutoReceive)
	setCheck(sw.chkAutostart, data.Config.StartAtLogin)

	connText := data.ConnStatus
	if connText == "" {
		connText = "未测试"
	}
	authText := data.AuthStatus
	if authText == "" {
		authText = "未测试"
	}
	setWindowText(sw.lblConnVal, connText)
	setWindowText(sw.lblAuthVal, authText)
	sw.UpdateHotkeyStatus(data.HotkeyStatus)

	procShowWindow.Call(uintptr(sw.hwnd), swRestore)
	procShowWindow.Call(uintptr(sw.hwnd), swShow)
	procSetForegroundWindow.Call(uintptr(sw.hwnd))
	if data.Config.ServerURL == "" {
		procSetFocus.Call(uintptr(sw.editServerURL))
	}
}

func (sw *settingsWindow) Hide() {
	if sw == nil || sw.hwnd == 0 {
		return
	}
	sw.stopCaptureMode()
	// Clear token text buffer when closing/hiding settings.
	setWindowText(sw.editToken, "")
	procShowWindow.Call(uintptr(sw.hwnd), swHide)
}

func (sw *settingsWindow) UpdateTestResult(res TestResult) {
	if sw == nil || sw.hwnd == 0 {
		return
	}
	sw.testing = false
	sw.setButtonsEnabled(true)
	setWindowText(sw.lblConnVal, res.ConnStatus)
	setWindowText(sw.lblAuthVal, res.AuthStatus)
}

func (sw *settingsWindow) UpdateHotkeyStatus(st HotkeyStatus) {
	if sw == nil || sw.hwnd == 0 {
		return
	}
	if st.Registered {
		setWindowText(sw.lblHotkeyVal, fmt.Sprintf("已注册 (%s)", st.Hotkey))
	} else if st.Error != "" {
		setWindowText(sw.lblHotkeyVal, st.Error)
	} else {
		setWindowText(sw.lblHotkeyVal, "未注册")
	}
}

func (sw *settingsWindow) Destroy() {
	if sw == nil {
		return
	}
	if sw.hwnd != 0 {
		procDestroyWindow.Call(uintptr(sw.hwnd))
		sw.hwnd = 0
	}
	for _, f := range []windows.Handle{sw.font, sw.boldFont, sw.smallFont} {
		if f != 0 {
			procDeleteObject.Call(uintptr(f))
		}
	}
	sw.font, sw.boldFont, sw.smallFont = 0, 0, 0
	if activeSettingsWnd == sw {
		activeSettingsWnd = nil
	}
}

func (sw *settingsWindow) refreshTokenCueBanner() {
	curURL := strings.TrimSpace(getWindowText(sw.editServerURL))
	canonical, err := config.ValidateServerURL(curURL)
	if err == nil && sw.hasSavedToken && canonical == sw.savedServerURL {
		setCueBanner(sw.editToken, "已保存（留空则保持原令牌不变）")
	} else if sw.savedServerURL != "" && curURL != "" && (err != nil || canonical != sw.savedServerURL) {
		setCueBanner(sw.editToken, "更换服务地址后需重新录入电脑令牌")
	} else {
		setCueBanner(sw.editToken, "请输入电脑专用令牌（保存在 Windows 凭据管理器）")
	}
}

func (sw *settingsWindow) setButtonsEnabled(enabled bool) {
	val := uintptr(0)
	if enabled {
		val = 1
	}
	procEnableWindow.Call(uintptr(sw.btnTest), val)
	procEnableWindow.Call(uintptr(sw.btnSave), val)
}

func (sw *settingsWindow) stopCaptureMode() {
	sw.capturingHK = false
	if sw.btnCaptureHK != 0 {
		setWindowText(sw.btnCaptureHK, "录制组合键")
	}
}

func (sw *settingsWindow) handleTestClick() {
	if sw.testing || sw.saving {
		return
	}
	rawURL := strings.TrimSpace(getWindowText(sw.editServerURL))
	canonicalURL, err := config.ValidateServerURL(rawURL)
	if err != nil {
		setWindowText(sw.lblConnVal, "地址无效：仅允许 https:// 源地址（不可含路径或参数）")
		setWindowText(sw.lblAuthVal, "未测试")
		return
	}
	tokenInput := getWindowText(sw.editToken)
	if tokenInput != "" {
		if err := config.ValidateToken(tokenInput); err != nil {
			setWindowText(sw.lblConnVal, "未测试")
			setWindowText(sw.lblAuthVal, "令牌格式无效（不能包含空格或控制字符）")
			return
		}
	}

	sw.testing = true
	sw.setButtonsEnabled(false)
	setWindowText(sw.lblConnVal, "正在测试连接...")
	setWindowText(sw.lblAuthVal, "正在验证认证...")

	if sw.host.callbacks.OnTestConnection != nil {
		sw.host.callbacks.OnTestConnection(canonicalURL, tokenInput, func(res TestResult) {
			sw.host.Post(func() {
				sw.UpdateTestResult(res)
			})
		})
	} else {
		sw.UpdateTestResult(TestResult{ConnStatus: "未绑定测试处理器", AuthStatus: "未测试"})
	}
}

func (sw *settingsWindow) handleSaveClick() {
	if sw.testing || sw.saving {
		return
	}
	rawURL := strings.TrimSpace(getWindowText(sw.editServerURL))
	canonicalURL, err := config.ValidateServerURL(rawURL)
	if err != nil {
		sw.showWarning("服务地址格式错误", "请填写仅包含 HTTPS 协议、主机名和可选端口的源地址，例如：\nhttps://clip.example.com")
		return
	}

	hkRaw := strings.TrimSpace(getWindowText(sw.editHotkey))
	hkSpec, err := config.ParseHotkey(hkRaw)
	if err != nil {
		sw.showWarning("快捷键无效", "请设置包含修饰键的快捷键组合（例如 Ctrl+Alt+V）。")
		return
	}

	pollStr := strings.TrimSpace(getWindowText(sw.editPollSec))
	pollSec, err := strconv.Atoi(pollStr)
	if err != nil || pollSec < config.MinPollInterval || pollSec > config.MaxPollInterval {
		sw.showWarning("轮询间隔无效", fmt.Sprintf("轮询间隔须为 %d 到 %d 之间的整数秒。", config.MinPollInterval, config.MaxPollInterval))
		return
	}

	tokenInput := getWindowText(sw.editToken)
	serverChanged := canonicalURL != sw.savedServerURL
	if tokenInput != "" {
		if err := config.ValidateToken(tokenInput); err != nil {
			sw.showWarning("令牌无效", "电脑令牌只能包含可打印且不含空白的 ASCII 字符。")
			return
		}
	} else if serverChanged || !sw.hasSavedToken {
		sw.showWarning("缺少电脑令牌", "首次配置或更换服务地址时，必须录入对应的电脑专用令牌。")
		return
	}

	req := SaveRequest{
		Config: config.Config{
			ServerURL:           canonicalURL,
			Hotkey:              hkSpec.Canonical,
			PollIntervalSeconds: pollSec,
			AutoReceive:         getCheck(sw.chkAutoRecv),
			StartAtLogin:        getCheck(sw.chkAutostart),
		},
		TokenInput:   tokenInput,
		TokenChanged: tokenInput != "",
	}

	sw.saving = true
	sw.setButtonsEnabled(false)
	if sw.host.callbacks.OnSaveSettings != nil {
		if err := sw.host.callbacks.OnSaveSettings(req); err != nil {
			sw.saving = false
			sw.setButtonsEnabled(true)
			sw.showWarning("保存失败", err.Error())
			return
		}
	}
	sw.saving = false
	sw.setButtonsEnabled(true)
	sw.savedServerURL = canonicalURL
	sw.hasSavedToken = true
	sw.Hide()
}

func (sw *settingsWindow) handleUninstallClick() {
	r1, _, _ := procMessageBoxW.Call(
		uintptr(sw.hwnd),
		uintptr(unsafe.Pointer(mustUTF16Ptr("卸载清理将关闭登录自启、删除本应用保存在 Windows 凭据管理器中的令牌并退出程序（不会修改其他程序的凭据或系统剪贴板历史）。\n\n是否继续？"))),
		uintptr(unsafe.Pointer(mustUTF16Ptr("卸载清理确认"))),
		mbYesNo|mbIconWarning,
	)
	if r1 != idYes {
		return
	}
	r2, _, _ := procMessageBoxW.Call(
		uintptr(sw.hwnd),
		uintptr(unsafe.Pointer(mustUTF16Ptr("是否同时删除本地配置文件、状态文件和日志目录（%LOCALAPPDATA%\\ClipboardSync）？"))),
		uintptr(unsafe.Pointer(mustUTF16Ptr("清除本地数据"))),
		mbYesNoCancel|mbIconQuest,
	)
	if r2 == idCancel {
		return
	}
	clearLocal := r2 == idYes
	if sw.host.callbacks.OnUninstallCleanup != nil {
		if err := sw.host.callbacks.OnUninstallCleanup(clearLocal); err != nil {
			sw.showWarning("清理出现告警", err.Error())
		}
	}
	procMessageBoxW.Call(
		uintptr(sw.hwnd),
		uintptr(unsafe.Pointer(mustUTF16Ptr("已完成卸载清理，程序即将退出。随后可直接删除 clipboard-sync.exe。"))),
		uintptr(unsafe.Pointer(mustUTF16Ptr("清理完成"))),
		mbOK|mbIconInfo,
	)
	sw.host.Quit()
}

func (sw *settingsWindow) showWarning(title, msg string) {
	procMessageBoxW.Call(
		uintptr(sw.hwnd),
		uintptr(unsafe.Pointer(mustUTF16Ptr(msg))),
		uintptr(unsafe.Pointer(mustUTF16Ptr(title))),
		mbOK|mbIconWarning,
	)
}

func setCheck(hwnd windows.HWND, checked bool) {
	v := uintptr(bstUnchecked)
	if checked {
		v = bstChecked
	}
	procSendMessageW.Call(uintptr(hwnd), bmSetCheck, v, 0)
}

func getCheck(hwnd windows.HWND) bool {
	r1, _, _ := procSendMessageW.Call(uintptr(hwnd), bmGetCheck, 0, 0)
	return r1 == bstChecked
}

func settingsWndProc(hwnd windows.HWND, msg uint32, wParam, lParam uintptr) uintptr {
	sw := activeSettingsWnd
	switch msg {
	case wmClose:
		if sw != nil {
			sw.Hide()
		}
		return 0

	case wmCtlColorStatic:
		if sw != nil && sw.bgBrush != 0 {
			procSetBkMode.Call(wParam, 1) // TRANSPARENT
			return uintptr(sw.bgBrush)
		}

	case wmCommand:
		if sw == nil {
			break
		}
		ctrlID := loword(wParam)
		code := hiword(wParam)
		switch ctrlID {
		case ctrlEditServerURL:
			if code == enChange {
				sw.refreshTokenCueBanner()
			}
		case ctrlBtnCaptureHK:
			if code == bnClicked {
				if sw.capturingHK {
					sw.stopCaptureMode()
				} else {
					sw.capturingHK = true
					setWindowText(sw.btnCaptureHK, "请按组合键...")
					procSetFocus.Call(uintptr(sw.editHotkey))
				}
				return 0
			}
		case ctrlBtnTest:
			if code == bnClicked {
				sw.handleTestClick()
				return 0
			}
		case ctrlBtnSave:
			if code == bnClicked {
				sw.handleSaveClick()
				return 0
			}
		case ctrlBtnCancel:
			if code == bnClicked {
				sw.Hide()
				return 0
			}
		case ctrlBtnUninstall:
			if code == bnClicked {
				sw.handleUninstallClick()
				return 0
			}
		}
	}
	r, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(msg), wParam, lParam)
	return r
}

func hotkeyEditSubclassProc(hwnd windows.HWND, msg uint32, wParam, lParam uintptr) uintptr {
	sw := activeSettingsWnd
	if sw != nil && sw.capturingHK && (msg == wmKeyDown || msg == wmSysKeyDown) {
		vk := uint32(wParam)
		if vk == vkEscape {
			sw.stopCaptureMode()
			return 0
		}
		// Ignore standalone modifier presses until main key arrives.
		if vk == vkShift || vk == vkControl || vk == vkMenu || vk == vkLWin || vk == vkRWin ||
			vk == 0xA0 || vk == 0xA1 || vk == 0xA2 || vk == 0xA3 || vk == 0xA4 || vk == 0xA5 {
			return 0
		}
		var mods uint32
		if isKeyDown(vkControl) {
			mods |= config.ModControl
		}
		if isKeyDown(vkMenu) {
			mods |= config.ModAlt
		}
		if isKeyDown(vkShift) {
			mods |= config.ModShift
		}
		if isKeyDown(vkLWin) || isKeyDown(vkRWin) {
			mods |= config.ModWin
		}
		if formatted, err := config.FormatHotkey(mods, vk); err == nil {
			setWindowText(sw.editHotkey, formatted)
			sw.stopCaptureMode()
		}
		return 0
	}
	if sw != nil && sw.origEditHKProc != 0 {
		r, _, _ := procCallWindowProcW.Call(sw.origEditHKProc, uintptr(hwnd), uintptr(msg), wParam, lParam)
		return r
	}
	r, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(msg), wParam, lParam)
	return r
}

func isKeyDown(vk int) bool {
	r, _, _ := procGetKeyState.Call(uintptr(vk))
	return (uint16(r) & 0x8000) != 0
}
