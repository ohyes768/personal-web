package ntfy

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// FixedPayload is the only body ever published to ntfy.
	// It contains no clipboard text, token, or download URL.
	FixedPayload = "clipboard_available"

	DefaultAttemptTimeout = 3 * time.Second
	DefaultMaxRetryAfter  = 60 * time.Second
)

// DefaultRetryDelays implements the 2s / 5s / 15s backoff schedule from the spec.
var DefaultRetryDelays = []time.Duration{
	2 * time.Second,
	5 * time.Second,
	15 * time.Second,
}

// Publisher triggers an asynchronous notification for a newly written phone message.
type Publisher interface {
	Notify(messageID string)
	Close(ctx context.Context) error
}

// NoopPublisher is used when NTFY_ENABLED=false.
type NoopPublisher struct{}

func (NoopPublisher) Notify(string)               {}
func (NoopPublisher) Close(context.Context) error { return nil }

// Options configures a Notifier.
type Options struct {
	BaseURL        string
	Topic          string
	Token          string
	HTTPClient     *http.Client
	AttemptTimeout time.Duration
	RetryDelays    []time.Duration
	MaxRetryAfter  time.Duration
	IsActive       func(messageID string) bool
	Now            func() time.Time
	Logger         *slog.Logger
}

// Notifier asynchronously publishes fixed notifications to ntfy with single-slot
// coalescing and retry backoff.
type Notifier struct {
	endpoint       string
	token          string
	client         *http.Client
	attemptTimeout time.Duration
	retryDelays    []time.Duration
	maxRetryAfter  time.Duration
	isActive       func(messageID string) bool
	now            func() time.Time
	logger         *slog.Logger

	ctx    context.Context
	cancel context.CancelFunc
	wakeCh chan struct{}
	done   chan struct{}

	mu         sync.Mutex
	closed     bool
	pendingID  string
	hasPending bool
	waitCancel context.CancelFunc
}

// New creates and starts a background ntfy Notifier worker.
func New(opts Options) *Notifier {
	attemptTimeout := opts.AttemptTimeout
	if attemptTimeout <= 0 {
		attemptTimeout = DefaultAttemptTimeout
	}
	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{}
	}
	var delays []time.Duration
	if opts.RetryDelays != nil {
		delays = append([]time.Duration(nil), opts.RetryDelays...)
	} else {
		delays = append([]time.Duration(nil), DefaultRetryDelays...)
	}
	maxRetryAfter := opts.MaxRetryAfter
	if maxRetryAfter <= 0 {
		maxRetryAfter = DefaultMaxRetryAfter
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}

	ctx, cancel := context.WithCancel(context.Background())
	n := &Notifier{
		endpoint:       strings.TrimRight(opts.BaseURL, "/") + "/" + opts.Topic,
		token:          opts.Token,
		client:         client,
		attemptTimeout: attemptTimeout,
		retryDelays:    delays,
		maxRetryAfter:  maxRetryAfter,
		isActive:       opts.IsActive,
		now:            nowFn,
		logger:         logger,
		ctx:            ctx,
		cancel:         cancel,
		wakeCh:         make(chan struct{}, 1),
		done:           make(chan struct{}),
	}

	go n.loop()
	return n
}

// Notify enqueues a notification for messageID, coalescing any older pending notification
// and interrupting any in-progress retry wait for a superseded message.
func (n *Notifier) Notify(messageID string) {
	n.mu.Lock()
	if n.closed {
		n.mu.Unlock()
		return
	}
	n.pendingID = messageID
	n.hasPending = true
	cancelWait := n.waitCancel
	n.mu.Unlock()

	if cancelWait != nil {
		cancelWait()
	}
	select {
	case n.wakeCh <- struct{}{}:
	default:
	}
}

