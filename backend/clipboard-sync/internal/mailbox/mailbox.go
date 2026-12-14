package mailbox

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
	"time"
)

// Device identifies one of the two endpoints sharing the relay.
type Device string

const (
	DevicePhone   Device = "phone"
	DeviceWindows Device = "windows"
)

// Valid reports whether d is a supported device identity.
func (d Device) Valid() bool {
	return d == DevicePhone || d == DeviceWindows
}

// Other returns the peer device for d.
func (d Device) Other() Device {
	switch d {
	case DevicePhone:
		return DeviceWindows
	case DeviceWindows:
		return DevicePhone
	default:
		return ""
	}
}

// Receipt is the metadata returned on POST /api/v1/clipboard.
type Receipt struct {
	ID        string
	CreatedAt time.Time
	ExpiresAt time.Time
}

// Message is a snapshot of a single inbox item.
type Message struct {
	ID        string
	From      Device
	Text      string
	CreatedAt time.Time
	ExpiresAt time.Time
}

// Options configures a Mailbox instance.
type Options struct {
	MessageTTL      time.Duration
	DedupTTL        time.Duration
	DedupMaxEntries int
	Now             func() time.Time
	NewID           func() (string, error)
}

type dedupEntry struct {
	requestID string
	receipt   Receipt
	expiresAt time.Time
}

type dedupCache struct {
	maxEntries int
	byKey      map[string]dedupEntry
	order      []string
}

func newDedupCache(maxEntries int) *dedupCache {
	return &dedupCache{
		maxEntries: maxEntries,
		byKey:      make(map[string]dedupEntry),
	}
}

func (c *dedupCache) pruneExpired(now time.Time) {
	if len(c.order) == 0 {
		return
	}
	kept := c.order[:0]
	for _, key := range c.order {
		entry, ok := c.byKey[key]
		if !ok {
			continue
		}
		if !now.Before(entry.expiresAt) {
			delete(c.byKey, key)
			continue
		}
		kept = append(kept, key)
	}
	// Clear trailing references for GC.
	for i := len(kept); i < len(c.order); i++ {
		c.order[i] = ""
	}
	c.order = kept
}

func (c *dedupCache) get(requestID string, now time.Time) (Receipt, bool) {
	entry, ok := c.byKey[requestID]
	if !ok {
		return Receipt{}, false
	}
	if !now.Before(entry.expiresAt) {
		delete(c.byKey, requestID)
		return Receipt{}, false
	}
	return entry.receipt, true
}

func (c *dedupCache) put(requestID string, receipt Receipt, expiresAt time.Time, now time.Time) {
	c.pruneExpired(now)
	if _, exists := c.byKey[requestID]; exists {
		return
	}
	for len(c.byKey) >= c.maxEntries && len(c.order) > 0 {
		oldest := c.order[0]
		c.order[0] = ""
		c.order = c.order[1:]
		delete(c.byKey, oldest)
	}
	c.byKey[requestID] = dedupEntry{
		requestID: requestID,
		receipt:   receipt,
		expiresAt: expiresAt,
	}
	c.order = append(c.order, requestID)
}

// Mailbox stores one latest message per recipient device in memory.
type Mailbox struct {
	mu         sync.Mutex
	messageTTL time.Duration
	dedupTTL   time.Duration
	now        func() time.Time
	newID      func() (string, error)

	slots map[Device]*Message
	dedup map[Device]*dedupCache
}

