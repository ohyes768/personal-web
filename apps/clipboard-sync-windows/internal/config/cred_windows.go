//go:build windows

package config

import (
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	credTypeGeneric          uint32 = 1
	credPersistLocalMachine  uint32 = 2
	winErrorNotFound                = windows.Errno(1168)
)

var (
	modAdvapi32       = windows.NewLazySystemDLL("advapi32.dll")
	procCredReadW     = modAdvapi32.NewProc("CredReadW")
	procCredWriteW    = modAdvapi32.NewProc("CredWriteW")
	procCredDeleteW   = modAdvapi32.NewProc("CredDeleteW")
	procCredEnumW     = modAdvapi32.NewProc("CredEnumerateW")
	procCredFree      = modAdvapi32.NewProc("CredFree")
)

type credentialW struct {
	Flags              uint32
	Type               uint32
	TargetName         *uint16
	Comment            *uint16
	LastWritten        windows.Filetime
	CredentialBlobSize uint32
	CredentialBlob     *byte
	Persist            uint32
	AttributeCount     uint32
	Attributes         uintptr
	TargetAlias        *uint16
	UserName           *uint16
}

// WindowsCredentialStore stores tokens in the current user's Windows Credential Manager
// under target names prefixed with Prefix (default "ClipboardSync:").
type WindowsCredentialStore struct {
	prefix string
}

// NewWindowsCredentialStore creates a Windows Credential Manager store with a custom prefix.
func NewWindowsCredentialStore(prefix string) *WindowsCredentialStore {
	if prefix == "" {
		prefix = DefaultCredentialPrefix
	}
	return &WindowsCredentialStore{prefix: prefix}
}

func newOSCredentialStore(prefix string) CredentialStore {
	return NewWindowsCredentialStore(prefix)
}

func (w *WindowsCredentialStore) Get(serverURL string) (string, error) {
	target, err := CredentialTargetName(w.prefix, serverURL)
	if err != nil {
		return "", err
	}
	targetPtr, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return "", fmt.Errorf("encode target: %w", err)
	}

	var cred *credentialW
	r1, _, callErr := procCredReadW.Call(
		uintptr(unsafe.Pointer(targetPtr)),
		uintptr(credTypeGeneric),
		0,
		uintptr(unsafe.Pointer(&cred)),
	)
	if r1 == 0 {
		if errors.Is(callErr, winErrorNotFound) {
			return "", ErrCredentialNotFound
		}
		return "", fmt.Errorf("CredReadW failed: %w", callErr)
	}
	defer procCredFree.Call(uintptr(unsafe.Pointer(cred)))

	if cred.CredentialBlob == nil || cred.CredentialBlobSize == 0 {
		return "", ErrCredentialNotFound
	}
	raw := unsafe.Slice(cred.CredentialBlob, cred.CredentialBlobSize)
	tok := decodeCredentialBlob(raw)
	if err := ValidateToken(tok); err != nil {
		return "", err
	}
	return tok, nil
}

func (w *WindowsCredentialStore) Set(serverURL, token string) error {
	target, err := CredentialTargetName(w.prefix, serverURL)
	if err != nil {
		return err
	}
	if err := ValidateToken(token); err != nil {
		return err
	}
	targetPtr, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return fmt.Errorf("encode target: %w", err)
	}
	userPtr, err := windows.UTF16PtrFromString("windows")
	if err != nil {
		return fmt.Errorf("encode user: %w", err)
	}
	commentPtr, err := windows.UTF16PtrFromString("ClipboardSync Windows client token")
	if err != nil {
		return fmt.Errorf("encode comment: %w", err)
	}

	blob := encodeCredentialBlob(token)
	var blobPtr *byte
	if len(blob) > 0 {
		blobPtr = &blob[0]
	}

	cred := credentialW{
		Type:               credTypeGeneric,
		TargetName:         targetPtr,
		Comment:            commentPtr,
		CredentialBlobSize: uint32(len(blob)),
		CredentialBlob:     blobPtr,
		Persist:            credPersistLocalMachine,
		UserName:           userPtr,
	}

	r1, _, callErr := procCredWriteW.Call(uintptr(unsafe.Pointer(&cred)), 0)
	// Best-effort clear temporary secret bytes in memory.
	for i := range blob {
		blob[i] = 0
	}
	if r1 == 0 {
		return fmt.Errorf("CredWriteW failed: %w", callErr)
	}
	return nil
}

func (w *WindowsCredentialStore) Delete(serverURL string) error {
	target, err := CredentialTargetName(w.prefix, serverURL)
	if err != nil {
		return err
	}
	return deleteCredentialTarget(target)
}

// DeleteAll removes only credentials created by this application (matching w.prefix + "*").
func (w *WindowsCredentialStore) DeleteAll() error {
	filter := w.prefix + "*"
	filterPtr, err := windows.UTF16PtrFromString(filter)
	if err != nil {
		return fmt.Errorf("encode filter: %w", err)
	}

	var count uint32
	var creds **credentialW
	r1, _, callErr := procCredEnumW.Call(
		uintptr(unsafe.Pointer(filterPtr)),
		0,
		uintptr(unsafe.Pointer(&count)),
		uintptr(unsafe.Pointer(&creds)),
	)
	if r1 == 0 {
		if errors.Is(callErr, winErrorNotFound) {
			return nil
		}
		return fmt.Errorf("CredEnumerateW failed: %w", callErr)
	}
	defer procCredFree.Call(uintptr(unsafe.Pointer(creds)))

	list := unsafe.Slice(creds, count)
	var targets []string
	for _, c := range list {
		if c == nil || c.Type != credTypeGeneric || c.TargetName == nil {
			continue
		}
		name := windows.UTF16PtrToString(c.TargetName)
		if strings.HasPrefix(name, w.prefix) {
			targets = append(targets, name)
		}
	}

	var errs []error
	for _, target := range targets {
		if err := deleteCredentialTarget(target); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func deleteCredentialTarget(target string) error {
	targetPtr, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return fmt.Errorf("encode target: %w", err)
	}
	r1, _, callErr := procCredDeleteW.Call(
		uintptr(unsafe.Pointer(targetPtr)),
		uintptr(credTypeGeneric),
		0,
	)
	if r1 == 0 && !errors.Is(callErr, winErrorNotFound) {
		return fmt.Errorf("CredDeleteW failed: %w", callErr)
	}
	return nil
}

func encodeCredentialBlob(s string) []byte {
	u16 := utf16.Encode([]rune(s))
	buf := make([]byte, len(u16)*2)
	for i, v := range u16 {
		binary.LittleEndian.PutUint16(buf[i*2:], v)
	}
	return buf
}

func decodeCredentialBlob(raw []byte) string {
	if len(raw)%2 == 0 {
		u16 := make([]uint16, len(raw)/2)
		for i := range u16 {
			u16[i] = binary.LittleEndian.Uint16(raw[i*2:])
		}
		// Strip trailing NUL if present.
		for len(u16) > 0 && u16[len(u16)-1] == 0 {
			u16 = u16[:len(u16)-1]
		}
		return string(utf16.Decode(u16))
	}
	return string(raw)
}
