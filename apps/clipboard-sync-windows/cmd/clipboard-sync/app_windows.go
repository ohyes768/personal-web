//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"

	"clipboard-sync-windows/internal/api"
	"clipboard-sync-windows/internal/clipboard"
	"clipboard-sync-windows/internal/config"
	"clipboard-sync-windows/internal/desktop"
	csync "clipboard-sync-windows/internal/sync"
)

// App coordinates configuration, credentials, NAS API client, sync engine, and Win32 desktop UI.
type App struct {
	mu sync.Mutex

	store     *config.Store
	creds     config.CredentialStore
	autostart *desktop.AutostartManager
	exePath   string
	logger    *slog.Logger
	logCloser io.Closer

	cfg           config.Config
	hasSavedToken bool
	lastConnText  string
	lastAuthText  string

	host   *desktop.Host
	engine *csync.Engine
}

func newApp(store *config.Store, creds config.CredentialStore, autostart *desktop.AutostartManager, exePath string) (*App, error) {
	logger, logCloser, err := config.NewSanitizedLogger(store.LogPath(), slog.LevelInfo)
	if err != nil {
		return nil, fmt.Errorf("init rotating logger: %w", err)
	}

	app := &App{
		store:        store,
		creds:        creds,
		autostart:    autostart,
		exePath:      exePath,
		logger:       logger,
		logCloser:    logCloser,
		lastConnText: "未测试",
		lastAuthText: "未测试",
	}

	cfg, _, err := store.LoadConfig()
	if err != nil {
		logger.Warn("load config failed, using defaults", slog.String("err", err.Error()))
		cfg = config.DefaultConfig()
	}
	app.cfg = cfg

	host := desktop.NewHost(desktop.Callbacks{
		OnReady:            app.onHostReady,
		OnHotkeySend:       app.onHotkeySend,
		OnManualSend:       app.onManualSend,
		OnManualReceive:    app.onManualReceive,
		OnToggleAutoRecv:   app.onToggleAutoReceive,
		OnSessionActive:    app.onSessionActive,
		OnSystemSuspend:    app.onSystemSuspend,
		OnSystemResume:     app.onSystemResume,
		OnNetworkRecovered: app.onNetworkRecovered,
		OnGetSettingsData:  app.getSettingsData,
		OnTestConnection:   app.testConnectionAsync,
		OnSaveSettings:     app.saveSettings,
		OnUninstallCleanup: app.uninstallCleanup,
		OnOpenLogsDir:      app.openLogsDir,
		OnShutdown:         app.onHostShutdown,
	})
	app.host = host
	app.engine = csync.NewEngine(csync.Options{
		Clipboard:  host.Clipboard(),
		StateStore: store,
		Logger:     logger,
		Observer:   app,
	})
	return app, nil
}

func (a *App) Run() error {
	defer func() {
		if a.logCloser != nil {
			_ = a.logCloser.Close()
		}
	}()
	return a.host.Run()
}

// OnStatusChange implements csync.Observer.
func (a *App) OnStatusChange(st csync.StatusSnapshot) {
	a.mu.Lock()
	switch {
	case !st.Configured:
		a.lastConnText = "未配置"
		a.lastAuthText = "未配置"
	case st.AuthSuspended:
		a.lastConnText = "HTTPS 已连通"
		a.lastAuthText = st.FaultMessage
	case st.FaultKind == api.ErrKindTLS:
		a.lastConnText = "TLS 证书校验失败"
	case st.FaultKind == api.ErrKindRedirect:
		a.lastConnText = "服务端发生重定向，请检查域名与反代配置"
	case st.FaultKind == api.ErrKindProtocol:
		a.lastConnText = "响应格式异常，请检查服务地址是否为 ClipboardSync 服务"
	case st.FaultKind != "":
		a.lastConnText = st.FaultMessage
	case st.Online:
		a.lastConnText = "在线"
		a.lastAuthText = "认证有效"
	}
	a.mu.Unlock()

	if a.host != nil {
		a.host.UpdateStatus(st)
	}
}

