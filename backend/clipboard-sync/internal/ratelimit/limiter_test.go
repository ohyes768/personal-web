package ratelimit

import (
	"testing"
	"time"
)

func TestLimiterBurstRefillAndIsolation(t *testing.T) {
	now := time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC)
	l := New(0.5, 2, func() time.Time { return now })

	if ok, _ := l.Allow("phone"); !ok {
		t.Fatal("1st request should be allowed")
	}
	if ok, _ := l.Allow("phone"); !ok {
		t.Fatal("2nd request should be allowed")
	}
	ok, retryAfter := l.Allow("phone")
	if ok {
		t.Fatal("3rd request should be rate limited")
	}
	if retryAfter != 2*time.Second {
		t.Fatalf("retryAfter = %v, want 2s", retryAfter)
	}

	// Another key is unaffected.
	if ok, _ := l.Allow("windows"); !ok {
		t.Fatal("windows bucket should be independent")
	}

	// After 2 seconds at 0.5 rps, 1 token is refilled.
	now = now.Add(2 * time.Second)
	if ok, _ := l.Allow("phone"); !ok {
		t.Fatal("request after refill should be allowed")
	}
}
