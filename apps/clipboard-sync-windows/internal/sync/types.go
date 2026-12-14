package sync

import (
	"context"
	"time"

	"clipboard-sync-windows/internal/api"
	"clipboard-sync-windows/internal/config"
)

// APIClient is the subset of *api.Client used by the sync Engine.
type APIClient interface {
	BaseURL() string
	SendRawPayload(ctx context.Context, payload []byte) (api.Receipt, error)
	Latest(ctx context.Context) (*api.Message, error)
	Ack(ctx context.Context, id string) error
	TestConnection(ctx context.Context) error
}

// StateStore persists minimal deduplication state (server_id + last_written_id).
type StateStore interface {
	LoadState(serverURL string) (config.State, error)
	SaveState(st config.State) error
	ClearState() error
}

// Clock abstracts time and interruptible sleep for deterministic testing.
type Clock interface {
	Now() time.Time
	Sleep(ctx context.Context, d time.Duration) error
}

// RealClock implements Clock using standard library time.
type RealClock struct{}

func (RealClock) Now() time.Time { return time.Now() }

func (RealClock) Sleep(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// NotificationKind classifies tray / UI notifications.
type NotificationKind string

const (
	NotifyInfo           NotificationKind = "info"
	NotifySuccess        NotificationKind = "success"
	NotifyPendingReceive NotificationKind = "pending_receive"
	NotifyWarning        NotificationKind = "warning"
	NotifyError          NotificationKind = "error"
	NotifyAuthError      NotificationKind = "auth_error"
)

// Notification is a sanitized user-facing event emitted by the Engine.
// It never contains clipboard text or credentials.
type Notification struct {
	Kind      NotificationKind
	Title     string
	Message   string
	PendingID string // Populated for NotifyPendingReceive (and failed write retries)
}

// StatusSnapshot summarizes the Engine state for the tray icon, tooltip, and menu.
type StatusSnapshot struct {
	Configured      bool
	ServerURL       string
	AutoReceive     bool
	SessionActive   bool
	SystemSuspended bool
	AuthSuspended   bool
	Online          bool
	FaultKind       api.ErrorKind
	FaultMessage    string
	PendingPromptID string
	LastWrittenID   string
}

// Observer receives asynchronous Engine notifications and state transitions.
type Observer interface {
	OnNotify(n Notification)
	OnStatusChange(st StatusSnapshot)
}

// ObserverFunc adapts plain callbacks into Observer.
type ObserverFunc struct {
	NotifyFunc func(n Notification)
	StatusFunc func(st StatusSnapshot)
}

func (o ObserverFunc) OnNotify(n Notification) {
	if o.NotifyFunc != nil {
		o.NotifyFunc(n)
	}
}

func (o ObserverFunc) OnStatusChange(st StatusSnapshot) {
	if o.StatusFunc != nil {
		o.StatusFunc(st)
	}
}

// SendResult reports the outcome of one TriggerSend invocation (for tests/logging).
type SendResult struct {
	Accepted     bool
	Succeeded    bool
	Deduplicated bool
	Superseded   bool
	RequestID    string
	MessageID    string
	Err          error
}

// ReceiveResult reports the outcome of one manual receive operation.
type ReceiveResult struct {
	Written    bool
	NoMessage  bool
	PromptOnly bool
	DedupAck   bool
	MessageID  string
	Err        error
}
