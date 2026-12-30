// Package store 基于 modernc.org/sqlite（纯 Go、零 CGO）实现消息存储：
// meta 表 instance_id、messages 表幂等写入、7 天留存过滤与后台清理。
//
// 留存策略（设计文档 3.2）：
//   - 读取瞬间过滤 created_at_ms >= now - RETENTION_TTL，过期消息立即可见性失效；
//   - 写入前先清理已过期的同 dedupe_key 记录（未过期返回 duplicate）；
//   - 后台每 10 分钟 DELETE 过期记录，有删除时执行 PRAGMA wal_checkpoint(TRUNCATE)。
package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

const schema = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  id            TEXT    NOT NULL UNIQUE,
  dedupe_key    TEXT    UNIQUE,
  channel       TEXT    NOT NULL,
  priority      TEXT    NOT NULL,
  sensitive     INTEGER NOT NULL DEFAULT 0,
  title         TEXT    NOT NULL,
  summary       TEXT    NOT NULL DEFAULT '',
  body          TEXT    NOT NULL,
  source        TEXT    NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_created_at_ms ON messages(created_at_ms);
`

// Message 是一条入库消息。DedupeKey 仅内部使用（响应中不得出现）。
type Message struct {
	Seq         int64
	ID          string
	DedupeKey   *string
	Channel     string
	Priority    string
	Sensitive   bool
	Title       string
	Summary     string
	Body        string
	Source      string
	CreatedAtMs int64
}

// CreatedAt 返回 RFC 3339 UTC 的创建时间。
func (m Message) CreatedAt() time.Time {
	return time.UnixMilli(m.CreatedAtMs).UTC()
}

// WriteResult 描述一次写入的结果。
type WriteResult struct {
	Message   Message
	Duplicate bool
}

// Options 配置 Store。
type Options struct {
	DBPath    string
	Retention time.Duration
	Now       func() time.Time
	Logger    *slog.Logger
}

// Store 封装 SQLite 连接。单连接串行访问（低流量个人服务，杜绝并发写锁）。
type Store struct {
	db        *sql.DB
	retention time.Duration
	now       func() time.Time
	logger    *slog.Logger

	instanceID string
}

// Open 打开（必要时创建）SQLite 数据库并初始化 schema。
func Open(opts Options) (*Store, error) {
	if opts.DBPath == "" {
		return nil, errors.New("db path is required")
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	retention := opts.Retention
	if retention <= 0 {
		retention = 168 * time.Hour
	}

	if dir := filepath.Dir(opts.DBPath); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, fmt.Errorf("create data dir %s: %w", dir, err)
		}
	}

	dsn := "file:" + filepath.ToSlash(opts.DBPath) +
		"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	// DSN pragma 覆盖每次新连接；此处显式执行一遍以满足初始化契约并尽早失败。
	for _, pragma := range []string{
		"PRAGMA journal_mode=WAL;",
		"PRAGMA busy_timeout=5000;",
		"PRAGMA synchronous=NORMAL;",
	} {
		if _, err := db.Exec(pragma); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("apply %s: %w", strings.TrimSpace(strings.TrimSuffix(pragma, ";")), err)
		}
	}

	if _, err := db.Exec(schema); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("init schema: %w", err)
	}

	s := &Store{db: db, retention: retention, now: nowFn, logger: logger}
	if err := s.initInstanceID(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

// InstanceID 返回当前库的实例标识（inst_ + 8 字节 hex）。
func (s *Store) InstanceID() string {
	return s.instanceID
}

// Cursor 为 seq 生成不透明游标 "{instance_id}:{seq}"。
func (s *Store) Cursor(seq int64) string {
	return fmt.Sprintf("%s:%d", s.instanceID, seq)
}

func (s *Store) initInstanceID() error {
	var value string
	err := s.db.QueryRow("SELECT value FROM meta WHERE key='instance_id'").Scan(&value)
	switch {
	case err == nil:
		s.instanceID = value
		return nil
	case !errors.Is(err, sql.ErrNoRows):
		return fmt.Errorf("read instance_id: %w", err)
	}
	generated, err := newInstanceID()
	if err != nil {
		return err
	}
	if _, err := s.db.Exec(
		"INSERT INTO meta (key, value) VALUES ('instance_id', ?) "+
			"ON CONFLICT(key) DO UPDATE SET value=excluded.value", generated); err != nil {
		return fmt.Errorf("persist instance_id: %w", err)
	}
	s.instanceID = generated
	s.logger.Info("generated instance_id", "instance_id", generated)
	return nil
}

func newInstanceID() (string, error) {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate instance_id: %w", err)
	}
	return "inst_" + hex.EncodeToString(buf), nil
}

// Ping 检查 SQLite 连通性（/health 使用，不依赖 ntfy）。
func (s *Store) Ping() error {
	var one int
	if err := s.db.QueryRow("SELECT 1 FROM meta LIMIT 1").Scan(&one); err != nil &&
		!errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return s.db.Ping()
}

// Insert 幂等写入一条消息：
//   - 先清理已过期的同 dedupe_key 记录；
//   - 未过期命中同 dedupe_key → 返回原消息（Duplicate=true），不重写、不续期；
//   - 空dedupe_key 视为不去重（NULL 入库）。
func (s *Store) Insert(m Message) (WriteResult, error) {
	now := s.now().UnixMilli()
	expiredBefore := now - s.retention.Milliseconds()

	if m.ID == "" {
		id, err := newMessageID()
		if err != nil {
			return WriteResult{}, err
		}
		m.ID = id
	}
	if m.CreatedAtMs == 0 {
		m.CreatedAtMs = now
	}

	var key *string
	if m.DedupeKey != nil && *m.DedupeKey != "" {
		k := *m.DedupeKey
		key = &k
	}

	if key != nil {
		if _, err := s.db.Exec(
			"DELETE FROM messages WHERE dedupe_key=? AND created_at_ms < ?",
			*key, expiredBefore); err != nil {
			return WriteResult{}, fmt.Errorf("expire same dedupe_key: %w", err)
		}
		if existing, found, err := s.selectByDedupeKey(*key); err != nil {
			return WriteResult{}, err
		} else if found {
			return WriteResult{Message: existing, Duplicate: true}, nil
		}
	}

	res, err := s.db.Exec(
		`INSERT INTO messages
		   (id, dedupe_key, channel, priority, sensitive, title, summary, body, source, created_at_ms)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		m.ID, key, m.Channel, m.Priority, boolToInt(m.Sensitive),
		m.Title, m.Summary, m.Body, m.Source, m.CreatedAtMs)
	if err != nil {
		// 并发写入撞 UNIQUE(dedupe_key)：另一连接抢先入库，回读返回 duplicate。
		if key != nil && strings.Contains(err.Error(), "UNIQUE constraint failed: messages.dedupe_key") {
			if existing, found, selErr := s.selectByDedupeKey(*key); selErr == nil && found {
				return WriteResult{Message: existing, Duplicate: true}, nil
			}
		}
		return WriteResult{}, fmt.Errorf("insert message: %w", err)
	}
	seq, err := res.LastInsertId()
	if err != nil {
		return WriteResult{}, fmt.Errorf("last insert id: %w", err)
	}
	m.Seq = seq
	return WriteResult{Message: m}, nil
}

