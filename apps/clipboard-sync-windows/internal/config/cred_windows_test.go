//go:build windows

package config

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"testing"
)

func TestWindowsCredentialStoreRoundTrip(t *testing.T) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	prefix := "ClipboardSyncTest-" + hex.EncodeToString(b[:]) + ":"
	store := NewWindowsCredentialStore(prefix)
	t.Cleanup(func() {
		_ = store.DeleteAll()
	})

	url1 := "https://clip1.test.local:9443"
	url2 := "https://clip2.test.local"
	tok1 := "test_win_token_alpha_1234567890_ABCDEFGHIJKLMN"
	tok2 := "test_win_token_beta_0987654321_ZYXWVUTSRQPONML"

	if _, err := store.Get(url1); !errors.Is(err, ErrCredentialNotFound) {
		t.Fatalf("expected ErrCredentialNotFound before Set, got %v", err)
	}

	if err := store.Set(url1, tok1); err != nil {
		t.Fatalf("Set url1: %v", err)
	}
	if err := store.Set(url2, tok2); err != nil {
		t.Fatalf("Set url2: %v", err)
	}

	got1, err := store.Get(url1)
	if err != nil || got1 != tok1 {
		t.Fatalf("Get url1 = (%q, %v), want %q", got1, err, tok1)
	}
	got2, err := store.Get(url2)
	if err != nil || got2 != tok2 {
		t.Fatalf("Get url2 = (%q, %v), want %q", got2, err, tok2)
	}

	// Delete one, verify other survives.
	if err := store.Delete(url1); err != nil {
		t.Fatalf("Delete url1: %v", err)
	}
	if _, err := store.Get(url1); !errors.Is(err, ErrCredentialNotFound) {
		t.Fatalf("expected url1 deleted, got %v", err)
	}
	if got2, err := store.Get(url2); err != nil || got2 != tok2 {
		t.Fatalf("url2 should survive Delete(url1): (%q, %v)", got2, err)
	}

	// DeleteAll clears remaining entries under this prefix.
	if err := store.DeleteAll(); err != nil {
		t.Fatalf("DeleteAll: %v", err)
	}
	if _, err := store.Get(url2); !errors.Is(err, ErrCredentialNotFound) {
		t.Fatalf("expected url2 deleted by DeleteAll, got %v", err)
	}
}
