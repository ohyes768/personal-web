package sync

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"clipboard-sync-windows/internal/api"
	"clipboard-sync-windows/internal/clipboard"
	"clipboard-sync-windows/internal/config"
)

const (
	defaultSendDeadline = 30 * time.Second
	defaultAckTimeout   = 5 * time.Second
)

var (
	sendRetryBackoffs     = []time.Duration{1 * time.Second, 2 * time.Second, 4 * time.Second}
	pollTransientBackoffs = []time.Duration{2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 30 * time.Second}
	pollProtocolBackoffs  = []time.Duration{30 * time.Second, 60 * time.Second, 120 * time.Second}

	errWriteAbortedState           = errors.New("write aborted: sync state changed")
	errWriteExpired                = errors.New("write aborted: message expired")
	errWriteLocalChanged           = errors.New("write aborted: local clipboard changed during poll")
	errWriteLocalChangedAfterClick = errors.New("write aborted: local clipboard changed after click")
)

type sendJob struct {
	gen       uint64
	requestID string
	payload   []byte
	ctx       context.Context
	cancel    context.CancelFunc
	done      chan SendResult
}

type manualRecvReq struct {
	expectedID string
	seqAtClick clipboard.Sequence
	done       chan ReceiveResult
}

// Engine coordinates clipboard sending, serialized polling/receiving, deduplication,
// conflict prevention, retry budgets, and Windows session/power/network transitions.
type Engine struct {
	cb         clipboard.Clipboard
	stateStore StateStore
	clock      Clock
	logger     *slog.Logger
	observer   Observer

	newRequestID func() (string, error)
	sendDeadline time.Duration

	mu sync.Mutex

	// Lifecycle
	started bool
	stopped bool
	runCtx  context.Context
	cancel  context.CancelFunc
	wg      sync.WaitGroup
	ackWg   sync.WaitGroup

	// Runtime configuration & state
	client          APIClient
	serverURL       string
	pollInterval    time.Duration
	autoReceive     bool
	sessionActive   bool
	systemSuspended bool
	authSuspended   bool

	// Receive anti-overwrite & dedup state
	requirePromptOnNextValidPoll bool
	hadTransientDisconnect       bool
	online                       bool
	lastWrittenID                string
	pendingPromptID              string
	lastFaultKind                api.ErrorKind
	lastFaultMessage             string
	transientFailCount           int
	protocolFailCount            int
	pendingNextDelay             time.Duration
	forceImmediatePoll           bool

	// Active cancellations
	sendGen          uint64
	pendingSend      *sendJob
	activeSendCancel context.CancelFunc
	activeAutoCancel context.CancelFunc
	activeRecvCancel context.CancelFunc
	ackCtx           context.Context
	ackCancel        context.CancelFunc

	// Worker signaling
	sendWakeCh   chan struct{}
	recvWakeCh   chan struct{}
	manualRecvCh chan manualRecvReq
}

// Options configures an Engine.
type Options struct {
	Clipboard    clipboard.Clipboard
	StateStore   StateStore
	Clock        Clock
	Logger       *slog.Logger
	Observer     Observer
	NewRequestID func() (string, error)
	SendDeadline time.Duration
}

