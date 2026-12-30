// xinjia-inbox：「信夹」NAS 消息后端（独立 Go 服务，纯 Go SQLite，7 天留存）。
//
// 子命令：
//
//	serve        启动 HTTP 服务（优雅停机）
//	healthcheck  内建探活（容器 HEALTHCHECK 使用，检查 /health 与 SQLite 连通性）
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"xinjia-inbox/internal/config"
	"xinjia-inbox/internal/httpapi"
	"xinjia-inbox/internal/ntfy"
	"xinjia-inbox/internal/ratelimit"
	"xinjia-inbox/internal/store"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		return runServe(nil, stderr)
	}
	switch args[0] {
	case "serve":
		return runServe(args[1:], stderr)
	case "healthcheck":
		return runHealthcheck(args[1:], stderr)
	case "-h", "--help", "help":
		printUsage(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, "unknown subcommand %q\n", args[0])
		printUsage(stderr)
		return 2
	}
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, "Usage: xinjia-inbox [serve|healthcheck] [flags]")
}

func runServe(args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(stderr)
	if err := fs.Parse(args); err != nil {
		return 2
	}

	logger := slog.New(slog.NewJSONHandler(stderr, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	}))

	cfg, err := config.Load()
	if err != nil {
		logger.Error("invalid configuration", "error", err.Error())
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err := serve(ctx, cfg, logger, nil); err != nil {
		logger.Error("server exited with error", "error", err.Error())
		return 1
	}
	return 0
}

func serve(ctx context.Context, cfg config.Config, logger *slog.Logger, onReady func(addr string)) error {
	st, err := store.Open(store.Options{
		DBPath:    cfg.DBPath,
		Retention: cfg.RetentionTTL,
		Logger:    logger,
	})
	if err != nil {
		return fmt.Errorf("open store: %w", err)
	}
	defer func() {
		if err := st.Close(); err != nil {
			logger.Warn("store close failed", "error", err.Error())
		}
	}()

	// 后台 7 天清理协程：每 10 分钟一次，服务停机时退出。
	retentionCtx, cancelRetention := context.WithCancel(context.Background())
	retentionDone := st.StartRetentionLoop(retentionCtx, cfg.RetentionInterval)
	defer func() {
		cancelRetention()
		<-retentionDone
	}()

	var publisher ntfy.Publisher = ntfy.NoopPublisher{}
	if cfg.NtfyEnabled {
		publisher = ntfy.New(ntfy.Options{
			BaseURL: cfg.NtfyBaseURL,
			Topic:   cfg.NtfyTopic,
			Token:   cfg.NtfyToken,
			Logger:  logger,
		})
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
		defer cancel()
		_ = publisher.Close(closeCtx)
	}()

	writeLimiter := ratelimit.New(1.0, 20, nil)
	phoneLimiter := ratelimit.New(5.0, 60, nil)

	handler := httpapi.New(httpapi.Options{
		Store:        st,
		Notifier:     publisher,
		WriteToken:   cfg.WriteToken,
		PhoneToken:   cfg.PhoneToken,
		MaxBodyBytes: cfg.MaxBodyBytes,
		WriteLimiter: writeLimiter,
		ReadLimiter:  phoneLimiter,
		Logger:       logger,
	})

	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", cfg.ListenAddr, err)
	}

	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}

	logger.Info("xinjia-inbox listening", "addr", ln.Addr().String(), "cfg", cfg)
	if onReady != nil {
		onReady(ln.Addr().String())
	}

	errCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		logger.Info("xinjia-inbox shutting down")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			return fmt.Errorf("http shutdown: %w", err)
		}
		return <-errCh
	}
}

func defaultHealthcheckURL() string {
	if v := strings.TrimSpace(os.Getenv("HEALTHCHECK_URL")); v != "" {
		return v
	}
	listen := strings.TrimSpace(os.Getenv("LISTEN_ADDR"))
	if listen == "" {
		listen = config.DefaultListenAddr
	}
	host, port, err := net.SplitHostPort(listen)
	if err != nil || port == "" {
		return "http://127.0.0.1:8081/health"
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port) + "/health"
}

func runHealthcheck(args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("healthcheck", flag.ContinueOnError)
	fs.SetOutput(stderr)
	targetURL := fs.String("url", defaultHealthcheckURL(), "healthcheck endpoint URL")
	timeout := fs.Duration("timeout", 3*time.Second, "request timeout")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	if err := checkHealth(*targetURL, *timeout); err != nil {
		fmt.Fprintf(stderr, "healthcheck failed: %v\n", err)
		return 1
	}
	return 0
}

func checkHealth(targetURL string, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("unexpected status %d", resp.StatusCode)
	}
	var payload struct {
		Status string `json:"status"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&payload); err != nil {
		return fmt.Errorf("decode health response: %w", err)
	}
	if payload.Status != "ok" {
		return fmt.Errorf("unexpected health status %q", payload.Status)
	}
	return nil
}
