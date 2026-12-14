//go:build !windows

package config

func newOSCredentialStore(_ string) CredentialStore {
	return NewMemoryCredentialStore()
}
