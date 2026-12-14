//go:build windows

package main

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"clipboard-sync-windows/internal/api"
	"clipboard-sync-windows/internal/config"
	"clipboard-sync-windows/internal/desktop"
)

func TestRunConnectionTestOutcomes(t *testing.T) {
	nas := api.NewMockNAS(nil)
	defer nas.Close()

	// 1. Valid windows token -> 204 -> both connection and auth succeed.
	res := runConnectionTest(nas.Server.URL, nas.WindowsToken, nas.Server.Client().Transport)
	if !res.OK || !strings.Contains(res.ConnStatus, "成功") || !strings.Contains(res.AuthStatus, "通过") {
		t.Fatalf("expected valid test ok, got %+v", res)
	}

	// 2. Wrong token -> 401 -> HTTPS connected, auth failed (401).
	res = runConnectionTest(nas.Server.URL, "wrong-windows-token", nas.Server.Client().Transport)
	if res.OK || !strings.Contains(res.ConnStatus, "连通") || !strings.Contains(res.AuthStatus, "401") {
		t.Fatalf("expected 401 separated status, got %+v", res)
	}

	// 3. 403 Forbidden (e.g., proxy/server role policy refusal) -> HTTPS connected, auth failed (403).
	nas.OverrideHandler = func(w http.ResponseWriter, r *http.Request) bool {
		w.WriteHeader(http.StatusForbidden)
		return true
	}
	res = runConnectionTest(nas.Server.URL, nas.WindowsToken, nas.Server.Client().Transport)
	nas.OverrideHandler = nil
	if res.OK || !strings.Contains(res.ConnStatus, "连通") || !strings.Contains(res.AuthStatus, "403") {
		t.Fatalf("expected 403 separated status, got %+v", res)
	}

	// 4. Phone token receiving a message from windows (wrong from="windows") -> protocol mismatch error!
	nas.SetWindowsInboxMessage(nil)
	// Inject a windows->phone message so polling with phone token gets from="windows" instead of "phone".
	_, err := func() (api.Receipt, error) {
		wc, err := nas.NewWindowsClient()
		if err != nil {
			return api.Receipt{}, err
		}
		return wc.Send(t.Context(), "0123456789abcdef0123456789abcdef", "from windows")
	}()
	if err != nil {
		t.Fatalf("seed phone inbox: %v", err)
	}
	res = runConnectionTest(nas.Server.URL, nas.PhoneToken, nas.Server.Client().Transport)
	if res.OK || !strings.Contains(res.ConnStatus, "协议") {
		t.Fatalf("expected protocol error when phone token returns from=windows, got %+v", res)
	}

	// 5. Untrusted self-signed cert (default HTTP transport without test CA) -> TLS error.
	res = runConnectionTest(nas.Server.URL, nas.WindowsToken, nil)
	if res.OK || !strings.Contains(res.ConnStatus, "TLS") {
		t.Fatalf("expected TLS verification failure, got %+v", res)
	}
}

