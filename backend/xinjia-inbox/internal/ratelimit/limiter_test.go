package ratelimit

import (
	"testing"
	"time"
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) Now() time.Time { return c.t }

func TestBurstThenDeny(t *testing.T) {
	c := &fakeClock{t: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	l := New(1, 3, c.Now)

	for i := 0; i < 3; i++ {
		if ok, _ := l.Allow("write"); !ok {
			t.Fatalf("burst token %d denied", i)
		}
	}
	ok, retryAfter := l.Allow("write")
	if ok {
		t.Fatal("4th request in burst must be denied")
	}
	if retryAfter <= 0 {
		t.Fatalf("retryAfter = %v, want positive", retryAfter)
	}
}

func TestTokensRefillOverTime(t *testing.T) {
	c := &fakeClock{t: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	l := New(2, 1, c.Now)

	if ok, _ := l.Allow("phone"); !ok {
		t.Fatal("first request allowed")
	}
	if ok, _ := l.Allow("phone"); ok {
		t.Fatal("second immediate request denied")
	}
	c.t = c.t.Add(500 * time.Millisecond)
	if ok, _ := l.Allow("phone"); !ok {
		t.Fatal("token refilled after 500ms at 2 rps")
	}
}

func TestKeysAreIndependent(t *testing.T) {
	c := &fakeClock{t: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	l := New(1, 1, c.Now)

	if ok, _ := l.Allow("write"); !ok {
		t.Fatal("write allowed")
	}
	if ok, _ := l.Allow("phone"); !ok {
		t.Fatal("phone must have its own bucket")
	}
}
