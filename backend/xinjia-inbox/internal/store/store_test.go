package store

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"
)

type clock struct{ now time.Time }

func (c *clock) Now() time.Time { return c.now }

func testMessage(dedupeKey string) Message {
	m := Message{
		Channel:  "投资",
		Priority: "normal",
		Title:    "今日 A 股新股：沪市 1 只",
		Body:     "**某科技（787xxx）**\n- 发行价：28.40 元",
		Source:   "a-stock-push",
	}
	if dedupeKey != "" {
		m.DedupeKey = &dedupeKey
	}
	return m
}

func openStore(t *testing.T, path string, c *clock) *Store {
	t.Helper()
	s, err := Open(Options{
		DBPath:    path,
		Retention: 168 * time.Hour,
		Now:       c.Now,
	})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func TestOpenCreatesInstanceIDStableAcrossReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "xinjia.db")
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}

	s1 := openStore(t, path, c)
	id1 := s1.InstanceID()
	if len(id1) != len("inst_")+16 || id1[:5] != "inst_" {
		t.Fatalf("instance_id = %q, want inst_ + 8 bytes hex", id1)
	}
	_ = s1.Close()

	s2, err := Open(Options{DBPath: path, Retention: 168 * time.Hour, Now: c.Now})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer func() { _ = s2.Close() }()
	if s2.InstanceID() != id1 {
		t.Fatalf("instance_id changed on reopen: %q -> %q", id1, s2.InstanceID())
	}
}

func TestInsertCreatedAndDuplicate(t *testing.T) {
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	s := openStore(t, filepath.Join(t.TempDir(), "xinjia.db"), c)

	res, err := s.Insert(testMessage("a-stock-push:2026-12-30"))
	if err != nil {
		t.Fatalf("insert: %v", err)
	}
	if res.Duplicate || res.Message.Seq != 1 {
		t.Fatalf("first insert = %+v, want created seq=1", res)
	}

	dup, err := s.Insert(testMessage("a-stock-push:2026-12-30"))
	if err != nil {
		t.Fatalf("dup insert: %v", err)
	}
	if !dup.Duplicate || dup.Message.Seq != 1 || dup.Message.ID != res.Message.ID {
		t.Fatalf("dup = %+v, want original row", dup)
	}

	// 不同 dedupe_key 正常追加。
	res2, err := s.Insert(testMessage("hk-stock-push:2026-12-30"))
	if err != nil {
		t.Fatalf("insert2: %v", err)
	}
	if res2.Duplicate || res2.Message.Seq != 2 {
		t.Fatalf("second insert = %+v, want created seq=2", res2)
	}
}

func TestInsertWithoutDedupeKeyAlwaysCreates(t *testing.T) {
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	s := openStore(t, filepath.Join(t.TempDir(), "xinjia.db"), c)

	for i := 0; i < 3; i++ {
		res, err := s.Insert(testMessage(""))
		if err != nil {
			t.Fatalf("insert %d: %v", i, err)
		}
		if res.Duplicate {
			t.Fatalf("insert %d unexpectedly duplicate", i)
		}
	}
}

func TestListFiltersExpiredAndWrites(t *testing.T) {
	path := filepath.Join(t.TempDir(), "xinjia.db")
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	s := openStore(t, path, c)

	if _, err := s.Insert(testMessage("fresh")); err != nil {
		t.Fatalf("insert fresh: %v", err)
	}
	old := testMessage("stale")
	old.Title = "8 天前的旧消息"
	c.now = c.now.AddDate(0, 0, -8) // 回到过去插入 8 天前消息
	if _, err := s.Insert(old); err != nil {
		t.Fatalf("insert old: %v", err)
	}
	c.now = time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)

	page, err := s.List(ListParams{Limit: 50})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(page.List) != 1 || page.List[0].Title != "今日 A 股新股：沪市 1 只" {
		t.Fatalf("page.List = %+v, want only fresh message", page.List)
	}
	wantCursor := s.Cursor(page.List[0].Seq)
	if page.Cursor != wantCursor || page.HasMore {
		t.Fatalf("cursor = %q has_more = %v, want %q false", page.Cursor, page.HasMore, wantCursor)
	}
}