// OnNotify implements csync.Observer.
func (a *App) OnNotify(n csync.Notification) {
	if a.host != nil {
		a.host.Notify(n)
	}
}

func (a *App) onHostReady(host *desktop.Host) {
	a.mu.Lock()
	cfg := a.cfg
	a.mu.Unlock()

	// Register configured hotkey (gracefully degrade if occupied by another app).
	if spec, err := config.ParseHotkey(cfg.Hotkey); err == nil {
		if err := host.ApplyHotkey(spec); err != nil {
			a.logger.Warn("initial hotkey registration failed", slog.String("hotkey", spec.Canonical))
			host.Notify(csync.Notification{
				Kind:    csync.NotifyWarning,
				Title:   "快捷键冲突",
				Message: fmt.Sprintf("快捷键 %s 已被占用，请在设置中更换；仍可通过托盘菜单手动发送", spec.Canonical),
			})
		}
	}

	// Sync login autostart shortcut if enabled (handles moved executable automatically).
	if a.autostart != nil && a.exePath != "" {
		if err := a.autostart.Sync(cfg.StartAtLogin, a.exePath); err != nil {
			a.logger.Warn("sync login autostart failed", slog.String("err", err.Error()))
		}
	}

	// Load token from Windows Credential Manager and configure sync engine.
	var client csync.APIClient
	configured := false
	if cfg.ServerURL != "" {
		token, err := a.creds.Get(cfg.ServerURL)
		if err == nil && token != "" {
			if c, err := api.NewClient(api.ClientOptions{ServerURL: cfg.ServerURL, Token: token}); err == nil {
				client = c
				configured = true
				a.mu.Lock()
				a.hasSavedToken = true
				a.mu.Unlock()
			} else {
				a.logger.Warn("create api client failed", slog.String("err", err.Error()))
			}
		} else if err != nil && !errors.Is(err, config.ErrCredentialNotFound) {
			a.logger.Warn("load credential failed", slog.String("err", err.Error()))
		}
	}

	a.engine.Start(context.Background())
	a.engine.Reconfigure(client, cfg)
	if !configured {
		a.logger.Info("configuration incomplete, opening settings window")
		host.ShowSettings()
	} else {
		a.logger.Info("clipboard sync client started", slog.Bool("auto_receive", cfg.AutoReceive), slog.Int("poll_interval_seconds", cfg.PollIntervalSeconds))
	}
}

func (a *App) onHostShutdown() {
	a.logger.Info("clipboard sync client shutting down")
	if a.engine != nil {
		a.engine.Stop()
	}
}

func (a *App) onHotkeySend(initialSeq clipboard.Sequence) {
	a.engine.TriggerSend(&initialSeq)
}

func (a *App) onManualSend() {
	a.engine.TriggerSend(nil)
}

func (a *App) onManualReceive(expectedID string) {
	a.engine.TriggerManualReceive(expectedID)
}

func (a *App) onToggleAutoReceive(enabled bool) {
	a.mu.Lock()
	cfg := a.cfg
	cfg.AutoReceive = enabled
	a.cfg = cfg
	a.mu.Unlock()

	if err := a.store.SaveConfig(cfg); err != nil {
		a.logger.Warn("save auto_receive config failed", slog.String("err", err.Error()))
	}
	a.engine.SetAutoReceive(enabled)
}

func (a *App) onSessionActive(active bool) {
	a.engine.SetSessionActive(active)
}

func (a *App) onSystemSuspend() {
	a.engine.OnSystemSuspend()
}

func (a *App) onSystemResume() {
	a.engine.OnSystemResume()
}

func (a *App) onNetworkRecovered() {
	a.engine.OnNetworkRecovered()
}

func (a *App) getSettingsData() desktop.SettingsData {
	a.mu.Lock()
	defer a.mu.Unlock()
	return desktop.SettingsData{
		Config:        a.cfg,
		HasSavedToken: a.hasSavedToken,
		ConnStatus:    a.lastConnText,
		AuthStatus:    a.lastAuthText,
	}
}