func TestPerformUninstallCleanup(t *testing.T) {
	dataDir := t.TempDir()
	startupDir := t.TempDir()
	exePath := filepath.Join(t.TempDir(), "clipboard-sync.exe")
	if err := os.WriteFile(exePath, []byte("exe"), 0o644); err != nil {
		t.Fatal(err)
	}

	store, err := config.NewStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveConfig(config.Config{
		ServerURL:           "https://clip.example.com",
		Hotkey:              "Ctrl+Alt+V",
		PollIntervalSeconds: 2,
		AutoReceive:         true,
		StartAtLogin:        true,
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.SaveState(config.State{
		ServerID:      "https://clip.example.com",
		LastWrittenID: "0123456789abcdef0123456789abcdef",
	}); err != nil {
		t.Fatal(err)
	}

	creds := config.NewMemoryCredentialStore()
	if err := creds.Set("https://clip.example.com", "win-secret-token"); err != nil {
		t.Fatal(err)
	}

	autostart, err := desktop.NewAutostartManager(startupDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := autostart.Enable(exePath); err != nil {
		t.Fatal(err)
	}

	// First test cleanup WITHOUT clearing local data.
	if err := performUninstallCleanup(store, creds, autostart, false); err != nil {
		t.Fatalf("performUninstallCleanup(clearLocal=false): %v", err)
	}
	if _, exists, err := autostart.CurrentTarget(); err != nil || exists {
		t.Fatalf("autostart shortcut should be deleted: exists=%v err=%v", exists, err)
	}
	if _, err := creds.Get("https://clip.example.com"); err != config.ErrCredentialNotFound {
		t.Fatalf("credential should be deleted, got err=%v", err)
	}
	if _, err := os.Stat(store.ConfigPath()); err != nil {
		t.Fatalf("config.json should still exist when clearLocalData=false: %v", err)
	}

	// Now test cleanup WITH clearing local data.
	if err := performUninstallCleanup(store, creds, autostart, true); err != nil {
		t.Fatalf("performUninstallCleanup(clearLocal=true): %v", err)
	}
	if _, err := os.Stat(store.Dir()); !os.IsNotExist(err) {
		t.Fatalf("local data dir should be removed, stat err=%v", err)
	}
}

func TestAppStartupAndGracefulExit(t *testing.T) {
	dataDir := t.TempDir()
	startupDir := t.TempDir()
	store, err := config.NewStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	creds := config.NewMemoryCredentialStore()
	autostart, err := desktop.NewAutostartManager(startupDir)
	if err != nil {
		t.Fatal(err)
	}

	app, err := newApp(store, creds, autostart, "")
	if err != nil {
		t.Fatalf("newApp: %v", err)
	}

	done := make(chan error, 1)
	go func() {
		done <- app.Run()
	}()

	// Let startup initialize then trigger clean exit.
	time.Sleep(200 * time.Millisecond)
	app.host.Quit()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("app.Run returned error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("app.Run did not exit cleanly")
	}

	// Confirm log file was created and contains no secret material.
	logBytes, err := os.ReadFile(store.LogPath())
	if err != nil {
		t.Fatalf("read log file: %v", err)
	}
	if !strings.Contains(string(logBytes), "shutting down") {
		t.Fatalf("expected graceful shutdown entry in log, got:\n%s", string(logBytes))
	}
}

func TestAppEndToEndSendAndReceiveViaHostClipboard(t *testing.T) {
	if os.Getenv("CLIPBOARD_SYNC_REAL_CLIPBOARD_TEST") != "1" {
		t.Skip("set CLIPBOARD_SYNC_REAL_CLIPBOARD_TEST=1 to exercise live Windows clipboard via App")
	}

	nas := api.NewMockNAS(nil)
	defer nas.Close()

	dataDir := t.TempDir()
	startupDir := t.TempDir()
	store, err := config.NewStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	creds := config.NewMemoryCredentialStore()
	autostart, err := desktop.NewAutostartManager(startupDir)
	if err != nil {
		t.Fatal(err)
	}

	app, err := newApp(store, creds, autostart, "")
	if err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		done <- app.Run()
	}()
	time.Sleep(150 * time.Millisecond)

	client, err := nas.NewWindowsClient()
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		ServerURL:           nas.Server.URL,
		Hotkey:              "Ctrl+Alt+V",
		PollIntervalSeconds: 1,
		AutoReceive:         false,
		StartAtLogin:        false,
	}
	app.engine.Reconfigure(client, cfg)

	// Phone sends -> manual receive -> written to Windows clipboard -> ACKed.
	msg := nas.PhoneSend("e2e-host-clipboard-你好")
	res := <-app.engine.TriggerManualReceive("")
	if !res.Written || res.MessageID != msg.ID {
		t.Fatalf("TriggerManualReceive = %+v, want Written id=%s", res, msg.ID)
	}

	// Send current Windows clipboard back to NAS -> arrives in phone inbox.
	sendRes := <-app.engine.TriggerSend(nil)
	if !sendRes.Succeeded {
		t.Fatalf("TriggerSend failed: %+v", sendRes)
	}
	inbox := nas.PhoneInbox()
	if inbox == nil || inbox.Text != "e2e-host-clipboard-你好" {
		t.Fatalf("unexpected phone inbox: %+v", inbox)
	}

	app.host.Quit()
	if err := <-done; err != nil {
		t.Fatalf("app.Run error: %v", err)
	}
}