func TestExpiredSameDedupeKeyDeletedThenRewritten(t *testing.T) {
	path := filepath.Join(t.TempDir(), "xinjia.db")
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	s := openStore(t, path, c)

	stale := testMessage("a-stock-push:2026-12-30")
	stale.Title = "8 天前的同名消息"
	c.now = c.now.AddDate(0, 0, -8)
	staleRes, err := s.Insert(stale)
	if err != nil {
		t.Fatalf("insert stale: %v", err)
	}
	c.now = time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)

	res, err := s.Insert(testMessage("a-stock-push:2026-12-30"))
	if err != nil {
		t.Fatalf("reinsert: %v", err)
	}
	if res.Duplicate {
		t.Fatalf("expired dedupe_key must not be duplicate: %+v", res)
	}
	if res.Message.Seq <= staleRes.Message.Seq {
		t.Fatalf("new seq %d must be greater than stale seq %d", res.Message.Seq, staleRes.Message.Seq)
	}
	if res.Message.Title != "今日 A 股新股：沪市 1 只" {
		t.Fatalf("rewritten title = %q", res.Message.Title)
	}
}

func TestListSinceCursorPaginationAndHasMore(t *testing.T) {
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	s := openStore(t, filepath.Join(t.TempDir(), "xinjia.db"), c)

	var lastSeq int64
	for i := 0; i < 5; i++ {
		res, err := s.Insert(testMessage(""))
		if err != nil {
			t.Fatalf("insert %d: %v", i, err)
		}
		lastSeq = res.Message.Seq
	}

	page1, err := s.List(ListParams{Limit: 2})
	if err != nil {
		t.Fatalf("list1: %v", err)
	}
	if len(page1.List) != 2 || !page1.HasMore {
		t.Fatalf("page1 = len %d has_more %v, want 2 true", len(page1.List), page1.HasMore)
	}

	page2, err := s.List(ListParams{SinceCursor: page1.Cursor, Limit: 2})
	if err != nil {
		t.Fatalf("list2: %v", err)
	}
	if len(page2.List) != 2 || !page2.HasMore {
		t.Fatalf("page2 = len %d has_more %v, want 2 true", len(page2.List), page2.HasMore)
	}
	if page2.List[0].Seq != page1.List[1].Seq+1 {
		t.Fatalf("page2 starts at seq %d, want %d", page2.List[0].Seq, page1.List[1].Seq+1)
	}

	page3, err := s.List(ListParams{SinceCursor: page2.Cursor, Limit: 2})
	if err != nil {
		t.Fatalf("list3: %v", err)
	}
	if len(page3.List) != 1 || page3.HasMore {
		t.Fatalf("page3 = len %d has_more %v, want 1 false", len(page3.List), page3.HasMore)
	}
	if page3.Cursor != s.Cursor(lastSeq) {
		t.Fatalf("page3 cursor = %q, want %q", page3.Cursor, s.Cursor(lastSeq))
	}

	// 游标已到最新：空列表，cursor 保持不变。
	page4, err := s.List(ListParams{SinceCursor: page3.Cursor, Limit: 50})
	if err != nil {
		t.Fatalf("list4: %v", err)
	}
	if len(page4.List) != 0 || page4.HasMore || page4.Cursor != page3.Cursor {
		t.Fatalf("page4 = %+v, want empty with cursor kept", page4)
	}
}

func TestListDegradesOnForeignInstance(t *testing.T) {
	path := filepath.Join(t.TempDir(), "xinjia.db")
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}

	s1 := openStore(t, path, c)
	res, err := s1.Insert(testMessage("k"))
	if err != nil {
		t.Fatalf("insert: %v", err)
	}
	_ = s1.Close()

	// 模拟库被清空重建：meta 表被移除，instance_id 重新生成。
	raw, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path))
	if err != nil {
		t.Fatalf("open raw: %v", err)
	}
	if _, err := raw.Exec("DROP TABLE meta"); err != nil {
		t.Fatalf("drop meta: %v", err)
	}
	_ = raw.Close()

	s2 := openStore(t, path, c)
	if s2.InstanceID() == s1.InstanceID() {
		t.Fatal("instance_id must change after rebuild")
	}

	page, err := s2.List(ListParams{SinceCursor: s1.Cursor(res.Message.Seq), Limit: 50})
	if err != nil {
		t.Fatalf("list degraded: %v", err)
	}
	if len(page.List) != 1 {
		t.Fatalf("degraded list len = %d, want 1 (7 天全量)", len(page.List))
	}
	if page.Cursor != s2.Cursor(page.List[0].Seq) {
		t.Fatalf("degraded cursor = %q, want new instance prefix", page.Cursor)
	}
}