func (a *App) testConnectionAsync(serverURL, tokenInput string, done func(desktop.TestResult)) {
	go func() {
		token := tokenInput
		if token == "" {
			a.mu.Lock()
			savedURL := a.cfg.ServerURL
			hasSaved := a.hasSavedToken
			a.mu.Unlock()
			if hasSaved && savedURL == serverURL {
				loaded, err := a.creds.Get(serverURL)
				if err == nil && loaded != "" {
					token = loaded
				}
			}
		}
		if token == "" {
			done(desktop.TestResult{
				ConnStatus: "未测试",
				AuthStatus: "请先输入电脑专用令牌",
				OK:         false,
			})
			return
		}

		res := runConnectionTest(serverURL, token, nil)
		done(res)
	}()
}

// runConnectionTest probes GET /api/v1/clipboard/latest without touching /health
// and reports connection status and authentication status separately.
func runConnectionTest(serverURL, token string, transport http.RoundTripper) desktop.TestResult {
	client, err := api.NewClient(api.ClientOptions{
		ServerURL: serverURL,
		Token:     token,
		Transport: transport,
	})
	if err != nil {
		return desktop.TestResult{
			ConnStatus: "客户端配置无效",
			AuthStatus: "未验证",
			OK:         false,
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), api.DefaultRequestTimeout)
	defer cancel()

	err = client.TestConnection(ctx)
	if err == nil {
		return desktop.TestResult{
			ConnStatus: "连接成功（HTTPS + 协议校验通过）",
			AuthStatus: "电脑令牌认证通过",
			OK:         true,
		}
	}

	var apiErr *api.APIError
	if !errors.As(err, &apiErr) {
		return desktop.TestResult{
			ConnStatus: "网络不可达或请求超时",
			AuthStatus: "未验证",
			OK:         false,
		}
	}

	switch apiErr.Kind {
	case api.ErrKindTLS:
		return desktop.TestResult{
			ConnStatus: "TLS 证书校验失败（不信任或域名不匹配）",
			AuthStatus: "未验证",
			OK:         false,
		}
	case api.ErrKindRedirect:
		return desktop.TestResult{
			ConnStatus: fmt.Sprintf("服务端重定向 (HTTP %d)，请检查服务地址", apiErr.StatusCode),
			AuthStatus: "未验证",
			OK:         false,
		}
	case api.ErrKindAuth:
		if apiErr.StatusCode == http.StatusForbidden {
			return desktop.TestResult{
				ConnStatus: "HTTPS 已连通",
				AuthStatus: "认证失败 (403)：可能是手机令牌，请改用电脑专用令牌",
				OK:         false,
			}
		}
		return desktop.TestResult{
			ConnStatus: "HTTPS 已连通",
			AuthStatus: "认证失败 (401)：电脑令牌无效或已过期",
			OK:         false,
		}
	case api.ErrKindRateLimited:
		return desktop.TestResult{
			ConnStatus: "HTTPS 已连通（触发限流 429）",
			AuthStatus: "请稍后重试",
			OK:         false,
		}
	case api.ErrKindProtocol, api.ErrKindNotFound:
		return desktop.TestResult{
			ConnStatus: fmt.Sprintf("服务地址异常或协议不匹配 (HTTP %d)", apiErr.StatusCode),
			AuthStatus: "未确认",
			OK:         false,
		}
	default:
		if apiErr.StatusCode > 0 {
			return desktop.TestResult{
				ConnStatus: fmt.Sprintf("服务端暂时不可用 (HTTP %d)", apiErr.StatusCode),
				AuthStatus: "未确认",
				OK:         false,
			}
		}
		return desktop.TestResult{
			ConnStatus: "无法连接到服务地址（网络不可达或超时）",
			AuthStatus: "未验证",
			OK:         false,
		}
	}
}

