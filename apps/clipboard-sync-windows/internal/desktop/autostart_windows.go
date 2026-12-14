//go:build windows

package desktop

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	shortcutFileName = "ClipboardSync.lnk"
	clsctxInproc     = 1
	coinitApartment  = 0x2
	stgmRead         = 0x00000000
	sFalse           = 1
	rpcEChangedMode  = 0x80010106
)

var (
	clsidShellLink = windows.GUID{
		Data1: 0x00021401,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}
	iidIShellLinkW = windows.GUID{
		Data1: 0x000214F9,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}
	iidIPersistFile = windows.GUID{
		Data1: 0x0000010B,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}
)

type comObject struct {
	vtbl *[32]uintptr
}

// AutostartManager manages the current-user Startup folder .lnk shortcut (no admin required).
type AutostartManager struct {
	startupDir string
}

// NewAutostartManager creates an AutostartManager. If startupDir is empty, it resolves the
// current user's Startup folder (%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup).
func NewAutostartManager(startupDir string) (*AutostartManager, error) {
	if strings.TrimSpace(startupDir) == "" {
		dir, err := defaultStartupDir()
		if err != nil {
			return nil, err
		}
		startupDir = dir
	}
	return &AutostartManager{startupDir: startupDir}, nil
}

func defaultStartupDir() (string, error) {
	appData := strings.TrimSpace(os.Getenv("APPDATA"))
	if appData == "" {
		var err error
		appData, err = os.UserConfigDir()
		if err != nil {
			return "", fmt.Errorf("resolve Startup folder: %w", err)
		}
	}
	return filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup"), nil
}

// ShortcutPath returns the full path of ClipboardSync.lnk inside the Startup directory.
func (a *AutostartManager) ShortcutPath() string {
	return filepath.Join(a.startupDir, shortcutFileName)
}

// Sync enables or disables login autostart. When enabled, if the executable has moved,
// the shortcut is recreated pointing to the new exePath.
func (a *AutostartManager) Sync(enabled bool, exePath string) error {
	if !enabled {
		return a.Disable()
	}
	absExe, err := filepath.Abs(exePath)
	if err != nil {
		return fmt.Errorf("resolve executable path: %w", err)
	}
	cur, exists, err := a.CurrentTarget()
	if err == nil && exists && sameWindowsPath(cur, absExe) {
		return nil
	}
	return a.Enable(absExe)
}

func sameWindowsPath(a, b string) bool {
	na := normalizeLongPath(a)
	nb := normalizeLongPath(b)
	return strings.EqualFold(filepath.Clean(na), filepath.Clean(nb))
}

func normalizeLongPath(p string) string {
	clean := filepath.Clean(p)
	inPtr, err := windows.UTF16PtrFromString(clean)
	if err != nil {
		return clean
	}
	buf := make([]uint16, 1024)
	n, err := windows.GetLongPathName(inPtr, &buf[0], uint32(len(buf)))
	if err != nil || n == 0 || int(n) >= len(buf) {
		return clean
	}
	return windows.UTF16ToString(buf[:n])
}

// Enable creates or replaces the Startup folder shortcut pointing to exePath.
func (a *AutostartManager) Enable(exePath string) error {
	absExe, err := filepath.Abs(exePath)
	if err != nil {
		return fmt.Errorf("resolve executable path: %w", err)
	}
	if err := os.MkdirAll(a.startupDir, 0o755); err != nil {
		return fmt.Errorf("create startup dir: %w", err)
	}

	return withCOM(func() error {
		shellLink, err := createShellLink()
		if err != nil {
			return err
		}
		defer comRelease(shellLink)

		exePtr, err := windows.UTF16PtrFromString(absExe)
		if err != nil {
			return err
		}
		// IShellLinkW::SetPath is vtable index 20.
		if hr, _, _ := syscall.SyscallN(shellLink.vtbl[20], uintptr(unsafe.Pointer(shellLink)), uintptr(unsafe.Pointer(exePtr))); int32(hr) < 0 {
			return fmt.Errorf("IShellLinkW.SetPath failed: 0x%X", uint32(hr))
		}

		workDirPtr, err := windows.UTF16PtrFromString(filepath.Dir(absExe))
		if err != nil {
			return err
		}
		// IShellLinkW::SetWorkingDirectory is vtable index 9.
		if hr, _, _ := syscall.SyscallN(shellLink.vtbl[9], uintptr(unsafe.Pointer(shellLink)), uintptr(unsafe.Pointer(workDirPtr))); int32(hr) < 0 {
			return fmt.Errorf("IShellLinkW.SetWorkingDirectory failed: 0x%X", uint32(hr))
		}

		descPtr, err := windows.UTF16PtrFromString("ClipboardSync Windows Client")
		if err != nil {
			return err
		}
		// IShellLinkW::SetDescription is vtable index 7.
		if hr, _, _ := syscall.SyscallN(shellLink.vtbl[7], uintptr(unsafe.Pointer(shellLink)), uintptr(unsafe.Pointer(descPtr))); int32(hr) < 0 {
			return fmt.Errorf("IShellLinkW.SetDescription failed: 0x%X", uint32(hr))
		}

		persistFile, err := queryPersistFile(shellLink)
		if err != nil {
			return err
		}
		defer comRelease(persistFile)

		lnkPtr, err := windows.UTF16PtrFromString(a.ShortcutPath())
		if err != nil {
			return err
		}
		// IPersistFile::Save(pszFileName, fRemember=TRUE) is vtable index 6.
		if hr, _, _ := syscall.SyscallN(persistFile.vtbl[6], uintptr(unsafe.Pointer(persistFile)), uintptr(unsafe.Pointer(lnkPtr)), 1); int32(hr) < 0 {
			return fmt.Errorf("IPersistFile.Save failed: 0x%X", uint32(hr))
		}
		return nil
	})
}

