package sync

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	gosync "sync"
	"sync/atomic"
	"testing"
	"time"

	"clipboard-sync-windows/internal/api"
	"clipboard-sync-windows/internal/clipboard"
	"clipboard-sync-windows/internal/config"
)

// fakeClock records Sleep durations and advances simulated time cleanly.
type fakeClock struct {
	mu           gosync.Mutex
	now          time.Time
	sleeps       []time.Duration
	autoAdvance  bool
	gateCh       chan struct{} // when non-nil and !autoAdvance, Sleep waits on gateCh or ctx.Done
	sleepEnterCh chan time.Duration
}

func newFakeClock(start time.Time) *fakeClock {
	return &fakeClock{
		now:         start.UTC(),
		autoAdvance: true,
	}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

func (c *fakeClock) Sleep(ctx context.Context, d time.Duration) error {
	c.mu.Lock()
	c.sleeps = append(c.sleeps, d)
	auto := c.autoAdvance
	gate := c.gateCh
	enter := c.sleepEnterCh
	if auto {
		c.now = c.now.Add(d)
	}
	c.mu.Unlock()

	if enter != nil {
		select {
		case enter <- d:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if auto {
		// Yield briefly so concurrent cancellations/selects remain responsive.
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Millisecond):
			return nil
		}
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-gate:
		c.Advance(d)
		return nil
	}
}

func (c *fakeClock) Sleeps() []time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]time.Duration, len(c.sleeps))
	copy(out, c.sleeps)
	return out
}

type testObserver struct {
	mu       gosync.Mutex
	notifs   []Notification
	statuses []StatusSnapshot
	notifCh  chan Notification
}

func newTestObserver() *testObserver {
	return &testObserver{notifCh: make(chan Notification, 64)}
}

func (o *testObserver) OnNotify(n Notification) {
	o.mu.Lock()
	o.notifs = append(o.notifs, n)
	o.mu.Unlock()
	select {
	case o.notifCh <- n:
	default:
	}
}

func (o *testObserver) OnStatusChange(st StatusSnapshot) {
	o.mu.Lock()
	o.statuses = append(o.statuses, st)
	o.mu.Unlock()
}

func (o *testObserver) Notifications() []Notification {
	o.mu.Lock()
	defer o.mu.Unlock()
	out := make([]Notification, len(o.notifs))
	copy(out, o.notifs)
	return out
}

func (o *testObserver) WaitNotification(t *testing.T, pred func(Notification) bool) Notification {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case n := <-o.notifCh:
			if pred(n) {
				return n
			}
		case <-deadline:
			t.Fatalf("timed out waiting for notification; seen=%+v", o.Notifications())
		}
	}
}

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for: %s", desc)
}

func setupEngineTest(t *testing.T, initialClip string, autoReceive bool) (*Engine, *api.MockNAS, *clipboard.MockClipboard, *config.Store, *fakeClock, *testObserver, *bytes.Buffer) {
	t.Helper()
	clk := newFakeClock(time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC))
	nas := api.NewMockNAS(clk.Now)
	t.Cleanup(nas.Close)

	client, err := nas.NewWindowsClient()
	if err != nil {
		t.Fatalf("NewWindowsClient: %v", err)
	}
	cb := clipboard.NewMockClipboard(initialClip)
	store, err := config.NewStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	obs := newTestObserver()
	var logBuf bytes.Buffer
	logger := config.NewSanitizedLoggerWithWriter(&logBuf, slog.LevelDebug)

	eng := NewEngine(Options{
		Clipboard:  cb,
		StateStore: store,
		Clock:      clk,
		Logger:     logger,
		Observer:   obs,
	})
	eng.Start(context.Background())
	t.Cleanup(eng.Stop)

	cfg := config.DefaultConfig()
	cfg.ServerURL = nas.Server.URL
	cfg.AutoReceive = autoReceive
	eng.Reconfigure(client, cfg)

	return eng, nas, cb, store, clk, obs, &logBuf
}

