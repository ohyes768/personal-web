package mailbox

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFakeClock(t time.Time) *fakeClock {
	return &fakeClock{now: t.UTC()}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func seqIDGen() func() (string, error) {
	var n int
	return func() (string, error) {
		n++
		return fmt.Sprintf("%032x", n), nil
	}
}

func TestBidirectionalIsolation(t *testing.T) {
	clk := newFakeClock(time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC))
	mb := New(Options{Now: clk.Now, NewID: seqIDGen()})

	rPhone, created, err := mb.Put(DevicePhone, "req-p1", "from phone")
	if err != nil || !created {
		t.Fatalf("phone Put failed: created=%v err=%v", created, err)
	}
	rWin, created, err := mb.Put(DeviceWindows, "req-w1", "from windows")
	if err != nil || !created {
		t.Fatalf("windows Put failed: created=%v err=%v", created, err)
	}

	winMsg, ok := mb.Latest(DeviceWindows)
	if !ok || winMsg.ID != rPhone.ID || winMsg.From != DevicePhone || winMsg.Text != "from phone" {
		t.Fatalf("windows Latest = %+v (ok=%v), want phone message", winMsg, ok)
	}
	phoneMsg, ok := mb.Latest(DevicePhone)
	if !ok || phoneMsg.ID != rWin.ID || phoneMsg.From != DeviceWindows || phoneMsg.Text != "from windows" {
		t.Fatalf("phone Latest = %+v (ok=%v), want windows message", phoneMsg, ok)
	}

	// Acking one inbox must not affect the other.
	if !mb.Ack(DeviceWindows, rPhone.ID) {
		t.Fatal("expected windows Ack to succeed")
	}
	if _, ok := mb.Latest(DeviceWindows); ok {
		t.Fatal("expected windows inbox to be empty after Ack")
	}
	if msg, ok := mb.Latest(DevicePhone); !ok || msg.ID != rWin.ID {
		t.Fatalf("phone inbox unexpectedly affected: %+v ok=%v", msg, ok)
	}
}

func TestOverwriteAndStaleAckPreservesNewerMessage(t *testing.T) {
	clk := newFakeClock(time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC))
	mb := New(Options{Now: clk.Now, NewID: seqIDGen()})

	rA, _, err := mb.Put(DevicePhone, "req-A", "message A")
	if err != nil {
		t.Fatal(err)
	}
	// Windows reads A (Latest must not delete).
	msg, ok := mb.Latest(DeviceWindows)
	if !ok || msg.ID != rA.ID {
		t.Fatalf("expected A, got %+v ok=%v", msg, ok)
	}

	// Phone overwrites with B before Windows ACKs A.
	clk.Advance(2 * time.Second)
	rB, _, err := mb.Put(DevicePhone, "req-B", "message B")
	if err != nil {
		t.Fatal(err)
	}

	// Windows sends stale ACK for A: must NOT delete B.
	if mb.Ack(DeviceWindows, rA.ID) {
		t.Fatal("stale Ack for A must return false")
	}
	got, ok := mb.Latest(DeviceWindows)
	if !ok || got.ID != rB.ID || got.Text != "message B" {
		t.Fatalf("B must be preserved after stale Ack, got %+v ok=%v", got, ok)
	}

	// Retrying upload of A with original request_id returns A's receipt without overwriting B.
	rARetry, created, err := mb.Put(DevicePhone, "req-A", "message A")
	if err != nil {
		t.Fatal(err)
	}
	if created {
		t.Fatal("dedup retry must report created=false")
	}
	if rARetry != rA {
		t.Fatalf("retry receipt = %+v, want %+v", rARetry, rA)
	}
	got, ok = mb.Latest(DeviceWindows)
	if !ok || got.ID != rB.ID || got.Text != "message B" {
		t.Fatalf("retry of A must not overwrite B, got %+v ok=%v", got, ok)
	}

	// Same text with a new request_id creates a fresh message.
	clk.Advance(time.Second)
	rC, created, err := mb.Put(DevicePhone, "req-C", "message B")
	if err != nil || !created || rC.ID == rB.ID {
		t.Fatalf("new request_id must create fresh message: rC=%+v created=%v err=%v", rC, created, err)
	}
}

func TestExpirationBoundaryAndNoTTLExtension(t *testing.T) {
	clk := newFakeClock(time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC))
	mb := New(Options{MessageTTL: 300 * time.Second, Now: clk.Now, NewID: seqIDGen()})

	r, _, err := mb.Put(DevicePhone, "req-1", "hello")
	if err != nil {
		t.Fatal(err)
	}

	// Reading halfway through must not extend TTL.
	clk.Advance(150 * time.Second)
	if _, ok := mb.Latest(DeviceWindows); !ok {
		t.Fatal("expected message valid at t+150s")
	}

	// 1ns before expiration: still valid.
	clk.Advance(150*time.Second - time.Nanosecond)
	if !mb.IsActive(DeviceWindows, r.ID) {
		t.Fatal("expected message active 1ns before expiry")
	}
	if _, ok := mb.Latest(DeviceWindows); !ok {
		t.Fatal("expected message readable 1ns before expiry")
	}

	// Exact expiration instant: must be expired.
	clk.Advance(time.Nanosecond)
	if mb.IsActive(DeviceWindows, r.ID) {
		t.Fatal("expected message inactive at exact expiry")
	}
	if _, ok := mb.Latest(DeviceWindows); ok {
		t.Fatal("expected Latest to return false at exact expiry")
	}
	if mb.Ack(DeviceWindows, r.ID) {
		t.Fatal("expected Ack on expired message to return false")
	}
}