func TestListCursorEmptyOnEmptyLibrary(t *testing.T) {
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	s := openStore(t, filepath.Join(t.TempDir(), "xinjia.db"), c)

	page, err := s.List(ListParams{Limit: 50})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(page.List) != 0 || page.Cursor != "" || page.HasMore {
		t.Fatalf("page = %+v, want empty with cursor \"\"", page)
	}
}

func TestListInvalidCursorDegrades(t *testing.T) {
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	s := openStore(t, filepath.Join(t.TempDir(), "xinjia.db"), c)

	if _, err := s.Insert(testMessage("")); err != nil {
		t.Fatalf("insert: %v", err)
	}
	for _, cursor := range []string{"garbage", "inst_x:abc", "inst_x:-1", ":"} {
		page, err := s.List(ListParams{SinceCursor: cursor, Limit: 50})
		if err != nil {
			t.Fatalf("list %q: %v", cursor, err)
		}
		if len(page.List) != 1 || page.Cursor == "" {
			t.Fatalf("cursor %q degraded list = %+v", cursor, page)
		}
	}
}

func TestListCursorSeqOverflowDegrades(t *testing.T) {
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	s := openStore(t, filepath.Join(t.TempDir(), "xinjia.db"), c)

	if _, err := s.Insert(testMessage("")); err != nil {
		t.Fatalf("insert: %v", err)
	}
	// 实例前缀合法、仅 seq 超长/溢出：必须按非法游标降级而非整型回绕。
	for _, seq := range []string{
		"99999999999999999999999999", // 26 位：超长
		"9999999999999999999",        // 19 位：超出 int64 范围
		"18446744073709551616",       // 2^64：经典回绕输入
	} {
		cursor := s.InstanceID() + ":" + seq
		page, err := s.List(ListParams{SinceCursor: cursor, Limit: 50})
		if err != nil {
			t.Fatalf("list overflow cursor %q: %v", cursor, err)
		}
		if len(page.List) != 1 {
			t.Fatalf("overflow seq %q must degrade to full 7-day fetch, got %d messages", seq, len(page.List))
		}
		if page.Cursor != s.Cursor(page.List[0].Seq) {
			t.Fatalf("overflow seq %q cursor = %q, want current instance cursor", seq, page.Cursor)
		}
	}

	// 边界内合法值仍正常：int64 最大值合法解析（无新消息 → cursor 原样回显）。
	boundary := s.InstanceID() + ":9223372036854775807"
	page, err := s.List(ListParams{SinceCursor: boundary, Limit: 50})
	if err != nil {
		t.Fatalf("list boundary cursor: %v", err)
	}
	if len(page.List) != 0 || page.Cursor != boundary {
		t.Fatalf("boundary cursor = %+v, want empty with cursor kept", page)
	}
}

func TestCleanupOnceDeletesAndCheckpoints(t *testing.T) {
	path := filepath.Join(t.TempDir(), "xinjia.db")
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	s := openStore(t, path, c)

	if _, err := s.Insert(testMessage("")); err != nil {
		t.Fatalf("insert fresh: %v", err)
	}
	c.now = c.now.AddDate(0, 0, -8)
	if _, err := s.Insert(testMessage("old")); err != nil {
		t.Fatalf("insert old: %v", err)
	}
	c.now = time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)

	n, err := s.CleanupOnce()
	if err != nil {
		t.Fatalf("cleanup: %v", err)
	}
	if n != 1 {
		t.Fatalf("removed = %d, want 1", n)
	}
	n2, err := s.CleanupOnce()
	if err != nil || n2 != 0 {
		t.Fatalf("second cleanup = %d err %v, want 0 nil", n2, err)
	}
}

func TestRetentionLoopStopsOnContextCancel(t *testing.T) {
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	s := openStore(t, filepath.Join(t.TempDir(), "xinjia.db"), c)

	ctx, cancel := context.WithCancel(context.Background())
	done := s.StartRetentionLoop(ctx, 20*time.Millisecond)
	time.Sleep(60 * time.Millisecond)
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("retention loop did not stop after cancel")
	}
}

func TestPing(t *testing.T) {
	c := &clock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	s := openStore(t, filepath.Join(t.TempDir(), "xinjia.db"), c)
	if err := s.Ping(); err != nil {
		t.Fatalf("ping: %v", err)
	}
}