func (a *App) saveSettings(req desktop.SaveRequest) error {
	spec, err := config.ParseHotkey(req.Config.Hotkey)
	if err != nil {
		return fmt.Errorf("快捷键无效：%w", err)
	}

	a.mu.Lock()
	prevCfg := a.cfg
	a.mu.Unlock()

	// 1. Validate & register new hotkey BEFORE changing config/releasing old hotkey.
	if err := a.host.ApplyHotkey(spec); err != nil {
		return fmt.Errorf("快捷键 %s 已被其他程序占用，请更换后再保存（原快捷键保持不变）", spec.Canonical)
	}

	// 2. Resolve or persist Windows Credential Manager token (never stored in config.json).
	var token string
	if req.TokenChanged {
		if err := a.creds.Set(req.Config.ServerURL, req.TokenInput); err != nil {
			return fmt.Errorf("保存令牌到 Windows 凭据管理器失败：%w", err)
		}
		token = req.TokenInput
		// Remove old server credential if server_url changed to keep Credential Manager clean.
		if prevCfg.ServerURL != "" && prevCfg.ServerURL != req.Config.ServerURL {
			_ = a.creds.Delete(prevCfg.ServerURL)
		}
	} else {
		loaded, err := a.creds.Get(req.Config.ServerURL)
		if err != nil || loaded == "" {
			return fmt.Errorf("未找到该服务地址对应的令牌，请重新录入")
		}
		token = loaded
	}

	// 3. Persist sanitized config.json atomically.
	if err := a.store.SaveConfig(req.Config); err != nil {
		return fmt.Errorf("保存配置文件失败：%w", err)
	}

	// 4. Update login autostart shortcut.
	if a.autostart != nil && a.exePath != "" {
		if err := a.autostart.Sync(req.Config.StartAtLogin, a.exePath); err != nil {
			a.logger.Warn("sync autostart on save failed", slog.String("err", err.Error()))
		}
	}

	// 5. Reconfigure sync engine immediately.
	client, err := api.NewClient(api.ClientOptions{ServerURL: req.Config.ServerURL, Token: token})
	if err != nil {
		return fmt.Errorf("初始化 API 客户端失败：%w", err)
	}

	a.mu.Lock()
	a.cfg = req.Config
	a.hasSavedToken = true
	a.lastConnText = "已保存，正在连接..."
	a.lastAuthText = "等待验证"
	a.mu.Unlock()

	a.engine.Reconfigure(client, req.Config)
	a.logger.Info("settings saved",
		slog.Bool("auto_receive", req.Config.AutoReceive),
		slog.Int("poll_interval_seconds", req.Config.PollIntervalSeconds),
		slog.Bool("start_at_login", req.Config.StartAtLogin),
		slog.Bool("server_changed", prevCfg.ServerURL != req.Config.ServerURL),
	)
	return nil
}

func (a *App) uninstallCleanup(clearLocalData bool) error {
	// Stop engine first so no background goroutine writes state.json or logs during cleanup.
	if a.engine != nil {
		a.engine.Stop()
	}
	if a.logCloser != nil {
		_ = a.logCloser.Close()
		a.logCloser = nil
	}
	return performUninstallCleanup(a.store, a.creds, a.autostart, clearLocalData)
}

func (a *App) openLogsDir() {
	if a.store != nil {
		desktop.OpenDirectory(a.store.Dir())
	}
}

// performUninstallCleanup disables login autostart, removes ONLY this app's Credential Manager
// entries, and optionally removes %LOCALAPPDATA%\ClipboardSync. Never touches the system clipboard.
func performUninstallCleanup(store *config.Store, creds config.CredentialStore, autostart *desktop.AutostartManager, clearLocalData bool) error {
	var errs []string
	if autostart != nil {
		if err := autostart.Disable(); err != nil {
			errs = append(errs, fmt.Sprintf("移除自启快捷方式失败: %v", err))
		}
	}
	if creds != nil {
		if err := creds.DeleteAll(); err != nil {
			errs = append(errs, fmt.Sprintf("清理 Windows 凭据失败: %v", err))
		}
	}
	if clearLocalData && store != nil {
		if err := store.ClearLocalData(); err != nil {
			errs = append(errs, fmt.Sprintf("清理本地数据目录失败: %v", err))
		}
	}
	if len(errs) > 0 {
		return errors.New(strings.Join(errs, "；"))
	}
	return nil
}

func resolveExecutablePath() string {
	p, err := os.Executable()
	if err != nil {
		return ""
	}
	return p
}
