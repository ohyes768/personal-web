package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
)

// State persists only the minimal deduplication state needed across restarts:
// the server identifier and the last successfully written message ID.
type State struct {
	ServerID      string `json:"server_id"`
	LastWrittenID string `json:"last_written_id"`
}

// IsValidHexID32 reports whether id is a 32-character lowercase hexadecimal string.
func IsValidHexID32(id string) bool {
	if len(id) != 32 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// LoadState loads state.json for the given canonical serverURL.
// If state.json does not exist or belongs to a different server, an empty State is returned.
func (s *Store) LoadState(serverURL string) (State, error) {
	data, err := os.ReadFile(s.StatePath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return State{}, nil
		}
		return State{}, fmt.Errorf("read state: %w", err)
	}
	var st State
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&st); err != nil {
		return State{}, fmt.Errorf("parse state: %w", err)
	}
	if st.LastWrittenID != "" && !IsValidHexID32(st.LastWrittenID) {
		return State{}, fmt.Errorf("invalid last_written_id in state")
	}
	if serverURL != "" && st.ServerID != serverURL {
		return State{}, nil
	}
	return st, nil
}

// SaveState atomically persists state.json.
func (s *Store) SaveState(st State) error {
	if st.LastWrittenID != "" && !IsValidHexID32(st.LastWrittenID) {
		return fmt.Errorf("invalid last_written_id")
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal state: %w", err)
	}
	data = append(data, '\n')
	return writeFileAtomic(s.StatePath(), data, 0o600)
}

// ClearState deletes state.json if present.
func (s *Store) ClearState() error {
	if err := os.Remove(s.StatePath()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove state: %w", err)
	}
	return nil
}