// Close stops the background worker and waits for it to exit or ctx to expire.
func (n *Notifier) Close(ctx context.Context) error {
	n.mu.Lock()
	n.closed = true
	n.hasPending = false
	n.pendingID = ""
	cancelWait := n.waitCancel
	n.mu.Unlock()

	if cancelWait != nil {
		cancelWait()
	}
	n.cancel()

	select {
	case <-n.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (n *Notifier) popPending() (string, bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if !n.hasPending {
		return "", false
	}
	id := n.pendingID
	n.pendingID = ""
	n.hasPending = false
	return id, true
}

func (n *Notifier) hasNewerPending() bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.hasPending
}

func (n *Notifier) loop() {
	defer close(n.done)
	for {
		if n.ctx.Err() != nil {
			return
		}
		msgID, ok := n.popPending()
		if !ok {
			select {
			case <-n.ctx.Done():
				return
			case <-n.wakeCh:
				continue
			}
		}
		n.deliver(msgID)
	}
}

type publishResult struct {
	ok         bool
	retryable  bool
	category   string
	status     int
	retryAfter time.Duration
}

func (n *Notifier) deliver(msgID string) {
	totalAttempts := 1 + len(n.retryDelays)
	for attempt := 0; attempt < totalAttempts; attempt++ {
		if n.ctx.Err() != nil || n.hasNewerPending() {
			return
		}
		if n.isActive != nil && !n.isActive(msgID) {
			return
		}

		res := n.publishOnce()
		if res.ok {
			return
		}
		if n.ctx.Err() != nil {
			return
		}

		hasMoreAttempts := attempt < len(n.retryDelays)
		willRetry := res.retryable && hasMoreAttempts && !n.hasNewerPending()
		n.logger.Warn("ntfy notification failed",
			"category", res.category,
			"status", res.status,
			"attempt", attempt+1,
			"message_id", msgID,
			"will_retry", willRetry,
		)

		if !willRetry {
			return
		}

		delay := n.retryDelays[attempt]
		if res.retryAfter > delay {
			delay = res.retryAfter
		}
		if n.maxRetryAfter > 0 && delay > n.maxRetryAfter {
			delay = n.maxRetryAfter
		}
		if !n.sleepInterruptible(delay) {
			return
		}
	}
}

func (n *Notifier) publishOnce() publishResult {
	reqCtx, cancel := context.WithTimeout(n.ctx, n.attemptTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, n.endpoint, strings.NewReader(FixedPayload))
	if err != nil {
		return publishResult{retryable: false, category: "request_build_error"}
	}
	req.Header.Set("Authorization", "Bearer "+n.token)
	req.Header.Set("Content-Type", "text/plain; charset=utf-8")

	resp, err := n.client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || isNetTimeout(err) {
			return publishResult{retryable: true, category: "timeout"}
		}
		if errors.Is(err, context.Canceled) && n.ctx.Err() != nil {
			return publishResult{retryable: false, category: "canceled"}
		}
		return publishResult{retryable: true, category: "network_error"}
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()

	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return publishResult{ok: true, status: resp.StatusCode}
	case resp.StatusCode == http.StatusTooManyRequests:
		return publishResult{
			retryable:  true,
			category:   "rate_limited",
			status:     resp.StatusCode,
			retryAfter: parseRetryAfter(resp.Header.Get("Retry-After"), n.now()),
		}
	case resp.StatusCode >= 500:
		return publishResult{
			retryable:  true,
			category:   "server_error",
			status:     resp.StatusCode,
			retryAfter: parseRetryAfter(resp.Header.Get("Retry-After"), n.now()),
		}
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return publishResult{
			retryable: false,
			category:  "auth_error",
			status:    resp.StatusCode,
		}
	default:
		return publishResult{
			retryable: false,
			category:  "client_error",
			status:    resp.StatusCode,
		}
	}
}

func (n *Notifier) sleepInterruptible(d time.Duration) bool {
	if d <= 0 {
		return n.ctx.Err() == nil && !n.hasNewerPending()
	}

	waitCtx, waitCancel := context.WithCancel(n.ctx)
	n.mu.Lock()
	if n.closed || n.hasPending {
		n.mu.Unlock()
		waitCancel()
		return false
	}
	n.waitCancel = waitCancel
	n.mu.Unlock()

	defer func() {
		n.mu.Lock()
		n.waitCancel = nil
		n.mu.Unlock()
		waitCancel()
	}()

	timer := time.NewTimer(d)
	defer timer.Stop()

	select {
	case <-timer.C:
		return n.ctx.Err() == nil && !n.hasNewerPending()
	case <-waitCtx.Done():
		return false
	}
}

func isNetTimeout(err error) bool {
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func parseRetryAfter(header string, now time.Time) time.Duration {
	header = strings.TrimSpace(header)
	if header == "" {
		return 0
	}
	if secs, err := strconv.Atoi(header); err == nil {
		if secs <= 0 {
			return 0
		}
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(header); err == nil {
		d := t.Sub(now)
		if d <= 0 {
			return 0
		}
		return d
	}
	return 0
}
