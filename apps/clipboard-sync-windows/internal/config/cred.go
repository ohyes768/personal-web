package config

import (
	"fmt"
	"sync"
)

const DefaultCredentialPrefix = "ClipboardSync:"

// CredentialStore persists Windows device tokens keyed by canonical HTTPS server origin.
type CredentialStore interface {
	Get(serverURL string) (string, error)
	Set(serverURL, token string) error
	Delete(serverURL string) error
	DeleteAll() error
}

// CredentialTargetName formats the Credential Manager target key for a server origin.
func CredentialTargetName(prefix, serverURL string) (string, error) {
	canonical, err := ValidateServerURL(serverURL)
	if err != nil {
		return "", err
	}
	if prefix == "" {
		prefix = DefaultCredentialPrefix
	}
	return prefix + canonical, nil
}

// MemoryCredentialStore is an in-memory CredentialStore implementation for unit tests.
type MemoryCredentialStore struct {
	mu     sync.RWMutex
	tokens map[string]string
}

// NewMemoryCredentialStore constructs an empty in-memory credential store.
func NewMemoryCredentialStore() *MemoryCredentialStore {
	return &MemoryCredentialStore{
		tokens: make(map[string]string),
	}
}

func (m *MemoryCredentialStore) Get(serverURL string) (string, error) {
	canonical, err := ValidateServerURL(serverURL)
	if err != nil {
		return "", err
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	tok, ok := m.tokens[canonical]
	if !ok {
		return "", ErrCredentialNotFound
	}
	return tok, nil
}

func (m *MemoryCredentialStore) Set(serverURL, token string) error {
	canonical, err := ValidateServerURL(serverURL)
	if err != nil {
		return err
	}
	if err := ValidateToken(token); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.tokens[canonical] = token
	return nil
}

func (m *MemoryCredentialStore) Delete(serverURL string) error {
	canonical, err := ValidateServerURL(serverURL)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.tokens, canonical)
	return nil
}

func (m *MemoryCredentialStore) DeleteAll() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	clear(m.tokens)
	return nil
}

// Count returns the number of stored tokens (test helper).
func (m *MemoryCredentialStore) Count() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.tokens)
}

// Has reports whether a token exists for serverURL without exposing the secret.
func HasCredential(store CredentialStore, serverURL string) bool {
	if store == nil || serverURL == "" {
		return false
	}
	tok, err := store.Get(serverURL)
	return err == nil && tok != ""
}

// NewDefaultCredentialStore returns the OS-backed credential store on Windows.
func NewDefaultCredentialStore() CredentialStore {
	return newOSCredentialStore(DefaultCredentialPrefix)
}

// DescribeCredentialError returns a sanitized error message safe for logs and UI.
func DescribeCredentialError(err error) string {
	if err == nil {
		return ""
	}
	return fmt.Sprintf("credential store error: %v", err)
}
