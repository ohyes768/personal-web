//go:build windows

package main

import (
	"flag"
	"fmt"
	"os"

	"clipboard-sync-windows/internal/config"
	"clipboard-sync-windows/internal/desktop"
)

func main() {
	uninstall := flag.Bool("uninstall-cleanup", false, "Remove login autostart and ClipboardSync credentials, then exit")
	clearLocal := flag.Bool("clear-local-data", false, "Also delete %LOCALAPPDATA%\\ClipboardSync during --uninstall-cleanup")
	flag.Parse()

	store, err := config.NewStore("")
	if err != nil {
		os.Exit(1)
	}
	creds := config.NewWindowsCredentialStore("")
	autostart, _ := desktop.NewAutostartManager("")

	if *uninstall {
		if err := performUninstallCleanup(store, creds, autostart, *clearLocal); err != nil {
			fmt.Fprintln(os.Stderr, err.Error())
			os.Exit(1)
		}
		return
	}

	// Single-instance check: if another instance is already running, activate its Settings window and exit.
	lock, acquired, err := desktop.AcquireSingleInstance(desktop.SingleInstanceMutexName)
	if err != nil {
		os.Exit(1)
	}
	if !acquired {
		desktop.ActivateExistingInstance(desktop.HiddenWindowClassName)
		return
	}
	defer lock.Release()

	app, err := newApp(store, creds, autostart, resolveExecutablePath())
	if err != nil {
		os.Exit(1)
	}
	if err := app.Run(); err != nil {
		os.Exit(1)
	}
}