// CurrentTarget reads the target path stored in ClipboardSync.lnk, if it exists.
func (a *AutostartManager) CurrentTarget() (string, bool, error) {
	lnkPath := a.ShortcutPath()
	if _, err := os.Stat(lnkPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, err
	}

	var target string
	err := withCOM(func() error {
		shellLink, err := createShellLink()
		if err != nil {
			return err
		}
		defer comRelease(shellLink)

		persistFile, err := queryPersistFile(shellLink)
		if err != nil {
			return err
		}
		defer comRelease(persistFile)

		lnkPtr, err := windows.UTF16PtrFromString(lnkPath)
		if err != nil {
			return err
		}
		// IPersistFile::Load(pszFileName, dwMode) is vtable index 5.
		if hr, _, _ := syscall.SyscallN(persistFile.vtbl[5], uintptr(unsafe.Pointer(persistFile)), uintptr(unsafe.Pointer(lnkPtr)), stgmRead); int32(hr) < 0 {
			return fmt.Errorf("IPersistFile.Load failed: 0x%X", uint32(hr))
		}

		buf := make([]uint16, 1024)
		// IShellLinkW::GetPath(pszFile, cch, pfd=NULL, fFlags=0) is vtable index 3.
		if hr, _, _ := syscall.SyscallN(
			shellLink.vtbl[3],
			uintptr(unsafe.Pointer(shellLink)),
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(len(buf)),
			0,
			0,
		); int32(hr) < 0 {
			return fmt.Errorf("IShellLinkW.GetPath failed: 0x%X", uint32(hr))
		}
		target = windows.UTF16ToString(buf)
		return nil
	})
	if err != nil {
		return "", true, err
	}
	return target, true, nil
}

// Disable removes the Startup folder shortcut if present.
func (a *AutostartManager) Disable() error {
	if err := os.Remove(a.ShortcutPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove startup shortcut: %w", err)
	}
	return nil
}

func withCOM(fn func() error) error {
	// Run COM calls on a dedicated OS-locked goroutine so apartment state never clashes
	// with caller goroutines.
	errCh := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()

		hr, _, _ := procCoInitializeEx.Call(0, coinitApartment)
		needUninit := hr == 0 || hr == sFalse
		if int32(hr) < 0 && uint32(hr) != rpcEChangedMode {
			errCh <- fmt.Errorf("CoInitializeEx failed: 0x%X", uint32(hr))
			return
		}
		if needUninit {
			defer procCoUninitialize.Call()
		}
		errCh <- fn()
	}()
	return <-errCh
}

func createShellLink() (*comObject, error) {
	var obj *comObject
	hr, _, _ := procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidShellLink)),
		0,
		clsctxInproc,
		uintptr(unsafe.Pointer(&iidIShellLinkW)),
		uintptr(unsafe.Pointer(&obj)),
	)
	if int32(hr) < 0 || obj == nil {
		return nil, fmt.Errorf("CoCreateInstance(IShellLinkW) failed: 0x%X", uint32(hr))
	}
	return obj, nil
}

func queryPersistFile(shellLink *comObject) (*comObject, error) {
	var pf *comObject
	// IUnknown::QueryInterface is vtable index 0.
	hr, _, _ := syscall.SyscallN(
		shellLink.vtbl[0],
		uintptr(unsafe.Pointer(shellLink)),
		uintptr(unsafe.Pointer(&iidIPersistFile)),
		uintptr(unsafe.Pointer(&pf)),
	)
	if int32(hr) < 0 || pf == nil {
		return nil, fmt.Errorf("QueryInterface(IPersistFile) failed: 0x%X", uint32(hr))
	}
	return pf, nil
}

func comRelease(obj *comObject) {
	if obj == nil || obj.vtbl == nil {
		return
	}
	// IUnknown::Release is vtable index 2.
	_, _, _ = syscall.SyscallN(obj.vtbl[2], uintptr(unsafe.Pointer(obj)))
}