func TestSendPlainCopyDoesNotUploadAndDistinctRequestIDs(t *testing.T) {
	eng, nas, cb, _, _, _, _ := setupEngineTest(t, "plain copy only", false)

	// Plain local copies MUST NOT trigger uploads.
	cb.SetLocalText("copied 1")
	cb.SetLocalText("copied 2")
	time.Sleep(30 * time.Millisecond)
	if nas.SendCount != 0 {
		t.Fatalf("plain copy triggered upload: SendCount=%d", nas.SendCount)
	}

	// Rich unicode + emoji + quotes + backslashes + multi-line roundtrip.
	rich := "中文与Emoji 🚀🔥 \"quoted\" \\path\\\r\n第二行\n  spaces  "
	cb.SetLocalText(rich)
	res1 := <-eng.TriggerSend(nil)
	if !res1.Succeeded || res1.Deduplicated {
		t.Fatalf("first send failed: %+v", res1)
	}
	res2 := <-eng.TriggerSend(nil)
	if !res2.Succeeded || res2.Deduplicated {
		t.Fatalf("second explicit send failed: %+v", res2)
	}
	if res1.RequestID == res2.RequestID {
		t.Fatalf("two explicit sends of identical text must generate distinct request_ids: %s", res1.RequestID)
	}
	if got := nas.PhoneInbox(); got == nil || got.Text != rich {
		t.Fatalf("phone inbox mismatch: %+v", got)
	}

	// Exact 262144 bytes succeeds.
	exact := strings.Repeat("a", api.MaxTextBytes)
	cb.SetLocalText(exact)
	resExact := <-eng.TriggerSend(nil)
	if !resExact.Succeeded {
		t.Fatalf("262144-byte send should succeed: %+v", resExact)
	}

	// 262145 bytes rejected without HTTP upload.
	beforeCount := nas.SendCount
	cb.SetLocalText(exact + "b")
	resOver := <-eng.TriggerSend(nil)
	if resOver.Succeeded || !errors.Is(resOver.Err, clipboard.ErrTextTooLarge) {
		t.Fatalf("262145-byte send should fail ErrTextTooLarge: %+v", resOver)
	}
	if nas.SendCount != beforeCount {
		t.Fatalf("oversized text should not hit NAS: SendCount=%d want %d", nas.SendCount, beforeCount)
	}

	// Non-text (image) rejected without HTTP upload.
	cb.SetLocalNonText()
	resImg := <-eng.TriggerSend(nil)
	if resImg.Succeeded || !errors.Is(resImg.Err, clipboard.ErrNoTextFormat) {
		t.Fatalf("non-text clipboard should fail ErrNoTextFormat: %+v", resImg)
	}
	if nas.SendCount != beforeCount {
		t.Fatalf("image clipboard should not hit NAS: SendCount=%d want %d", nas.SendCount, beforeCount)
	}
}