func (s *Store) selectByDedupeKey(key string) (Message, bool, error) {
	row := s.db.QueryRow(
		`SELECT seq, id, dedupe_key, channel, priority, sensitive, title, summary, body, source, created_at_ms
		 FROM messages WHERE dedupe_key = ? LIMIT 1`, key)
	m, err := scanMessage(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Message{}, false, nil
	}
	if err != nil {
		return Message{}, false, fmt.Errorf("select by dedupe_key: %w", err)
	}
	return m, true, nil
}

type rowScanner interface{ Scan(dest ...any) error }

func scanMessage(row rowScanner) (Message, error) {
	var m Message
	var sensitive int
	if err := row.Scan(&m.Seq, &m.ID, &m.DedupeKey, &m.Channel, &m.Priority,
		&sensitive, &m.Title, &m.Summary, &m.Body, &m.Source, &m.CreatedAtMs); err != nil {
		return Message{}, err
	}
	m.Sensitive = sensitive != 0
	return m, nil
}

// ListParams 描述一次增量拉取。
type ListParams struct {
	SinceCursor string
	Limit       int
}

// ListPage 是增量拉取结果。
type ListPage struct {
	Cursor  string
	HasMore bool
	List    []Message
}

// List 按 seq ASC 返回未过期消息（limit 为最终条数，内部多取一条判定 has_more）。
//
// since 游标为空、格式非法或 instance_id 不匹配时降级为拉取最近 7 天全量；
// 无消息时 cursor 回显调用方仍有效的游标（降级场景为 ""，库空亦为 ""）。
func (s *Store) List(p ListParams) (ListPage, error) {
	cutoff := s.now().UnixMilli() - s.retention.Milliseconds()
	sinceSeq := int64(0)
	matched := false
	if p.SinceCursor != "" {
		inst, seq, err := parseCursor(p.SinceCursor)
		if err == nil && inst == s.instanceID && seq >= 0 {
			sinceSeq = seq
			matched = true
		}
	}

	limit := p.Limit
	if limit < 1 {
		limit = 1
	}
	rows, err := s.db.Query(
		`SELECT seq, id, dedupe_key, channel, priority, sensitive, title, summary, body, source, created_at_ms
		 FROM messages
		 WHERE created_at_ms >= ? AND seq > ?
		 ORDER BY seq ASC
		 LIMIT ?`, cutoff, sinceSeq, limit+1)
	if err != nil {
		return ListPage{}, fmt.Errorf("list messages: %w", err)
	}
	defer rows.Close()

	messages := make([]Message, 0, limit)
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return ListPage{}, fmt.Errorf("scan message: %w", err)
		}
		messages = append(messages, m)
	}
	if err := rows.Err(); err != nil {
		return ListPage{}, fmt.Errorf("iterate messages: %w", err)
	}

	page := ListPage{List: messages}
	if len(messages) > limit {
		page.List = messages[:limit]
		page.HasMore = true
	}
	if len(page.List) > 0 {
		page.Cursor = s.Cursor(page.List[len(page.List)-1].Seq)
	} else if matched {
		// 客户端游标仍有效（同实例）但无新消息：保持当前游标。
		page.Cursor = p.SinceCursor
	}
	return page, nil
}