// New constructs a Mailbox with sensible defaults for omitted options.
func New(opts Options) *Mailbox {
	if opts.MessageTTL <= 0 {
		opts.MessageTTL = 5 * time.Minute
	}
	if opts.DedupTTL <= 0 {
		opts.DedupTTL = 10 * time.Minute
	}
	if opts.DedupMaxEntries <= 0 {
		opts.DedupMaxEntries = 512
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.NewID == nil {
		opts.NewID = generateRandomID128
	}
	return &Mailbox{
		messageTTL: opts.MessageTTL,
		dedupTTL:   opts.DedupTTL,
		now:        opts.Now,
		newID:      opts.NewID,
		slots: map[Device]*Message{
			DevicePhone:   nil,
			DeviceWindows: nil,
		},
		dedup: map[Device]*dedupCache{
			DevicePhone:   newDedupCache(opts.DedupMaxEntries),
			DeviceWindows: newDedupCache(opts.DedupMaxEntries),
		},
	}
}

func generateRandomID128() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("generate message id: %w", err)
	}
	return hex.EncodeToString(b[:]), nil
}

// Put writes text into sender.Other()'s inbox unless (sender, requestID) hits the
// deduplication cache. It returns (receipt, created, err) where created is true on a
// fresh write and false on a deduplicated retry.
func (m *Mailbox) Put(sender Device, requestID, text string) (Receipt, bool, error) {
	if !sender.Valid() {
		return Receipt{}, false, errors.New("invalid sender device")
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.now().UTC()
	cache := m.dedup[sender]
	cache.pruneExpired(now)

	if receipt, hit := cache.get(requestID, now); hit {
		return receipt, false, nil
	}

	id, err := m.newID()
	if err != nil {
		return Receipt{}, false, err
	}

	expiresAt := now.Add(m.messageTTL)
	msg := &Message{
		ID:        id,
		From:      sender,
		Text:      text,
		CreatedAt: now,
		ExpiresAt: expiresAt,
	}
	m.slots[sender.Other()] = msg

	receipt := Receipt{
		ID:        id,
		CreatedAt: now,
		ExpiresAt: expiresAt,
	}
	cache.put(requestID, receipt, now.Add(m.dedupTTL), now)
	return receipt, true, nil
}

// Latest returns a snapshot of recipient's current unexpired message without deleting
// it or extending its TTL.
func (m *Mailbox) Latest(recipient Device) (Message, bool) {
	if !recipient.Valid() {
		return Message{}, false
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.now().UTC()
	msg := m.slots[recipient]
	if msg == nil {
		return Message{}, false
	}
	if !now.Before(msg.ExpiresAt) {
		m.slots[recipient] = nil
		return Message{}, false
	}
	return *msg, true
}

// Ack deletes recipient's current message only if it is unexpired and matches id.
// It returns true if a matching message was deleted.
func (m *Mailbox) Ack(recipient Device, id string) bool {
	if !recipient.Valid() {
		return false
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.now().UTC()
	msg := m.slots[recipient]
	if msg == nil {
		return false
	}
	if !now.Before(msg.ExpiresAt) {
		m.slots[recipient] = nil
		return false
	}
	if msg.ID != id {
		return false
	}
	m.slots[recipient] = nil
	return true
}

// IsActive reports whether recipient currently holds an unexpired message with the given id.
func (m *Mailbox) IsActive(recipient Device, id string) bool {
	if !recipient.Valid() {
		return false
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.now().UTC()
	msg := m.slots[recipient]
	if msg == nil {
		return false
	}
	if !now.Before(msg.ExpiresAt) {
		m.slots[recipient] = nil
		return false
	}
	return msg.ID == id
}

// PurgeExpired clears expired inbox references and expired dedup records.
func (m *Mailbox) PurgeExpired() {
	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.now().UTC()
	for dev, msg := range m.slots {
		if msg != nil && !now.Before(msg.ExpiresAt) {
			m.slots[dev] = nil
		}
	}
	for _, cache := range m.dedup {
		cache.pruneExpired(now)
	}
}

// StartReaper starts a background goroutine calling PurgeExpired every interval until
// ctx is cancelled. The returned channel closes when the goroutine exits.
func (m *Mailbox) StartReaper(ctx context.Context, interval time.Duration) <-chan struct{} {
	if interval <= 0 {
		interval = 10 * time.Second
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				m.PurgeExpired()
			}
		}
	}()
	return done
}