func TestSendRetryPreservesSnapshotAndNewSendSupersedesOld(t *testing.T) {
	eng, nas, cb, _, clk, _, _ := setupEngineTest(t, "Text A", false)

	// Part 1: Send A fails twice with 503; user copies B during failure; retry STILL sends A with same request_id!
	var seenReqIDs []string
	var seenTexts []string
	var seenMu gosync.Mutex
	var attempts atomic.Int32

	nas.OverrideHandler = func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/clipboard" {
			body, _ := io.ReadAll(r.Body)
			var payload struct {
				RequestID string `json:"request_id"`
				Text      string `json:"text"`
			}
			_ = json.Unmarshal(body, &payload)
			seenMu.Lock()
			seenReqIDs = append(seenReqIDs, payload.RequestID)
			seenTexts = append(seenTexts, payload.Text)
			seenMu.Unlock()

			n := attempts.Add(1)
			if n <= 2 {
				// Simulate user copying B locally after first attempt fails.
				if n == 1 {
					cb.SetLocalText("Text B copied locally")
				}
				w.WriteHeader(http.StatusServiceUnavailable)
				return true
			}
			// Re-feed body to normal MockNAS handler by letting request continue? Better: respond 201 cleanly.
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"id":"11111111111111111111111111111111","created_at":"2026-12-14T12:00:00Z","expires_at":"2026-12-14T12:05:00Z"}`))
			return true
		}
		return false
	}

	resA := <-eng.TriggerSend(nil)
	if !resA.Succeeded {
		t.Fatalf("expected send A to succeed on 3rd attempt, got %+v", resA)
	}
	seenMu.Lock()
	if len(seenReqIDs) != 3 {
		t.Fatalf("expected 3 attempts for A, got %d", len(seenReqIDs))
	}
	for i := 0; i < 3; i++ {
		if seenReqIDs[i] != resA.RequestID {
			t.Fatalf("attempt %d used different request_id %q vs %q", i, seenReqIDs[i], resA.RequestID)
		}
		if seenTexts[i] != "Text A" {
			t.Fatalf("attempt %d re-read clipboard text %q, must keep snapshot 'Text A'", i, seenTexts[i])
		}
	}
	seenMu.Unlock()

	// Part 2: Send A2 fails and enters retry sleep; user explicitly sends B2 -> A2 retries MUST stop!
	clk.mu.Lock()
	clk.autoAdvance = false
	clk.gateCh = make(chan struct{})
	clk.sleepEnterCh = make(chan time.Duration, 8)
	clk.mu.Unlock()

	var a2Count atomic.Int32
	var b2Succeeded atomic.Bool
	nas.OverrideHandler = func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/clipboard" {
			body, _ := io.ReadAll(r.Body)
			var payload struct {
				Text string `json:"text"`
			}
			_ = json.Unmarshal(body, &payload)
			if payload.Text == "Snapshot A2" {
				a2Count.Add(1)
				w.WriteHeader(http.StatusBadGateway)
				return true
			}
			if payload.Text == "Snapshot B2" {
				b2Succeeded.Store(true)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				_, _ = w.Write([]byte(`{"id":"22222222222222222222222222222222","created_at":"2026-12-14T12:00:00Z","expires_at":"2026-12-14T12:05:00Z"}`))
				return true
			}
		}
		return false
	}

	cb.SetLocalText("Snapshot A2")
	chA2 := eng.TriggerSend(nil)

	// Wait until A2 fails once and enters retry sleep.
	select {
	case d := <-clk.sleepEnterCh:
		if d != 1*time.Second {
			t.Fatalf("first retry backoff = %v, want 1s", d)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("A2 did not enter retry sleep")
	}

	// Trigger valid send B2 while A2 is sleeping before retry.
	cb.SetLocalText("Snapshot B2")
	chB2 := eng.TriggerSend(nil)

	resA2 := <-chA2
	if !resA2.Superseded {
		t.Fatalf("expected A2 to be superseded, got %+v", resA2)
	}
	resB2 := <-chB2
	if !resB2.Succeeded || !b2Succeeded.Load() {
		t.Fatalf("expected B2 to succeed, got %+v", resB2)
	}
	if a2Count.Load() != 1 {
		t.Fatalf("A2 must not retry after B2 superseded it: a2Count=%d", a2Count.Load())
	}
}

func TestSendRateLimitRespects30sDeadline(t *testing.T) {
	eng, nas, cb, _, _, obs, _ := setupEngineTest(t, "rate limited text", false)
	var calls atomic.Int32
	nas.OverrideHandler = func(w http.ResponseWriter, r *http.Request) bool {
		calls.Add(1)
		w.Header().Set("Retry-After", "45") // Exceeds 30s send deadline -> stop immediately!
		w.WriteHeader(http.StatusTooManyRequests)
		return true
	}
	cb.SetLocalText("rate limited text")
	res := <-eng.TriggerSend(nil)
	if res.Succeeded {
		t.Fatalf("expected failure when Retry-After > 30s")
	}
	if calls.Load() != 1 {
		t.Fatalf("should stop immediately when Retry-After exceeds deadline, calls=%d", calls.Load())
	}
	obs.WaitNotification(t, func(n Notification) bool { return n.Kind == NotifyWarning })
}

func TestPollConflictLocalCopyAndMultiPollNoOverwrite(t *testing.T) {
	eng, nas, cb, _, _, obs, _ := setupEngineTest(t, "Initial", true)

	// Wait for initial 204 poll so engine is online and past first-valid-query gate.
	waitUntil(t, 2*time.Second, func() bool {
		st := eng.Status()
		return st.Online && nas.LatestCount >= 1
	}, "initial empty poll online")

	// Inject phone message A, and simulate user copying B DURING the GET /latest request!
	msgA := nas.PhoneSend("Phone Message A")
	var copiedDuringPoll atomic.Bool
	nas.OverrideHandler = func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/clipboard/latest" {
			if copiedDuringPoll.CompareAndSwap(false, true) {
				cb.SetLocalText("Local Copy B")
			}
		}
		return false
	}

	// Wait for pending prompt notification.
	notif := obs.WaitNotification(t, func(n Notification) bool {
		return n.Kind == NotifyPendingReceive && n.PendingID == msgA.ID
	})
	if notif.PendingID != msgA.ID {
		t.Fatalf("unexpected pending ID: %+v", notif)
	}

	// Allow multiple subsequent polls to run; local B must stay intact and no duplicate prompt emitted.
	pollsAtPrompt := nas.LatestCount
	waitUntil(t, 2*time.Second, func() bool {
		return nas.LatestCount >= pollsAtPrompt+3
	}, "3 more polls after conflict")

	cur, ok := cb.CurrentText()
	if !ok || cur != "Local Copy B" {
		t.Fatalf("local copy B was overwritten! got (%q, %v)", cur, ok)
	}
	if nas.AckCount != 0 {
		t.Fatalf("deferred message A must not be ACKed: AckCount=%d", nas.AckCount)
	}
	promptCount := 0
	for _, n := range obs.Notifications() {
		if n.Kind == NotifyPendingReceive && n.PendingID == msgA.ID {
			promptCount++
		}
	}
	if promptCount != 1 {
		t.Fatalf("expected exactly 1 prompt notification for A across multiple polls, got %d", promptCount)
	}

	// Now user clicks prompt with expectedID=msgA.ID -> writes A and ACKs.
	recvRes := <-eng.TriggerManualReceive(msgA.ID)
	if !recvRes.Written || recvRes.MessageID != msgA.ID {
		t.Fatalf("manual receive of A failed: %+v", recvRes)
	}
	if cur, _ := cb.CurrentText(); cur != "Phone Message A" {
		t.Fatalf("clipboard should now have A, got %q", cur)
	}
	waitUntil(t, 2*time.Second, func() bool { return nas.AckCount == 1 && nas.LastAckID == msgA.ID }, "ACK for A")
}

func TestPromptClickExpectedIDChangedRequiresReconfirm(t *testing.T) {
	eng, nas, cb, _, _, obs, _ := setupEngineTest(t, "Local", false)

	msgA := nas.PhoneSend("Message A")
	// Replace A with B on NAS before user clicks A's prompt!
	msgB := nas.PhoneSend("Message B")

	res := <-eng.TriggerManualReceive(msgA.ID)
	if !res.PromptOnly || res.Written || res.MessageID != msgB.ID {
		t.Fatalf("expected PromptOnly reconfirm for B, got %+v", res)
	}
	if cur, _ := cb.CurrentText(); cur != "Local" {
		t.Fatalf("clipboard must not be overwritten when expected ID changed: %q", cur)
	}
	obs.WaitNotification(t, func(n Notification) bool {
		return n.Kind == NotifyPendingReceive && n.PendingID == msgB.ID
	})

	// Second click with updated expectedID=msgB.ID succeeds.
	res2 := <-eng.TriggerManualReceive(msgB.ID)
	if !res2.Written || res2.MessageID != msgB.ID {
		t.Fatalf("confirmed manual receive B failed: %+v", res2)
	}
	if cur, _ := cb.CurrentText(); cur != "Message B" {
		t.Fatalf("clipboard should contain Message B, got %q", cur)
	}
}

func TestManualReceiveAbortsIfClipboardChangesAfterClick(t *testing.T) {
	eng, nas, cb, _, _, _, _ := setupEngineTest(t, "Before Click", false)
	msg := nas.PhoneSend("Incoming Phone Text")

	nas.OverrideHandler = func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/clipboard/latest" {
			// User copies something else AFTER clicking manual receive!
			cb.SetLocalText("After Click Copy")
		}
		return false
	}

	res := <-eng.TriggerManualReceive("")
	if res.Written || !res.PromptOnly || res.MessageID != msg.ID {
		t.Fatalf("expected abort when clipboard changed after click, got %+v", res)
	}
	if cur, _ := cb.CurrentText(); cur != "After Click Copy" {
		t.Fatalf("local clipboard after click was overwritten: %q", cur)
	}
	if nas.AckCount != 0 {
		t.Fatalf("aborted manual receive must not ACK")
	}
}

func TestAckLostDeduplicationInMemoryAndAcrossRestart(t *testing.T) {
	clk := newFakeClock(time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC))
	nas := api.NewMockNAS(clk.Now)
	defer nas.Close()
	client, err := nas.NewWindowsClient()
	if err != nil {
		t.Fatalf("NewWindowsClient: %v", err)
	}
	dir := t.TempDir()
	store, err := config.NewStore(dir)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	cb := clipboard.NewMockClipboard("Local Start")

	// Drop all ACKs initially!
	var dropAck atomic.Bool
	dropAck.Store(true)
	var ackAttempts atomic.Int32
	nas.OverrideHandler = func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/ack") {
			ackAttempts.Add(1)
			if dropAck.Load() {
				w.WriteHeader(http.StatusGatewayTimeout)
				return true
			}
		}
		return false
	}

	eng1 := NewEngine(Options{Clipboard: cb, StateStore: store, Clock: clk})
	eng1.Start(context.Background())
	cfg := config.DefaultConfig()
	cfg.ServerURL = nas.Server.URL
	cfg.AutoReceive = true
	eng1.Reconfigure(client, cfg)

	waitUntil(t, 2*time.Second, func() bool { return eng1.Status().Online }, "eng1 online")

	// Receive message A automatically; ACK fails with 504 so NAS still holds A.
	msgA := nas.PhoneSend("Message A")
	waitUntil(t, 2*time.Second, func() bool {
		cur, _ := cb.CurrentText()
		return cur == "Message A"
	}, "A auto-written")
	waitUntil(t, 2*time.Second, func() bool { return ackAttempts.Load() >= 1 }, "first failed ack attempt")

	// User now copies B locally!
	cb.SetLocalText("Local B after A")

	// Allow subsequent ACK attempts to succeed -> next poll sees A again -> MUST ONLY resend ACK, NEVER overwrite B!
	dropAck.Store(false)
	waitUntil(t, 2*time.Second, func() bool { return nas.AckCount == 1 && nas.LastAckID == msgA.ID }, "dedup ACK succeeded")
	if cur, _ := cb.CurrentText(); cur != "Local B after A" {
		t.Fatalf("dedup poll overwrote Local B: got %q", cur)
	}
	eng1.Stop()

	// Part 2: Simulate process restart while NAS still holds msgA (state.json persists lastWrittenID=msgA.ID).
	nas.SetWindowsInboxMessage(&msgA)
	nas.AckCount = 0
	nas.LastAckID = ""
	cb.SetLocalText("Local C after restart")

	eng2 := NewEngine(Options{Clipboard: cb, StateStore: store, Clock: clk})
	eng2.Start(context.Background())
	defer eng2.Stop()
	eng2.Reconfigure(client, cfg)

	// Priority 1 must dedup msgA from state.json BEFORE first-query prompt rule, resend ACK only, and keep Local C!
	waitUntil(t, 2*time.Second, func() bool { return nas.AckCount == 1 && nas.LastAckID == msgA.ID }, "restart dedup ACK")
	if cur, _ := cb.CurrentText(); cur != "Local C after restart" {
		t.Fatalf("restart dedup overwrote Local C: got %q", cur)
	}
	if eng2.Status().PendingPromptID != "" {
		t.Fatalf("restart dedup should not prompt msgA, pending=%q", eng2.Status().PendingPromptID)
	}
}

func TestFirstValidQueryPromptOnlyAcrossLifecycleEventsAndBackoff(t *testing.T) {
	clk := newFakeClock(time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC))
	nas := api.NewMockNAS(clk.Now)
	defer nas.Close()
	client, _ := nas.NewWindowsClient()
	cb := clipboard.NewMockClipboard("Working Text")
	obs := newTestObserver()

	// Pre-populate unread message BEFORE startup!
	msgStartup := nas.PhoneSend("Pre-existing startup message")

	eng := NewEngine(Options{Clipboard: cb, Clock: clk, Observer: obs})
	eng.Start(context.Background())
	defer eng.Stop()

	cfg := config.DefaultConfig()
	cfg.ServerURL = nas.Server.URL
	cfg.AutoReceive = true
	eng.Reconfigure(client, cfg)

	// 1. Startup first valid query -> prompt only, never auto-writes!
	obs.WaitNotification(t, func(n Notification) bool {
		return n.Kind == NotifyPendingReceive && n.PendingID == msgStartup.ID
	})
	if cur, _ := cb.CurrentText(); cur != "Working Text" {
		t.Fatalf("startup existing message overwrote local clipboard: %q", cur)
	}

	// Clear inbox (204) -> restores normal auto-receive.
	nas.SetWindowsInboxMessage(nil)
	waitUntil(t, 2*time.Second, func() bool { return eng.Status().PendingPromptID == "" }, "204 cleared pending prompt")

	// 2. Normal online message auto-writes!
	nas.PhoneSend("Live Online Message")
	waitUntil(t, 2*time.Second, func() bool {
		cur, _ := cb.CurrentText()
		return cur == "Live Online Message"
	}, "live message auto-written")
	waitUntil(t, 2*time.Second, func() bool { return nas.WindowsInbox() == nil }, "live message acked")

	// 3. Session lock disables manual send/receive and pauses polling; unlock makes existing message prompt-only.
	eng.SetSessionActive(false)
	if res := <-eng.TriggerSend(nil); res.Succeeded {
		t.Fatalf("manual send must be blocked while session locked")
	}
	if res := <-eng.TriggerManualReceive(""); res.Written {
		t.Fatalf("manual receive must be blocked while session locked")
	}
	msgUnlock := nas.PhoneSend("Arrived while locked")
	eng.SetSessionActive(true)
	obs.WaitNotification(t, func(n Notification) bool {
		return n.Kind == NotifyPendingReceive && n.PendingID == msgUnlock.ID
	})
	if cur, _ := cb.CurrentText(); cur != "Live Online Message" {
		t.Fatalf("unlock message must not auto-overwrite: %q", cur)
	}
	nas.SetWindowsInboxMessage(nil)
	waitUntil(t, 2*time.Second, func() bool { return eng.Status().PendingPromptID == "" }, "204 after unlock")

	// 4. Pause auto-receive stops polling while allowing manual send & manual receive; resuming makes existing prompt-only.
	eng.SetAutoReceive(false)
	msgWhilePaused := nas.PhoneSend("Sent while paused")
	time.Sleep(40 * time.Millisecond)
	if cur, _ := cb.CurrentText(); cur != "Live Online Message" {
		t.Fatalf("paused engine must not auto-write: %q", cur)
	}
	// Manual send works while auto-receive is paused.
	if res := <-eng.TriggerSend(nil); !res.Succeeded {
		t.Fatalf("manual send should work while auto-receive paused: %+v", res)
	}
	// Unpause -> existing message is prompt-only.
	eng.SetAutoReceive(true)
	obs.WaitNotification(t, func(n Notification) bool {
		return n.Kind == NotifyPendingReceive && n.PendingID == msgWhilePaused.ID
	})
	nas.SetWindowsInboxMessage(nil)
	waitUntil(t, 2*time.Second, func() bool { return eng.Status().PendingPromptID == "" }, "204 after unpause")

	// 5. Transient network failures back off 2, 4, 8, 16, 30s; reconnect makes existing message prompt-only!
	var failPolls atomic.Int32
	var outageActive atomic.Bool
	outageActive.Store(true)
	nas.OverrideHandler = func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/clipboard/latest" {
			if outageActive.Load() {
				failPolls.Add(1)
				w.WriteHeader(http.StatusBadGateway)
				return true
			}
		}
		return false
	}
	waitUntil(t, 3*time.Second, func() bool { return failPolls.Load() >= 6 }, "6 failed polls for backoff")
	sleeps := clk.Sleeps()
	wantSeq := []time.Duration{2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 30 * time.Second}
	if !containsDurationSubseq(sleeps, wantSeq) {
		t.Fatalf("poll backoff sleeps %v did not contain expected sequence %v", sleeps, wantSeq)
	}

	// Put unread message on server BEFORE outage ends so the very first valid poll after reconnect sees it!
	msgReconnect := nas.PhoneSend("Arrived during outage")
	outageActive.Store(false)
	eng.OnNetworkRecovered()
	obs.WaitNotification(t, func(n Notification) bool {
		return n.Kind == NotifyPendingReceive && n.PendingID == msgReconnect.ID
	})
	if cur, _ := cb.CurrentText(); cur != "Live Online Message" {
		t.Fatalf("reconnect message must not auto-overwrite: %q", cur)
	}
}

func containsDurationSubseq(got, want []time.Duration) bool {
	if len(want) == 0 {
		return true
	}
	for i := 0; i+len(want) <= len(got); i++ {
		match := true
		for j := range want {
			if got[i+j] != want[j] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}

func TestFailureSafetyNoFalseAckNoTextLeakAndAuthSuspend(t *testing.T) {
	eng, nas, cb, _, clk, obs, logBuf := setupEngineTest(t, "Local Safe", true)
	waitUntil(t, 2*time.Second, func() bool { return eng.Status().Online }, "online")

	secretText := "CANARY_SECRET_CLIPBOARD_PAYLOAD_987654321"

	// 1. Expired message rejected (no write, no ACK).
	expired := api.Message{
		ID:        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		From:      "phone",
		Text:      secretText,
		CreatedAt: clk.Now().Add(-10 * time.Minute),
		ExpiresAt: clk.Now().Add(-1 * time.Minute),
	}
	nas.SetWindowsInboxMessage(&expired)
	// Bypass MockNAS expiry filter to simulate clock skew delivering an already-expired message.
	nas.OverrideHandler = func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/clipboard/latest" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","from":"phone","text":"` + secretText + `","created_at":"2026-12-14T11:50:00Z","expires_at":"2026-12-14T11:59:00Z"}`))
			return true
		}
		return false
	}
	time.Sleep(40 * time.Millisecond)
	if cur, _ := cb.CurrentText(); cur != "Local Safe" {
		t.Fatalf("expired message must not be written")
	}
	if nas.AckCount != 0 {
		t.Fatalf("expired message must not be ACKed")
	}
	nas.OverrideHandler = nil

	// 2. Persistent busy clipboard -> does NOT ACK, defers to pending.
	cb.SetBusyWriteAlways(true)
	msgBusy := nas.PhoneSend(secretText)
	obs.WaitNotification(t, func(n Notification) bool {
		return n.Kind == NotifyPendingReceive && n.PendingID == msgBusy.ID
	})
	if nas.AckCount != 0 {
		t.Fatalf("busy write must not ACK")
	}
	cb.SetBusyWriteAlways(false)

	// 3. Write failure AFTER EmptyClipboard -> immediate error notification, NO ACK!
	cb.SetFailWriteAfterEmpty(true)
	resLost := <-eng.TriggerManualReceive(msgBusy.ID)
	if resLost.Written || !errors.Is(resLost.Err, clipboard.ErrWriteAfterEmptyFailed) {
		t.Fatalf("expected ErrWriteAfterEmptyFailed, got %+v", resLost)
	}
	if nas.AckCount != 0 {
		t.Fatalf("failed write after empty must NOT ACK")
	}
	cb.SetFailWriteAfterEmpty(false)

	// 4. 401 unauthorized suspends network tasks and emits auth notification once.
	nas.OverrideHandler = func(w http.ResponseWriter, r *http.Request) bool {
		w.WriteHeader(http.StatusUnauthorized)
		return true
	}
	obs.WaitNotification(t, func(n Notification) bool { return n.Kind == NotifyAuthError })
	waitUntil(t, 2*time.Second, func() bool { return eng.Status().AuthSuspended }, "auth suspended")

	pollsAfterSuspend := nas.LatestCount
	time.Sleep(50 * time.Millisecond)
	if nas.LatestCount > pollsAfterSuspend+1 {
		t.Fatalf("polling should stop when authSuspended")
	}

	// 5. Verify zero leakage of clipboard text or Windows token across logs and notifications!
	logs := logBuf.String()
	if strings.Contains(logs, secretText) || strings.Contains(logs, nas.WindowsToken) {
		t.Fatalf("logs leaked sensitive data! logs=%s", logs)
	}
	for _, n := range obs.Notifications() {
		if strings.Contains(n.Message, secretText) || strings.Contains(n.Title, secretText) ||
			strings.Contains(n.Message, nas.WindowsToken) {
			t.Fatalf("notification leaked sensitive data: %+v", n)
		}
	}
}