func TestDedupHitAfterAckDoesNotRedeliverOrExtend(t *testing.T) {
	clk := newFakeClock(time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC))
	mb := New(Options{
		MessageTTL: 5 * time.Minute,
		DedupTTL:   10 * time.Minute,
		Now:        clk.Now,
		NewID:      seqIDGen(),
	})

	r1, created, err := mb.Put(DevicePhone, "req-1", "once")
	if err != nil || !created {
		t.Fatalf("Put failed: created=%v err=%v", created, err)
	}
	if !mb.Ack(DeviceWindows, r1.ID) {
		t.Fatal("Ack failed")
	}

	// Retry 2 minutes later: returns original receipt, does NOT re-populate inbox.
	clk.Advance(2 * time.Minute)
	r2, created, err := mb.Put(DevicePhone, "req-1", "different-text-ignored")
	if err != nil || created {
		t.Fatalf("expected dedup hit, got created=%v err=%v", created, err)
	}
	if r2 != r1 {
		t.Fatalf("dedup receipt mismatch: got %+v want %+v", r2, r1)
	}
	if _, ok := mb.Latest(DeviceWindows); ok {
		t.Fatal("dedup retry must not re-deliver already-acked message")
	}

	// After 10m dedup TTL expires, same request_id is treated as a fresh submission.
	clk.Advance(8 * time.Minute)
	r3, created, err := mb.Put(DevicePhone, "req-1", "fresh")
	if err != nil || !created || r3.ID == r1.ID {
		t.Fatalf("expected fresh write after dedup expiry: r3=%+v created=%v err=%v", r3, created, err)
	}
}

func TestDedupMaxEntriesEvictsOldestPerSender(t *testing.T) {
	clk := newFakeClock(time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC))
	mb := New(Options{
		DedupTTL:        10 * time.Minute,
		DedupMaxEntries: 3,
		Now:             clk.Now,
		NewID:           seqIDGen(),
	})

	r1, _, _ := mb.Put(DevicePhone, "req-1", "1")
	r2, _, _ := mb.Put(DevicePhone, "req-2", "2")
	r3, _, _ := mb.Put(DevicePhone, "req-3", "3")
	// Windows sender has its own independent 3-entry cap.
	rw1, _, _ := mb.Put(DeviceWindows, "req-1", "w1")

	// 4th phone entry evicts req-1 (oldest), keeps req-2 and req-3.
	_, _, _ = mb.Put(DevicePhone, "req-4", "4")

	// req-2 and req-3 still deduplicate.
	if got, created, _ := mb.Put(DevicePhone, "req-2", "x"); created || got != r2 {
		t.Fatalf("req-2 should still hit dedup: got=%+v created=%v", got, created)
	}
	if got, created, _ := mb.Put(DevicePhone, "req-3", "x"); created || got != r3 {
		t.Fatalf("req-3 should still hit dedup: got=%+v created=%v", got, created)
	}
	// Windows req-1 is unaffected by phone evictions.
	if got, created, _ := mb.Put(DeviceWindows, "req-1", "x"); created || got != rw1 {
		t.Fatalf("windows req-1 should still hit dedup: got=%+v created=%v", got, created)
	}
	// Phone req-1 was evicted, so it creates a new message.
	if got, created, _ := mb.Put(DevicePhone, "req-1", "1-again"); !created || got.ID == r1.ID {
		t.Fatalf("phone req-1 should have been evicted: got=%+v created=%v", got, created)
	}
}

func TestReaperPurgesExpiredReferences(t *testing.T) {
	clk := newFakeClock(time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC))
	mb := New(Options{MessageTTL: 5 * time.Second, Now: clk.Now, NewID: seqIDGen()})

	_, _, err := mb.Put(DevicePhone, "req-1", "ephemeral")
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := mb.StartReaper(ctx, 5*time.Millisecond)

	clk.Advance(5 * time.Second)
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		mb.mu.Lock()
		cleared := mb.slots[DeviceWindows] == nil
		mb.mu.Unlock()
		if cleared {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	cancel()
	<-done

	mb.mu.Lock()
	defer mb.mu.Unlock()
	if mb.slots[DeviceWindows] != nil {
		t.Fatal("expected reaper to release expired slot reference")
	}
}

func TestRandomIDFormat128BitHex(t *testing.T) {
	mb := New(Options{})
	r, created, err := mb.Put(DevicePhone, "req-rand", "hi")
	if err != nil || !created {
		t.Fatalf("Put failed: created=%v err=%v", created, err)
	}
	if len(r.ID) != 32 {
		t.Fatalf("ID len = %d, want 32 hex chars (%q)", len(r.ID), r.ID)
	}
	for i := 0; i < len(r.ID); i++ {
		c := r.ID[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			t.Fatalf("ID %q contains non-lowercase-hex char at %d", r.ID, i)
		}
	}
}