func parseCursor(cursor string) (string, int64, error) {
	inst, seq, ok := strings.Cut(cursor, ":")
	if !ok || inst == "" || seq == "" {
		return "", 0, errors.New("invalid cursor")
	}
	n, err := strconvParseInt(seq)
	if err != nil || n < 0 {
		return "", 0, errors.New("invalid cursor seq")
	}
	return inst, n, nil
}

// strconvParseInt 严格解析十进制正整数：仅接受纯数字、最长 19 位，
// 并经 strconv.ParseInt 校验 64 位范围；超长或溢出一律按非法游标降级，
// 避免手工累加解析对超长数字串整型回绕。
func strconvParseInt(s string) (int64, error) {
	if len(s) == 0 || len(s) > 19 {
		return 0, errors.New("number out of range")
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, errors.New("not a number")
		}
	}
	return strconv.ParseInt(s, 10, 64)
}

// CleanupOnce 删除过期消息；有删除时执行 WAL truncate checkpoint。
// 返回删除行数。
func (s *Store) CleanupOnce() (int64, error) {
	cutoff := s.now().UnixMilli() - s.retention.Milliseconds()
	res, err := s.db.Exec("DELETE FROM messages WHERE created_at_ms < ?", cutoff)
	if err != nil {
		return 0, fmt.Errorf("cleanup expired: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("cleanup rows affected: %w", err)
	}
	if n > 0 {
		if _, err := s.db.Exec("PRAGMA wal_checkpoint(TRUNCATE);"); err != nil {
			s.logger.Warn("wal checkpoint failed", "error", err.Error())
		}
		s.logger.Info("retention cleanup removed expired messages", "count", n)
	}
	return n, nil
}

// StartRetentionLoop 启动后台清理协程，每 interval 触发一次 CleanupOnce；
// ctx 取消（服务停机）时退出。返回 done 通道供优雅停机等待。
func (s *Store) StartRetentionLoop(ctx context.Context, interval time.Duration) <-chan struct{} {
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
				if _, err := s.CleanupOnce(); err != nil {
					s.logger.Error("retention cleanup failed", "error", err.Error())
				}
			}
		}
	}()
	return done
}

// Close 关闭底层连接。
func (s *Store) Close() error {
	return s.db.Close()
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func newMessageID() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate message id: %w", err)
	}
	return "msg_" + hex.EncodeToString(buf), nil
}