func TestTLSCertErrorNeverSkipsVerifyAndNeverAcks(t *testing.T) {
	// Untrusted self-signed TLS server with default client transport.
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	client, err := api.NewClient(api.ClientOptions{
		ServerURL: srv.URL,
		Token:     "test_token_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ",
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	clk := newFakeClock(time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC))
	cb := clipboard.NewMockClipboard("Keep")
	obs := newTestObserver()

	eng := NewEngine(Options{Clipboard: cb, Clock: clk, Observer: obs})
	eng.Start(context.Background())
	defer eng.Stop()

	cfg := config.DefaultConfig()
	cfg.ServerURL = srv.URL
	cfg.AutoReceive = true
	eng.Reconfigure(client, cfg)

	obs.WaitNotification(t, func(n Notification) bool { return n.Kind == NotifyError })
	if st := eng.Status(); st.FaultKind != api.ErrKindTLS {
		t.Fatalf("expected ErrKindTLS fault, got %+v", st)
	}
}

type failingStateStore struct {
	saveCalls atomic.Int32
}

func (f *failingStateStore) LoadState(string) (config.State, error) { return config.State{}, nil }
func (f *failingStateStore) SaveState(config.State) error {
	f.saveCalls.Add(1)
	return errors.New("disk full")
}
func (f *failingStateStore) ClearState() error { return nil }

func TestSuspendResumeSeqUnavailableStateSaveFailureAndServerSwitch(t *testing.T) {
	clk := newFakeClock(time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC))
	nas1 := api.NewMockNAS(clk.Now)
	defer nas1.Close()
	nas2 := api.NewMockNAS(clk.Now)
	defer nas2.Close()

	client1, _ := nas1.NewWindowsClient()
	client2, _ := nas2.NewWindowsClient()
	cb := clipboard.NewMockClipboard("Init")
	failStore := &failingStateStore{}
	obs := newTestObserver()

	eng := NewEngine(Options{Clipboard: cb, StateStore: failStore, Clock: clk, Observer: obs})
	eng.Start(context.Background())
	defer eng.Stop()

	cfg := config.DefaultConfig()
	cfg.ServerURL = nas1.Server.URL
	cfg.AutoReceive = true
	eng.Reconfigure(client1, cfg)

	waitUntil(t, 2*time.Second, func() bool { return eng.Status().Online }, "online on nas1")

	// 1. State file write failure still sends ACK and records ID in memory!
	msg1 := nas1.PhoneSend("Write succeeds despite state.json error")
	waitUntil(t, 2*time.Second, func() bool {
		cur, _ := cb.CurrentText()
		return cur == "Write succeeds despite state.json error"
	}, "msg1 written")
	waitUntil(t, 2*time.Second, func() bool { return nas1.AckCount == 1 && nas1.LastAckID == msg1.ID }, "ACK still sent when state save fails")
	if failStore.saveCalls.Load() < 1 {
		t.Fatalf("expected SaveState to be attempted")
	}

	// 2. Suspend -> Resume -> existing message prompt-only!
	eng.OnSystemSuspend()
	msgResume := nas1.PhoneSend("Arrived during sleep")
	eng.OnSystemResume()
	obs.WaitNotification(t, func(n Notification) bool {
		return n.Kind == NotifyPendingReceive && n.PendingID == msgResume.ID
	})
	if cur, _ := cb.CurrentText(); cur != "Write succeeds despite state.json error" {
		t.Fatalf("resume message should not auto-overwrite: %q", cur)
	}
	nas1.SetWindowsInboxMessage(nil)
	waitUntil(t, 2*time.Second, func() bool { return eng.Status().PendingPromptID == "" }, "204 after resume")

	// 3. Sequence number unavailable -> auto-poll prompts only; manual receive succeeds!
	cb.SetSeqAvailable(false)
	msgNoSeq := nas1.PhoneSend("No seq number text")
	obs.WaitNotification(t, func(n Notification) bool {
		return n.Kind == NotifyPendingReceive && n.PendingID == msgNoSeq.ID
	})
	if cur, _ := cb.CurrentText(); cur == "No seq number text" {
		t.Fatalf("unavailable sequence number must not auto-write")
	}
	manualRes := <-eng.TriggerManualReceive(msgNoSeq.ID)
	if !manualRes.Written {
		t.Fatalf("manual receive should succeed even when seq unavailable: %+v", manualRes)
	}
	cb.SetSeqAvailable(true)

	// 4. Switching server URL clears pendingPromptID and lastWrittenID!
	msgPending := nas1.PhoneSend("Pending on nas1")
	eng.SetAutoReceive(false)
	eng.SetAutoReceive(true)
	obs.WaitNotification(t, func(n Notification) bool {
		return n.Kind == NotifyPendingReceive && n.PendingID == msgPending.ID
	})
	cfg.ServerURL = nas2.Server.URL
	eng.Reconfigure(client2, cfg)
	if st := eng.Status(); st.PendingPromptID != "" || st.LastWrittenID != "" {
		t.Fatalf("switching servers must clear pending/lastWritten state, got %+v", st)
	}

	// 5. 400 / 413 / 415 stop send immediately without retrying.
	for _, status := range []int{http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusUnsupportedMediaType} {
		var calls atomic.Int32
		nas2.OverrideHandler = func(w http.ResponseWriter, r *http.Request) bool {
			if r.Method == http.MethodPost && r.URL.Path == "/api/v1/clipboard" {
				calls.Add(1)
				w.WriteHeader(status)
				return true
			}
			return false
		}
		cb.SetLocalText("bad req test")
		res := <-eng.TriggerSend(nil)
		if res.Succeeded {
			t.Fatalf("status %d should fail send", status)
		}
		if calls.Load() != 1 {
			t.Fatalf("status %d must not retry, calls=%d", status, calls.Load())
		}
	}
}