// NewEngine creates an Engine in stopped state; call Start to begin background loops.
func NewEngine(opts Options) *Engine {
	clk := opts.Clock
	if clk == nil {
		clk = RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	obs := opts.Observer
	if obs == nil {
		obs = ObserverFunc{}
	}
	idGen := opts.NewRequestID
	if idGen == nil {
		idGen = api.NewRequestID
	}
	deadline := opts.SendDeadline
	if deadline <= 0 {
		deadline = defaultSendDeadline
	}

	return &Engine{
		cb:                           opts.Clipboard,
		stateStore:                   opts.StateStore,
		clock:                        clk,
		logger:                       logger,
		observer:                     obs,
		newRequestID:                 idGen,
		sendDeadline:                 deadline,
		pollInterval:                 time.Duration(config.DefaultPollInterval) * time.Second,
		autoReceive:                  true,
		sessionActive:                true,
		requirePromptOnNextValidPoll: true,
		sendWakeCh:                   make(chan struct{}, 1),
		recvWakeCh:                   make(chan struct{}, 1),
		manualRecvCh:                 make(chan manualRecvReq, 4),
	}
}

// Start launches the background send and serialized receive worker goroutines.
func (e *Engine) Start(parent context.Context) {
	e.mu.Lock()
	if e.started || e.stopped {
		e.mu.Unlock()
		return
	}
	if parent == nil {
		parent = context.Background()
	}
	e.runCtx, e.cancel = context.WithCancel(parent)
	e.ackCtx, e.ackCancel = context.WithCancel(e.runCtx)
	e.started = true
	e.mu.Unlock()

	e.wg.Add(2)
	go e.sendLoop()
	go e.recvLoop()

	e.emitStatus()
}

// Stop cancels all in-flight sends, polls, and ACKs and waits for workers to exit.
// Local clipboard contents are never modified on exit.
func (e *Engine) Stop() {
	e.mu.Lock()
	if e.stopped {
		e.mu.Unlock()
		return
	}
	e.stopped = true
	if e.activeSendCancel != nil {
		e.activeSendCancel()
	}
	if e.pendingSend != nil {
		e.pendingSend.cancel()
		e.finishSendJob(e.pendingSend, SendResult{Superseded: true, Err: context.Canceled})
		e.pendingSend = nil
	}
	if e.activeAutoCancel != nil {
		e.activeAutoCancel()
	}
	if e.activeRecvCancel != nil {
		e.activeRecvCancel()
	}
	if e.ackCancel != nil {
		e.ackCancel()
	}
	if e.cancel != nil {
		e.cancel()
	}
	started := e.started
	e.mu.Unlock()

	if started {
		e.wg.Wait()
		e.ackWg.Wait()
	}
}

// Reconfigure applies updated config and API client.
// Changing server_url clears old server pending state and loads deduplication state for the new server.
func (e *Engine) Reconfigure(client APIClient, cfg config.Config) {
	e.mu.Lock()
	prevServer := e.serverURL
	newServer := ""
	if client != nil {
		newServer = client.BaseURL()
	}
	serverChanged := prevServer != newServer

	// Pause polling and cancel any in-flight operations bound to previous configuration
	// BEFORE loading persisted state from disk so recvLoop cannot poll newServer
	// before lastWrittenID is populated.
	e.client = nil
	if e.activeSendCancel != nil {
		e.activeSendCancel()
	}
	if e.pendingSend != nil {
		e.pendingSend.cancel()
		e.finishSendJob(e.pendingSend, SendResult{Superseded: true, Err: context.Canceled})
		e.pendingSend = nil
	}
	if e.activeAutoCancel != nil {
		e.activeAutoCancel()
	}
	if e.activeRecvCancel != nil {
		e.activeRecvCancel()
	}
	if e.ackCancel != nil {
		e.ackCancel()
	}
	stateStore := e.stateStore
	e.mu.Unlock()

	// Perform state disk I/O outside lock before exposing the new client to workers.
	var loadedLastWrittenID string
	if stateStore != nil {
		if serverChanged && prevServer != "" {
			if err := stateStore.ClearState(); err != nil {
				e.logger.Warn("clear previous server state failed", slog.String("err", err.Error()))
			}
		}
		if newServer != "" {
			st, err := stateStore.LoadState(newServer)
			if err != nil {
				e.logger.Warn("load state failed", slog.String("err", err.Error()))
			} else {
				loadedLastWrittenID = st.LastWrittenID
			}
		}
	}

	e.mu.Lock()
	if e.runCtx != nil {
		e.ackCtx, e.ackCancel = context.WithCancel(e.runCtx)
	}
	e.client = client
	e.serverURL = newServer
	if cfg.PollIntervalSeconds >= config.MinPollInterval {
		e.pollInterval = time.Duration(cfg.PollIntervalSeconds) * time.Second
	} else {
		e.pollInterval = time.Duration(config.DefaultPollInterval) * time.Second
	}
	e.autoReceive = cfg.AutoReceive
	e.authSuspended = false
	e.lastFaultKind = ""
	e.lastFaultMessage = ""
	e.transientFailCount = 0
	e.protocolFailCount = 0
	e.hadTransientDisconnect = false
	e.online = false
	e.requirePromptOnNextValidPoll = true
	e.forceImmediatePoll = true

	if serverChanged {
		e.pendingPromptID = ""
		e.lastWrittenID = loadedLastWrittenID
	} else if e.lastWrittenID == "" && loadedLastWrittenID != "" {
		e.lastWrittenID = loadedLastWrittenID
	}
	e.mu.Unlock()

	e.wakeRecv()
	e.emitStatus()
}

// Status returns a snapshot of the current engine status.
func (e *Engine) Status() StatusSnapshot {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.statusLocked()
}

func (e *Engine) statusLocked() StatusSnapshot {
	return StatusSnapshot{
		Configured:      e.client != nil,
		ServerURL:       e.serverURL,
		AutoReceive:     e.autoReceive,
		SessionActive:   e.sessionActive,
		SystemSuspended: e.systemSuspended,
		AuthSuspended:   e.authSuspended,
		Online:          e.online,
		FaultKind:       e.lastFaultKind,
		FaultMessage:    e.lastFaultMessage,
		PendingPromptID: e.pendingPromptID,
		LastWrittenID:   e.lastWrittenID,
	}
}

// SetAutoReceive toggles automatic polling and receiving.
// Pausing immediately cancels any in-flight auto-receive that has not written yet,
// while preserving manual send and manual receive.
func (e *Engine) SetAutoReceive(enabled bool) {
	e.mu.Lock()
	if e.autoReceive == enabled {
		e.mu.Unlock()
		return
	}
	e.autoReceive = enabled
	if !enabled {
		if e.activeAutoCancel != nil {
			e.activeAutoCancel()
		}
	} else {
		e.requirePromptOnNextValidPoll = true
		e.forceImmediatePoll = true
	}
	e.mu.Unlock()

	e.logger.Info("auto_receive changed", slog.Bool("enabled", enabled))
	e.wakeRecv()
	e.emitStatus()
}

// SetSessionActive handles Windows session lock/unlock and user switch events.
// When inactive, both automatic polling and manual send/receive are disabled and in-flight work is cancelled.
func (e *Engine) SetSessionActive(active bool) {
	e.mu.Lock()
	if e.sessionActive == active {
		e.mu.Unlock()
		return
	}
	e.sessionActive = active
	if !active {
		if e.activeSendCancel != nil {
			e.activeSendCancel()
		}
		if e.pendingSend != nil {
			e.pendingSend.cancel()
			e.finishSendJob(e.pendingSend, SendResult{Superseded: true, Err: context.Canceled})
			e.pendingSend = nil
		}
		if e.activeAutoCancel != nil {
			e.activeAutoCancel()
		}
		if e.activeRecvCancel != nil {
			e.activeRecvCancel()
		}
	} else {
		e.requirePromptOnNextValidPoll = true
		e.forceImmediatePoll = true
	}
	e.mu.Unlock()

	e.logger.Info("session active changed", slog.Bool("active", active))
	e.wakeRecv()
	e.emitStatus()
}

// OnSystemSuspend pauses work and cancels in-flight requests when Windows enters sleep/hibernate.
func (e *Engine) OnSystemSuspend() {
	e.mu.Lock()
	e.systemSuspended = true
	if e.activeSendCancel != nil {
		e.activeSendCancel()
	}
	if e.pendingSend != nil {
		e.pendingSend.cancel()
		e.finishSendJob(e.pendingSend, SendResult{Superseded: true, Err: context.Canceled})
		e.pendingSend = nil
	}
	if e.activeAutoCancel != nil {
		e.activeAutoCancel()
	}
	if e.activeRecvCancel != nil {
		e.activeRecvCancel()
	}
	e.mu.Unlock()

	e.logger.Info("system suspended")
	e.emitStatus()
}

// OnSystemResume resumes polling after wake with first-valid-query prompt-only protection.
func (e *Engine) OnSystemResume() {
	e.mu.Lock()
	e.systemSuspended = false
	e.requirePromptOnNextValidPoll = true
	e.transientFailCount = 0
	e.forceImmediatePoll = true
	e.mu.Unlock()

	e.logger.Info("system resumed")
	e.wakeRecv()
	e.emitStatus()
}

// OnNetworkRecovered schedules an immediate poll when Windows reports network availability.
func (e *Engine) OnNetworkRecovered() {
	e.mu.Lock()
	if e.hadTransientDisconnect || !e.online {
		e.requirePromptOnNextValidPoll = true
	}
	e.transientFailCount = 0
	e.protocolFailCount = 0
	e.forceImmediatePoll = true
	e.mu.Unlock()

	e.logger.Info("network recovered")
	e.wakeRecv()
}

// TriggerSend captures the current clipboard text snapshot and enqueues a send job.
// If initialSeq is non-nil, it is used to detect clipboard changes during busy capture retries.
// Returns a channel that receives the final SendResult (useful in tests; production callers may ignore it).
func (e *Engine) TriggerSend(initialSeq *clipboard.Sequence) <-chan SendResult {
	done := make(chan SendResult, 1)

	e.mu.Lock()
	if !e.started || e.stopped {
		e.mu.Unlock()
		done <- SendResult{Err: context.Canceled}
		return done
	}
	if !e.sessionActive || e.systemSuspended {
		e.mu.Unlock()
		done <- SendResult{Err: errors.New("session inactive")}
		return done
	}
	if e.client == nil {
		e.mu.Unlock()
		e.notify(Notification{
			Kind:    NotifyWarning,
			Title:   "尚未配置",
			Message: "请先在设置中填写服务地址和电脑令牌",
		})
		done <- SendResult{Err: errors.New("not configured")}
		return done
	}
	if e.authSuspended {
		e.mu.Unlock()
		e.notify(Notification{
			Kind:    NotifyAuthError,
			Title:   "认证失败",
			Message: "请检查令牌与代理配置并重新测试连接",
		})
		done <- SendResult{Err: errors.New("auth suspended")}
		return done
	}
	runCtx := e.runCtx
	e.mu.Unlock()

	// Capture clipboard snapshot in a short goroutine so caller (UI hotkey handler) never blocks.
	go func() {
		capCtx, capCancel := context.WithTimeout(runCtx, clipboard.DefaultRetryBudget+100*time.Millisecond)
		defer capCancel()

		snap, err := e.cb.ReadText(capCtx, initialSeq)
		if err != nil {
			e.handleCaptureError(err)
			done <- SendResult{Err: err}
			return
		}
		if err := api.ValidateText(snap.Text); err != nil {
			e.handleValidateSendError(err)
			done <- SendResult{Err: err}
			return
		}

		reqID, err := e.newRequestID()
		if err != nil {
			e.notify(Notification{
				Kind:    NotifyError,
				Title:   "发送失败",
				Message: "无法生成请求标识，请重试",
			})
			done <- SendResult{Err: err}
			return
		}
		payload, err := api.MarshalSendPayload(reqID, snap.Text)
		if err != nil {
			e.handleValidateSendError(err)
			done <- SendResult{Err: err}
			return
		}

		// Valid new send replaces any pending/retrying old send job.
		e.mu.Lock()
		if e.stopped || !e.sessionActive || e.systemSuspended || e.client == nil || e.authSuspended {
			e.mu.Unlock()
			done <- SendResult{Err: context.Canceled}
			return
		}
		e.sendGen++
		gen := e.sendGen
		if e.activeSendCancel != nil {
			e.activeSendCancel()
		}
		if e.pendingSend != nil {
			e.pendingSend.cancel()
			e.finishSendJob(e.pendingSend, SendResult{
				Accepted:   true,
				Superseded: true,
				RequestID:  e.pendingSend.requestID,
			})
		}
		jobCtx, jobCancel := context.WithCancel(e.runCtx)
		job := &sendJob{
			gen:       gen,
			requestID: reqID,
			payload:   payload,
			ctx:       jobCtx,
			cancel:    jobCancel,
			done:      done,
		}
		e.pendingSend = job
		e.mu.Unlock()

		e.wakeSend()
	}()

	return done
}

func (e *Engine) handleCaptureError(err error) {
	if errors.Is(err, context.Canceled) {
		return
	}
	var msg string
	switch {
	case errors.Is(err, clipboard.ErrSequenceChanged):
		msg = "剪贴板内容在读取期间已变化，请重新发送"
	case errors.Is(err, clipboard.ErrNoTextFormat):
		msg = "当前剪贴板无纯文本内容"
	case errors.Is(err, clipboard.ErrEmptyText):
		msg = "剪贴板内容为空，未发送"
	case errors.Is(err, clipboard.ErrTextTooLarge):
		msg = "剪贴板文本超过 256 KB 上限，未发送"
	case errors.Is(err, clipboard.ErrInvalidText):
		msg = "剪贴板文本包含不支持的字符，未发送"
	case errors.Is(err, clipboard.ErrBusy):
		msg = "剪贴板正被其他程序占用，请稍后重试"
	default:
		msg = "读取剪贴板失败，请重试"
	}
	e.logger.Warn("clipboard capture rejected", slog.String("reason", err.Error()))
	e.notify(Notification{Kind: NotifyWarning, Title: "未发送", Message: msg})
}

func (e *Engine) handleValidateSendError(err error) {
	var msg string
	switch {
	case errors.Is(err, api.ErrEmptyText):
		msg = "剪贴板内容为空，未发送"
	case errors.Is(err, api.ErrTextTooLarge):
		msg = "剪贴板文本超过 256 KB 上限，未发送"
	default:
		msg = "剪贴板文本格式不受支持，未发送"
	}
	e.logger.Warn("send text validation failed", slog.String("reason", err.Error()))
	e.notify(Notification{Kind: NotifyWarning, Title: "未发送", Message: msg})
}

// TriggerManualReceive triggers a serialized manual receive ("立即接收" or clicking a pending prompt).
// If expectedID is non-empty (from a notification click), receiving a different ID prompts the user
// to confirm again rather than overwriting with unexpected content.
func (e *Engine) TriggerManualReceive(expectedID string) <-chan ReceiveResult {
	done := make(chan ReceiveResult, 1)

	e.mu.Lock()
	if !e.started || e.stopped {
		e.mu.Unlock()
		done <- ReceiveResult{Err: context.Canceled}
		return done
	}
	if !e.sessionActive || e.systemSuspended {
		e.mu.Unlock()
		done <- ReceiveResult{Err: errors.New("session inactive")}
		return done
	}
	if e.client == nil {
		e.mu.Unlock()
		e.notify(Notification{
			Kind:    NotifyWarning,
			Title:   "尚未配置",
			Message: "请先在设置中填写服务地址和电脑令牌",
		})
		done <- ReceiveResult{Err: errors.New("not configured")}
		return done
	}
	if e.authSuspended {
		e.mu.Unlock()
		e.notify(Notification{
			Kind:    NotifyAuthError,
			Title:   "认证失败",
			Message: "请检查令牌与代理配置并重新测试连接",
		})
		done <- ReceiveResult{Err: errors.New("auth suspended")}
		return done
	}
	// Cancel any in-flight auto-poll so the manual receive executes promptly on the single receive lane.
	if e.activeAutoCancel != nil {
		e.activeAutoCancel()
	}
	e.mu.Unlock()

	// Record clipboard sequence at the moment the user clicked manual receive.
	seqAtClick := e.cb.SequenceNumber()
	req := manualRecvReq{
		expectedID: expectedID,
		seqAtClick: seqAtClick,
		done:       done,
	}

	select {
	case e.manualRecvCh <- req:
		e.wakeRecv()
	case <-e.runCtx.Done():
		done <- ReceiveResult{Err: context.Canceled}
	}
	return done
}

func (e *Engine) sendLoop() {
	defer e.wg.Done()
	for {
		select {
		case <-e.runCtx.Done():
			return
		case <-e.sendWakeCh:
		}

		for {
			e.mu.Lock()
			job := e.pendingSend
			if job == nil {
				e.mu.Unlock()
				break
			}
			e.pendingSend = nil
			e.activeSendCancel = job.cancel
			client := e.client
			e.mu.Unlock()

			res := e.executeSend(job, client)

			e.mu.Lock()
			if e.sendGen == job.gen {
				e.activeSendCancel = nil
			}
			e.mu.Unlock()

			job.cancel()
			e.finishSendJob(job, res)
		}
	}
}

func (e *Engine) executeSend(job *sendJob, client APIClient) SendResult {
	if client == nil {
		return SendResult{Accepted: true, RequestID: job.requestID, Err: errors.New("not configured")}
	}
	deadline := e.clock.Now().Add(e.sendDeadline)

	for attempt := 0; ; attempt++ {
		if job.ctx.Err() != nil {
			return SendResult{Accepted: true, Superseded: true, RequestID: job.requestID, Err: job.ctx.Err()}
		}

		remaining := deadline.Sub(e.clock.Now())
		if remaining <= 0 {
			e.notify(Notification{
				Kind:    NotifyWarning,
				Title:   "发送结果未确认",
				Message: "未确认发送结果，请检查手机",
			})
			return SendResult{Accepted: true, RequestID: job.requestID, Err: context.DeadlineExceeded}
		}

		// Bound each attempt to remaining send budget (Client also enforces 5s per-request timeout).
		attemptCtx := job.ctx
		var attemptCancel context.CancelFunc
		if remaining < api.DefaultRequestTimeout {
			attemptCtx, attemptCancel = context.WithTimeout(job.ctx, remaining)
		}

		start := e.clock.Now()
		rcpt, err := client.SendRawPayload(attemptCtx, job.payload)
		elapsed := e.clock.Now().Sub(start)
		if attemptCancel != nil {
			attemptCancel()
		}

		if err == nil {
			status := 201
			if rcpt.Deduplicated {
				status = 200
			}
			e.logger.Info("clipboard sent",
				slog.String("request_id", job.requestID),
				slog.String("msg_id", rcpt.ID),
				slog.Int("status", status),
				slog.Int64("elapsed_ms", elapsed.Milliseconds()),
			)
			e.notify(Notification{
				Kind:    NotifySuccess,
				Title:   "发送成功",
				Message: "已发送到 NAS",
			})
			return SendResult{
				Accepted:     true,
				Succeeded:    true,
				Deduplicated: rcpt.Deduplicated,
				RequestID:    job.requestID,
				MessageID:    rcpt.ID,
			}
		}

		// Check if cancelled/superseded by a newer send or shutdown/lock.
		if job.ctx.Err() != nil {
			return SendResult{Accepted: true, Superseded: true, RequestID: job.requestID, Err: job.ctx.Err()}
		}

		var ae *api.APIError
		kind := api.ErrKindTransient
		statusCode := 0
		var retryAfter time.Duration
		if errors.As(err, &ae) {
			kind = ae.Kind
			statusCode = ae.StatusCode
			retryAfter = ae.RetryAfter
		}

		e.logger.Warn("clipboard send attempt failed",
			slog.String("request_id", job.requestID),
			slog.Int("attempt", attempt+1),
			slog.String("error_kind", string(kind)),
			slog.Int("status", statusCode),
			slog.Int64("elapsed_ms", elapsed.Milliseconds()),
		)

		switch kind {
		case api.ErrKindBadRequest:
			msg := "发送失败：参数或格式错误"
			if statusCode == 413 {
				msg = "发送失败：文本超过服务端大小限制"
			} else if statusCode == 415 {
				msg = "发送失败：请求内容类型不被服务端接受"
			}
			e.notify(Notification{Kind: NotifyError, Title: "发送失败", Message: msg})
			return SendResult{Accepted: true, RequestID: job.requestID, Err: err}

		case api.ErrKindAuth:
			e.enterAuthSuspended("认证失败，请检查令牌与代理配置")
			return SendResult{Accepted: true, RequestID: job.requestID, Err: err}

		case api.ErrKindTLS:
			e.notify(Notification{Kind: NotifyError, Title: "发送失败", Message: "TLS 证书校验失败，请检查服务地址和证书"})
			return SendResult{Accepted: true, RequestID: job.requestID, Err: err}

		case api.ErrKindRedirect:
			e.notify(Notification{Kind: NotifyError, Title: "发送失败", Message: "服务端返回重定向，请检查地址与代理配置"})
			return SendResult{Accepted: true, RequestID: job.requestID, Err: err}

		case api.ErrKindNotFound, api.ErrKindProtocol:
			e.notify(Notification{Kind: NotifyError, Title: "发送失败", Message: "服务端接口或响应异常，请检查地址与 API 版本"})
			return SendResult{Accepted: true, RequestID: job.requestID, Err: err}

		case api.ErrKindRateLimited:
			delay := retryAfter
			if delay <= 0 {
				if attempt < len(sendRetryBackoffs) {
					delay = sendRetryBackoffs[attempt]
				} else {
					delay = sendRetryBackoffs[len(sendRetryBackoffs)-1]
				}
			}
			if attempt >= len(sendRetryBackoffs) || !e.clock.Now().Add(delay).Before(deadline) {
				e.notify(Notification{
					Kind:    NotifyWarning,
					Title:   "发送已停止",
					Message: "服务端限流且已超过发送时限，请稍后重试",
				})
				return SendResult{Accepted: true, RequestID: job.requestID, Err: err}
			}
			if sleepErr := e.clock.Sleep(job.ctx, delay); sleepErr != nil {
				return SendResult{Accepted: true, Superseded: true, RequestID: job.requestID, Err: sleepErr}
			}

		default: // ErrKindTransient (network / timeout / 5xx)
			if attempt >= len(sendRetryBackoffs) {
				e.notify(Notification{
					Kind:    NotifyWarning,
					Title:   "发送结果未确认",
					Message: "未确认发送结果，请检查手机",
				})
				return SendResult{Accepted: true, RequestID: job.requestID, Err: err}
			}
			delay := sendRetryBackoffs[attempt]
			if !e.clock.Now().Add(delay).Before(deadline) {
				e.notify(Notification{
					Kind:    NotifyWarning,
					Title:   "发送结果未确认",
					Message: "未确认发送结果，请检查手机",
				})
				return SendResult{Accepted: true, RequestID: job.requestID, Err: err}
			}
			if sleepErr := e.clock.Sleep(job.ctx, delay); sleepErr != nil {
				return SendResult{Accepted: true, Superseded: true, RequestID: job.requestID, Err: sleepErr}
			}
		}
	}
}

func (e *Engine) finishSendJob(job *sendJob, res SendResult) {
	if job == nil || job.done == nil {
		return
	}
	select {
	case job.done <- res:
	default:
	}
}

func (e *Engine) recvLoop() {
	defer e.wg.Done()

	for {
		if e.runCtx.Err() != nil {
			return
		}

		// Always drain manual receive requests first (priority over auto-poll).
		if e.drainManualReceive() {
			continue
		}

		// Determine if automatic polling is currently active.
		e.mu.Lock()
		canPoll := e.client != nil && e.autoReceive && e.sessionActive && !e.systemSuspended && !e.authSuspended
		immediate := e.forceImmediatePoll
		e.forceImmediatePoll = false
		nextDelay := e.pendingNextDelay
		e.pendingNextDelay = 0
		pollInterval := e.pollInterval
		e.mu.Unlock()

		if !canPoll {
			// Idle until woken by config/toggle/session/manual-receive/shutdown.
			select {
			case <-e.runCtx.Done():
				return
			case req := <-e.manualRecvCh:
				res := e.handleManualReceive(req)
				req.done <- res
			case <-e.recvWakeCh:
			}
			continue
		}

		if !immediate {
			wait := nextDelay
			if wait <= 0 {
				wait = pollInterval
			}
			// Wait interruptibly for either timer expiry, wakeup, manual receive, or shutdown.
			sleepCtx, sleepCancel := context.WithCancel(e.runCtx)
			sleepDone := make(chan error, 1)
			go func() {
				sleepDone <- e.clock.Sleep(sleepCtx, wait)
			}()

			interrupted := false
			select {
			case <-e.runCtx.Done():
				sleepCancel()
				<-sleepDone
				return
			case req := <-e.manualRecvCh:
				sleepCancel()
				<-sleepDone
				res := e.handleManualReceive(req)
				req.done <- res
				interrupted = true
			case <-e.recvWakeCh:
				sleepCancel()
				<-sleepDone
				interrupted = true
			case <-sleepDone:
				sleepCancel()
			}
			if interrupted {
				continue
			}
		}

		// Re-check manual requests right before firing auto-poll.
		if e.drainManualReceive() {
			continue
		}

		delay := e.handleAutoPoll()
		e.mu.Lock()
		if !e.forceImmediatePoll {
			e.pendingNextDelay = delay
		}
		e.mu.Unlock()
	}
}

func (e *Engine) drainManualReceive() bool {
	select {
	case req := <-e.manualRecvCh:
		res := e.handleManualReceive(req)
		req.done <- res
		return true
	default:
		return false
	}
}

func (e *Engine) handleAutoPoll() time.Duration {
	e.mu.Lock()
	if e.client == nil || !e.autoReceive || !e.sessionActive || e.systemSuspended || e.authSuspended {
		delay := e.pollInterval
		e.mu.Unlock()
		return delay
	}
	client := e.client
	serverURL := e.serverURL
	pollInterval := e.pollInterval
	pollCtx, pollCancel := context.WithCancel(e.runCtx)
	e.activeAutoCancel = pollCancel
	e.activeRecvCancel = pollCancel
	e.mu.Unlock()

	defer func() {
		pollCancel()
		e.mu.Lock()
		e.activeAutoCancel = nil
		e.activeRecvCancel = nil
		e.mu.Unlock()
	}()

	seqBefore := e.cb.SequenceNumber()
	start := e.clock.Now()
	msg, err := client.Latest(pollCtx)
	elapsed := e.clock.Now().Sub(start)

	if pollCtx.Err() != nil {
		return pollInterval
	}

	if err != nil {
		return e.handleAutoPollError(err, pollInterval, elapsed)
	}

	// Successful response (200 or 204): reset error state & check reconnect boundary.
	e.mu.Lock()
	wasDisconnected := e.hadTransientDisconnect
	e.hadTransientDisconnect = false
	e.transientFailCount = 0
	e.protocolFailCount = 0
	wasFault := e.lastFaultKind != ""
	wasOnline := e.online
	e.lastFaultKind = ""
	e.lastFaultMessage = ""
	e.online = true
	if wasDisconnected {
		e.requirePromptOnNextValidPoll = true
	}

	// 204 No Content: keep local clipboard unchanged, clear expired prompt, restore normal auto-receive.
	if msg == nil {
		changed := !wasOnline || wasFault || e.pendingPromptID != ""
		e.requirePromptOnNextValidPoll = false
		e.pendingPromptID = ""
		e.mu.Unlock()
		if changed {
			e.emitStatus()
		}
		return pollInterval
	}
	e.mu.Unlock()

	if !wasOnline || wasFault {
		e.emitStatus()
	}

	// Verify expiry using UTC clock before acting on message.
	if !e.clock.Now().UTC().Before(msg.ExpiresAt.UTC()) {
		e.logger.Warn("poll received expired message", slog.String("msg_id", msg.ID))
		return pollInterval
	}

	// Priority 1: Deduplication check (runs BEFORE first-query and conflict rules).
	e.mu.Lock()
	if e.serverURL != serverURL {
		e.mu.Unlock()
		return pollInterval
	}
	if msg.ID == e.lastWrittenID {
		e.mu.Unlock()
		e.logger.Info("duplicate message detected on poll, resending ack only",
			slog.String("msg_id", msg.ID),
			slog.Int64("elapsed_ms", elapsed.Milliseconds()),
		)
		e.dispatchAckAsync(client, serverURL, msg.ID)
		return pollInterval
	}

	// Priority 2: Already prompted ID -> silently skip without repeating notification.
	if msg.ID == e.pendingPromptID {
		e.requirePromptOnNextValidPoll = false
		e.mu.Unlock()
		return pollInterval
	}

	// Priority 3: First valid query after startup/unlock/resume/unpause/reconnect,
	// or clipboard sequence number unavailable -> prompt only, never auto-overwrite.
	if e.requirePromptOnNextValidPoll || !seqBefore.Available {
		e.requirePromptOnNextValidPoll = false
		e.pendingPromptID = msg.ID
		e.mu.Unlock()

		e.logger.Info("poll deferred to manual receive",
			slog.String("msg_id", msg.ID),
			slog.Bool("seq_available", seqBefore.Available),
		)
		e.notify(Notification{
			Kind:      NotifyPendingReceive,
			Title:     "手机有新内容",
			Message:   "手机有新内容，点击接收",
			PendingID: msg.ID,
		})
		e.emitStatus()
		return pollInterval
	}
	e.mu.Unlock()

	// Priority 4: Attempt automatic write while verifying state, expiry, and sequence inside OpenClipboard.
	writeErr := e.cb.WriteText(pollCtx, msg.Text, func(cur clipboard.Sequence) error {
		e.mu.Lock()
		allowed := e.autoReceive && e.sessionActive && !e.systemSuspended && !e.authSuspended && e.serverURL == serverURL
		e.mu.Unlock()
		if !allowed {
			return errWriteAbortedState
		}
		if !e.clock.Now().UTC().Before(msg.ExpiresAt.UTC()) {
			return errWriteExpired
		}
		if !cur.Available || cur.Value != seqBefore.Value {
			return errWriteLocalChanged
		}
		return nil
	})

	if writeErr == nil {
		e.onWriteSuccess(client, serverURL, msg.ID, elapsed)
		return pollInterval
	}

	switch {
	case errors.Is(writeErr, errWriteAbortedState), errors.Is(writeErr, errWriteExpired), errors.Is(writeErr, context.Canceled):
		// Clean abort; keep local clipboard and keep NAS message intact.
		return pollInterval

	case errors.Is(writeErr, errWriteLocalChanged):
		e.setPendingPrompt(serverURL, msg.ID, Notification{
			Kind:      NotifyPendingReceive,
			Title:     "手机有新内容",
			Message:   "检测到本地刚有新复制，已保留当前内容；手机有新内容，点击接收",
			PendingID: msg.ID,
		})
		return pollInterval

	case errors.Is(writeErr, clipboard.ErrBusy):
		e.setPendingPrompt(serverURL, msg.ID, Notification{
			Kind:      NotifyPendingReceive,
			Title:     "剪贴板被占用",
			Message:   "剪贴板正被其他程序占用，点击接收手机内容",
			PendingID: msg.ID,
		})
		return pollInterval

	case errors.Is(writeErr, clipboard.ErrWriteAfterEmptyFailed):
		e.logger.Error("clipboard write failed after EmptyClipboard", slog.String("msg_id", msg.ID))
		e.setPendingPrompt(serverURL, msg.ID, Notification{
			Kind:      NotifyError,
			Title:     "写入剪贴板失败",
			Message:   "写入剪贴板失败（原内容可能已清空），已保留手机消息，请手动重试",
			PendingID: msg.ID,
		})
		return pollInterval

	default:
		e.logger.Warn("clipboard write failed", slog.String("msg_id", msg.ID), slog.String("err", writeErr.Error()))
		e.setPendingPrompt(serverURL, msg.ID, Notification{
			Kind:      NotifyWarning,
			Title:     "写入剪贴板失败",
			Message:   "写入剪贴板失败，已保留手机消息，请点击重试",
			PendingID: msg.ID,
		})
		return pollInterval
	}
}

func (e *Engine) handleAutoPollError(err error, pollInterval time.Duration, elapsed time.Duration) time.Duration {
	var ae *api.APIError
	kind := api.ErrKindTransient
	statusCode := 0
	var retryAfter time.Duration
	if errors.As(err, &ae) {
		kind = ae.Kind
		statusCode = ae.StatusCode
		retryAfter = ae.RetryAfter
	}

	e.logger.Warn("poll failed",
		slog.String("error_kind", string(kind)),
		slog.Int("status", statusCode),
		slog.Int64("elapsed_ms", elapsed.Milliseconds()),
	)

	switch kind {
	case api.ErrKindAuth:
		e.enterAuthSuspended("认证失败（401/403），已暂停同步，请检查令牌与代理配置")
		return pollInterval

	case api.ErrKindRateLimited:
		e.mu.Lock()
		e.hadTransientDisconnect = true
		e.online = false
		idx := e.transientFailCount
		if idx >= len(pollTransientBackoffs) {
			idx = len(pollTransientBackoffs) - 1
		}
		e.transientFailCount++
		delay := pollTransientBackoffs[idx]
		if retryAfter > delay {
			delay = retryAfter
		}
		shouldNotify := e.lastFaultKind != kind
		e.lastFaultKind = kind
		e.lastFaultMessage = "请求频率受限，正在退避重试"
		e.mu.Unlock()
		if shouldNotify {
			e.emitStatus()
		}
		return delay

	case api.ErrKindTLS, api.ErrKindRedirect, api.ErrKindNotFound, api.ErrKindProtocol:
		e.mu.Lock()
		e.hadTransientDisconnect = true
		e.online = false
		idx := e.protocolFailCount
		if idx >= len(pollProtocolBackoffs) {
			idx = len(pollProtocolBackoffs) - 1
		}
		e.protocolFailCount++
		delay := pollProtocolBackoffs[idx]
		shouldNotify := e.lastFaultKind != kind
		e.lastFaultKind = kind
		msg := describeConfigFault(kind)
		e.lastFaultMessage = msg
		e.mu.Unlock()

		if shouldNotify {
			e.notify(Notification{
				Kind:    NotifyError,
				Title:   "服务异常",
				Message: msg,
			})
			e.emitStatus()
		}
		return delay

	default: // ErrKindTransient (offline / timeout / 5xx)
		e.mu.Lock()
		e.hadTransientDisconnect = true
		e.online = false
		idx := e.transientFailCount
		if idx >= len(pollTransientBackoffs) {
			idx = len(pollTransientBackoffs) - 1
		}
		e.transientFailCount++
		delay := pollTransientBackoffs[idx]
		shouldNotify := e.lastFaultKind != api.ErrKindTransient
		e.lastFaultKind = api.ErrKindTransient
		e.lastFaultMessage = "网络或服务暂不可达，后台退避重连中"
		e.mu.Unlock()

		if shouldNotify {
			// Background poll transient failures only update status/notify once on state transition.
			e.emitStatus()
		}
		return delay
	}
}

func (e *Engine) handleManualReceive(req manualRecvReq) ReceiveResult {
	e.mu.Lock()
	if e.client == nil || !e.sessionActive || e.systemSuspended || e.authSuspended {
		e.mu.Unlock()
		return ReceiveResult{Err: errors.New("receive unavailable")}
	}
	client := e.client
	serverURL := e.serverURL
	recvCtx, recvCancel := context.WithCancel(e.runCtx)
	e.activeRecvCancel = recvCancel
	e.mu.Unlock()

	defer func() {
		recvCancel()
		e.mu.Lock()
		e.activeRecvCancel = nil
		e.mu.Unlock()
	}()

	start := e.clock.Now()
	msg, err := client.Latest(recvCtx)
	elapsed := e.clock.Now().Sub(start)

	if recvCtx.Err() != nil {
		return ReceiveResult{Err: recvCtx.Err()}
	}

	if err != nil {
		var ae *api.APIError
		kind := api.ErrKindTransient
		statusCode := 0
		if errors.As(err, &ae) {
			kind = ae.Kind
			statusCode = ae.StatusCode
		}
		e.logger.Warn("manual receive failed",
			slog.String("error_kind", string(kind)),
			slog.Int("status", statusCode),
			slog.Int64("elapsed_ms", elapsed.Milliseconds()),
		)
		if kind == api.ErrKindAuth {
			e.enterAuthSuspended("认证失败（401/403），已暂停同步，请检查令牌与代理配置")
		} else {
			e.notify(Notification{
				Kind:    NotifyError,
				Title:   "接收失败",
				Message: describeManualReceiveError(kind),
			})
		}
		return ReceiveResult{Err: err}
	}

	e.mu.Lock()
	e.hadTransientDisconnect = false
	e.transientFailCount = 0
	e.protocolFailCount = 0
	e.lastFaultKind = ""
	e.lastFaultMessage = ""
	e.online = true
	e.mu.Unlock()

	if msg == nil {
		e.mu.Lock()
		if e.serverURL == serverURL {
			e.pendingPromptID = ""
			e.requirePromptOnNextValidPoll = false
		}
		e.mu.Unlock()
		e.notify(Notification{
			Kind:    NotifyInfo,
			Title:   "暂无消息",
			Message: "暂无来自手机的新消息",
		})
		e.emitStatus()
		return ReceiveResult{NoMessage: true}
	}

	// Verify UTC expiry.
	if !e.clock.Now().UTC().Before(msg.ExpiresAt.UTC()) {
		e.mu.Lock()
		if e.pendingPromptID == msg.ID {
			e.pendingPromptID = ""
		}
		e.mu.Unlock()
		e.notify(Notification{
			Kind:    NotifyInfo,
			Title:   "消息已过期",
			Message: "手机消息已过期，请重新发送",
		})
		e.emitStatus()
		return ReceiveResult{NoMessage: true}
	}

	// Priority 1: Deduplication check.
	e.mu.Lock()
	if e.serverURL != serverURL {
		e.mu.Unlock()
		return ReceiveResult{Err: context.Canceled}
	}
	if msg.ID == e.lastWrittenID {
		e.pendingPromptID = ""
		e.mu.Unlock()
		e.dispatchAckAsync(client, serverURL, msg.ID)
		e.notify(Notification{
			Kind:    NotifyInfo,
			Title:   "已接收",
			Message: "该内容已写入剪贴板",
		})
		e.emitStatus()
		return ReceiveResult{DedupAck: true, MessageID: msg.ID}
	}
	e.mu.Unlock()

	// If triggered from a prompt toast remembering a specific ID, verify ID didn't change.
	if req.expectedID != "" && msg.ID != req.expectedID {
		e.setPendingPrompt(serverURL, msg.ID, Notification{
			Kind:      NotifyPendingReceive,
			Title:     "手机有更新内容",
			Message:   "手机已有更新内容，请再次点击确认接收",
			PendingID: msg.ID,
		})
		return ReceiveResult{PromptOnly: true, MessageID: msg.ID}
	}

	// Manual write: allowed to overwrite clipboard content from BEFORE the click,
	// but MUST abort if local clipboard changed AFTER the click.
	writeErr := e.cb.WriteText(recvCtx, msg.Text, func(cur clipboard.Sequence) error {
		e.mu.Lock()
		allowed := e.sessionActive && !e.systemSuspended && !e.authSuspended && e.serverURL == serverURL
		e.mu.Unlock()
		if !allowed {
			return errWriteAbortedState
		}
		if !e.clock.Now().UTC().Before(msg.ExpiresAt.UTC()) {
			return errWriteExpired
		}
		if req.seqAtClick.Available && (!cur.Available || cur.Value != req.seqAtClick.Value) {
			return errWriteLocalChangedAfterClick
		}
		return nil
	})

	if writeErr == nil {
		e.onWriteSuccess(client, serverURL, msg.ID, elapsed)
		return ReceiveResult{Written: true, MessageID: msg.ID}
	}

	switch {
	case errors.Is(writeErr, errWriteLocalChangedAfterClick):
		e.setPendingPrompt(serverURL, msg.ID, Notification{
			Kind:      NotifyPendingReceive,
			Title:     "本地剪贴板已变化",
			Message:   "点击后本地剪贴板又发生了变化，已中止写入，请重试",
			PendingID: msg.ID,
		})
		return ReceiveResult{PromptOnly: true, MessageID: msg.ID, Err: writeErr}

	case errors.Is(writeErr, clipboard.ErrWriteAfterEmptyFailed):
		e.logger.Error("manual clipboard write failed after EmptyClipboard", slog.String("msg_id", msg.ID))
		e.setPendingPrompt(serverURL, msg.ID, Notification{
			Kind:      NotifyError,
			Title:     "写入剪贴板失败",
			Message:   "写入剪贴板失败（原内容可能已清空），已保留手机消息，请重试",
			PendingID: msg.ID,
		})
		return ReceiveResult{MessageID: msg.ID, Err: writeErr}

	case errors.Is(writeErr, clipboard.ErrBusy):
		e.setPendingPrompt(serverURL, msg.ID, Notification{
			Kind:      NotifyWarning,
			Title:     "剪贴板被占用",
			Message:   "剪贴板正被占用，请稍后重试接收",
			PendingID: msg.ID,
		})
		return ReceiveResult{MessageID: msg.ID, Err: writeErr}

	default:
		if !errors.Is(writeErr, context.Canceled) {
			e.notify(Notification{
				Kind:    NotifyWarning,
				Title:   "接收未完成",
				Message: "写入剪贴板失败，已保留手机消息，请重试",
			})
		}
		return ReceiveResult{MessageID: msg.ID, Err: writeErr}
	}
}

func (e *Engine) onWriteSuccess(client APIClient, serverURL, msgID string, elapsed time.Duration) {
	// 1. Record in memory immediately before saving state or sending ACK.
	e.mu.Lock()
	if e.serverURL == serverURL {
		e.lastWrittenID = msgID
		e.pendingPromptID = ""
		e.requirePromptOnNextValidPoll = false
	}
	stateStore := e.stateStore
	e.mu.Unlock()

	// 2. Atomically persist state.json. If saving fails, log sanitized warning and STILL attempt ACK.
	if stateStore != nil {
		if err := stateStore.SaveState(config.State{
			ServerID:      serverURL,
			LastWrittenID: msgID,
		}); err != nil {
			e.logger.Warn("save state.json failed after clipboard write",
				slog.String("msg_id", msgID),
				slog.String("err", err.Error()),
			)
		}
	}

	e.logger.Info("clipboard received and written",
		slog.String("msg_id", msgID),
		slog.Int64("elapsed_ms", elapsed.Milliseconds()),
	)
	e.notify(Notification{
		Kind:    NotifySuccess,
		Title:   "已从手机接收",
		Message: "已从手机接收，可直接按 Ctrl+V 粘贴",
	})
	e.emitStatus()

	// 3. Fire ACK without blocking the next poll.
	e.dispatchAckAsync(client, serverURL, msgID)
}

func (e *Engine) dispatchAckAsync(client APIClient, serverURL, msgID string) {
	e.mu.Lock()
	if e.stopped || e.ackCtx == nil {
		e.mu.Unlock()
		return
	}
	baseCtx := e.ackCtx
	e.ackWg.Add(1)
	e.mu.Unlock()

	go func() {
		defer e.ackWg.Done()
		ctx, cancel := context.WithTimeout(baseCtx, defaultAckTimeout)
		defer cancel()

		start := e.clock.Now()
		err := client.Ack(ctx, msgID)
		elapsed := e.clock.Now().Sub(start)
		if err != nil {
			if ctx.Err() == context.Canceled {
				return
			}
			var ae *api.APIError
			kind := api.ErrKindTransient
			status := 0
			if errors.As(err, &ae) {
				kind = ae.Kind
				status = ae.StatusCode
			}
			e.logger.Warn("ack failed (will dedup on next poll if needed)",
				slog.String("msg_id", msgID),
				slog.String("error_kind", string(kind)),
				slog.Int("status", status),
				slog.Int64("elapsed_ms", elapsed.Milliseconds()),
			)
			if kind == api.ErrKindAuth {
				e.mu.Lock()
				sameServer := e.serverURL == serverURL
				e.mu.Unlock()
				if sameServer {
					e.enterAuthSuspended("认证失败（401/403），已暂停同步，请检查令牌与代理配置")
				}
			}
			return
		}
		e.logger.Info("ack succeeded",
			slog.String("msg_id", msgID),
			slog.Int("status", 204),
			slog.Int64("elapsed_ms", elapsed.Milliseconds()),
		)
	}()
}

func (e *Engine) setPendingPrompt(serverURL, msgID string, n Notification) {
	e.mu.Lock()
	if e.serverURL != serverURL {
		e.mu.Unlock()
		return
	}
	e.pendingPromptID = msgID
	e.mu.Unlock()

	e.notify(n)
	e.emitStatus()
}

func (e *Engine) enterAuthSuspended(message string) {
	e.mu.Lock()
	already := e.authSuspended
	e.authSuspended = true
	e.online = false
	e.lastFaultKind = api.ErrKindAuth
	e.lastFaultMessage = message
	if e.activeAutoCancel != nil {
		e.activeAutoCancel()
	}
	if e.activeSendCancel != nil {
		e.activeSendCancel()
	}
	e.mu.Unlock()

	if !already {
		e.notify(Notification{
			Kind:    NotifyAuthError,
			Title:   "认证失败",
			Message: message,
		})
	}
	e.emitStatus()
}

func (e *Engine) wakeSend() {
	select {
	case e.sendWakeCh <- struct{}{}:
	default:
	}
}

func (e *Engine) wakeRecv() {
	select {
	case e.recvWakeCh <- struct{}{}:
	default:
	}
}

func (e *Engine) notify(n Notification) {
	if e.observer != nil {
		e.observer.OnNotify(n)
	}
}

func (e *Engine) emitStatus() {
	if e.observer != nil {
		e.observer.OnStatusChange(e.Status())
	}
}

func describeConfigFault(kind api.ErrorKind) string {
	switch kind {
	case api.ErrKindTLS:
		return "TLS 证书校验失败，请检查服务地址与证书配置"
	case api.ErrKindRedirect:
		return "服务端返回重定向，请检查服务地址与代理配置"
	case api.ErrKindNotFound:
		return "接口返回 404，请检查服务地址与 API 版本"
	default:
		return "服务端响应异常，请检查服务地址、代理或 API 版本"
	}
}

func describeManualReceiveError(kind api.ErrorKind) string {
	switch kind {
	case api.ErrKindTLS:
		return "TLS 证书校验失败，请检查服务地址与证书"
	case api.ErrKindRedirect:
		return "服务端返回重定向，请检查地址与代理配置"
	case api.ErrKindNotFound, api.ErrKindProtocol:
		return "服务端接口或响应异常，请检查地址与 API 版本"
	case api.ErrKindRateLimited:
		return "请求过于频繁，请稍后重试"
	default:
		return "连接 NAS 超时或网络不可达，请稍后重试"
	}
}
