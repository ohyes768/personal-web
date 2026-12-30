package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"xinjia-inbox/internal/ntfy"
	"xinjia-inbox/internal/ratelimit"
	"xinjia-inbox/internal/store"
)

const (
	writeToken = "write_token_0123456789abcdef0123456789abcdef"
	phoneToken = "phone_token_fedcba9876543210fedcba9876543210"
)

type fakePublisher struct {
	notify chan string
}

func (f *fakePublisher) Notify(id string) {
	select {
	case f.notify <- id:
	default:
	}
}

func (f *fakePublisher) Close(context.Context) error { return nil }

type harness struct {
	srv      *Server
	store    *store.Store
	pub      *fakePublisher
	now      time.Time
	recorder *httptest.Server
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	pub := &fakePublisher{notify: make(chan string, 8)}
	c := &mutableClock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	st, err := store.Open(store.Options{
		DBPath:    filepath.Join(t.TempDir(), "xinjia.db"),
		Retention: 168 * time.Hour,
		Now:       c.Now,
	})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	srv := New(Options{
		Store:        st,
		Notifier:     pub,
		WriteToken:   writeToken,
		PhoneToken:   phoneToken,
		MaxBodyBytes: 16384,
		Logger:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		Now:          c.Now,
	})
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)
	return &harness{srv: srv, store: st, pub: pub, now: c.now, recorder: ts}
}

type mutableClock struct{ now time.Time }

func (c *mutableClock) Now() time.Time { return c.now }

func (h *harness) post(t *testing.T, token, body string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, h.recorder.URL+"/api/v1/messages", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

func (h *harness) get(t *testing.T, token, query string) *http.Response {
	t.Helper()
	url := h.recorder.URL + "/api/v1/messages"
	if query != "" {
		url += "?" + query
	}
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

func readBody(t *testing.T, resp *http.Response) map[string]any {
	t.Helper()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatalf("decode %q: %v", raw, err)
	}
	return payload
}

func validBody() string {
	return `{"channel":"投资","priority":"normal","sensitive":false,` +
		`"title":"今日 A 股新股：沪市 1 只","summary":"787xxx 某科技 · 发行价 28.40 元",` +
		`"body":"**某科技（787xxx）**\n- 发行价：28.40 元","source":"a-stock-push",` +
		`"dedupe_key":"a-stock-push:2026-12-30"}`
}

func assertHeaders(t *testing.T, resp *http.Response) {
	t.Helper()
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
	if got := resp.Header.Get("Content-Type"); got != "application/json; charset=utf-8" {
		t.Errorf("Content-Type = %q", got)
	}
}

// ---------------------------------------------------------------------------
// 鉴权
// ---------------------------------------------------------------------------

func TestPostRequiresWriteToken(t *testing.T) {
	h := newHarness(t)
	resp := h.post(t, "", validBody())
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", resp.StatusCode)
	}
	if resp.Header.Get("WWW-Authenticate") != "Bearer" {
		t.Error("missing WWW-Authenticate header")
	}
	assertHeaders(t, resp)
	if readBody(t, resp)["error"] != "unauthorized" {
		t.Error("unexpected error payload")
	}
}

func TestPostRejectsPhoneToken(t *testing.T) {
	h := newHarness(t)
	if resp := h.post(t, phoneToken, validBody()); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("phone token on POST = %d, want 401", resp.StatusCode)
	}
}

func TestGetRejectsWriteToken(t *testing.T) {
	h := newHarness(t)
	if resp := h.get(t, writeToken, ""); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("write token on GET = %d, want 401", resp.StatusCode)
	}
}

func TestGetRequiresPhoneToken(t *testing.T) {
	h := newHarness(t)
	if resp := h.get(t, "wrong_token_fedcba9876543210fedcba987654321000", ""); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wrong token = %d, want 401", resp.StatusCode)
	}
	if resp := h.get(t, "", ""); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no token = %d, want 401", resp.StatusCode)
	}
}

// ---------------------------------------------------------------------------
// 写入：201/200 幂等去重与不重复唤醒
// ---------------------------------------------------------------------------

func TestPostCreatedThenDuplicateNoRepeatNotify(t *testing.T) {
	h := newHarness(t)

	resp := h.post(t, writeToken, validBody())
	assertHeaders(t, resp)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("status = %d, want 201", resp.StatusCode)
	}
	first := readBody(t, resp)
	if first["status"] != "created" {
		t.Fatalf("status = %v, want created", first["status"])
	}
	if first["id"] == "" || first["created_at"] != "2026-12-30T09:00:00Z" {
		t.Fatalf("payload = %v", first)
	}

	select {
	case id := <-h.pub.notify:
		if id != first["id"] {
			t.Fatalf("notify id = %v, want %v", id, first["id"])
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no ntfy wake after created")
	}

	dupResp := h.post(t, writeToken, validBody())
	if dupResp.StatusCode != http.StatusOK {
		t.Fatalf("dup status = %d, want 200", dupResp.StatusCode)
	}
	dup := readBody(t, dupResp)
	if dup["status"] != "duplicate" || dup["id"] != first["id"] || dup["seq"] != first["seq"] {
		t.Fatalf("dup payload = %v, want original values", dup)
	}
	select {
	case extra := <-h.pub.notify:
		t.Fatalf("duplicate must not notify, got %v", extra)
	case <-time.After(150 * time.Millisecond):
	}
}

func TestPostSilentPriorityStillNotifies(t *testing.T) {
	h := newHarness(t)
	body := strings.Replace(validBody(), `"priority":"normal"`, `"priority":"silent"`, 1)
	resp := h.post(t, writeToken, body)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("status = %d, want 201", resp.StatusCode)
	}
	select {
	case <-h.pub.notify:
	case <-time.After(2 * time.Second):
		t.Fatal("silent messages must still trigger wake")
	}
}

// ---------------------------------------------------------------------------
// 写入：字段校验
// ---------------------------------------------------------------------------

func TestPostFieldValidation(t *testing.T) {
	cases := []struct {
		name string
		body string
		want int
	}{
		{"missing channel", `{"title":"t","body":"b"}`, 400},
		{"empty channel", `{"channel":"   ","title":"t","body":"b"}`, 400},
		{"channel too long", `{"channel":"` + strings.Repeat("分", 17) + `","title":"t","body":"b"}`, 400},
		{"channel control char", "{\"channel\":\"a\\nb\",\"title\":\"t\",\"body\":\"b\"}", 400},
		{"bad priority", `{"channel":"投资","priority":"high","title":"t","body":"b"}`, 400},
		{"empty priority defaults", `{"channel":"投资","priority":"","title":"t","body":"b"}`, 201},
		{"missing title", `{"channel":"投资","body":"b"}`, 400},
		{"empty title", `{"channel":"投资","title":"","body":"b"}`, 400},
		{"title too long", `{"channel":"投资","title":"` + strings.Repeat("标", 121) + `","body":"b"}`, 400},
		{"summary too long", `{"channel":"投资","title":"t","summary":"` + strings.Repeat("摘", 241) + `","body":"b"}`, 400},
		{"missing body", `{"channel":"投资","title":"t"}`, 400},
		{"empty body", `{"channel":"投资","title":"t","body":""}`, 400},
		{"source too long", `{"channel":"投资","title":"t","body":"b","source":"` + strings.Repeat("s", 65) + `"}`, 400},
		{"dedupe too long", `{"channel":"投资","title":"t","body":"b","dedupe_key":"` + strings.Repeat("k", 129) + `"}`, 400},
		{"unknown field", `{"channel":"投资","title":"t","body":"b","extra":1}`, 400},
		{"not json", `not-json`, 400},
		{"json array", `[]`, 400},
		{"trailing token", `{"channel":"投资","title":"t","body":"b"} trailing`, 400},
		{"invalid utf8", "invalid\xffutf8", 400},
		{"unpaired surrogate", `{"channel":"投资","title":"t","body":"\ud800"}`, 400},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			resp := h.post(t, writeToken, tc.body)
			if resp.StatusCode != tc.want {
				t.Fatalf("status = %d, want %d", resp.StatusCode, tc.want)
			}
			assertHeaders(t, resp)
		})
	}
}

func TestPostBodyOverMaxBodyBytes(t *testing.T) {
	h := newHarness(t)
	big := strings.Repeat("字", 20000) // 60000 UTF-8 字节 > 16384
	body := `{"channel":"投资","title":"t","body":"` + big + `"}`
	resp := h.post(t, writeToken, body)
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413", resp.StatusCode)
	}
}

func TestPostRawBodyOver64KiB(t *testing.T) {
	h := newHarness(t)
	huge := `{"channel":"投资","title":"t","body":"` + strings.Repeat("a", 70*1024) + `"}`
	resp := h.post(t, writeToken, huge)
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413", resp.StatusCode)
	}
}

func TestPostWrongContentType(t *testing.T) {
	h := newHarness(t)
	req, _ := http.NewRequest(http.MethodPost, h.recorder.URL+"/api/v1/messages",
		strings.NewReader(validBody()))
	req.Header.Set("Authorization", "Bearer "+writeToken)
	req.Header.Set("Content-Type", "text/plain")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("status = %d, want 415", resp.StatusCode)
	}
}

func TestPostDefaultsPrioritySensitiveSourceDedupe(t *testing.T) {
	h := newHarness(t)
	resp := h.post(t, writeToken, `{"channel":"投资","title":"t","body":"b"}`)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	page, err := h.store.List(store.ListParams{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.List) != 1 {
		t.Fatalf("messages = %d", len(page.List))
	}
	m := page.List[0]
	if m.Priority != "normal" || m.Sensitive || m.Source != "" || m.Summary != "" {
		t.Fatalf("defaults wrong: %+v", m)
	}
	if m.DedupeKey != nil {
		t.Fatalf("dedupe_key must be NULL when absent: %v", *m.DedupeKey)
	}
}

// ---------------------------------------------------------------------------
// 拉取：过滤 / 分页 / 降级
// ---------------------------------------------------------------------------

func TestGetReturnsMessageFieldsWithoutDedupeKey(t *testing.T) {
	h := newHarness(t)
	resp := h.post(t, writeToken, validBody())
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("status = %d", resp.StatusCode)
	}

	listResp := h.get(t, phoneToken, "limit=50")
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", listResp.StatusCode)
	}
	assertHeaders(t, listResp)
	payload := readBody(t, listResp)
	messages, ok := payload["messages"].([]any)
	if !ok || len(messages) != 1 {
		t.Fatalf("messages = %v", payload["messages"])
	}
	msg := messages[0].(map[string]any)
	for _, key := range []string{"id", "channel", "priority", "sensitive", "title", "summary", "body", "source", "created_at"} {
		if _, present := msg[key]; !present {
			t.Errorf("message missing field %q: %v", key, msg)
		}
	}
	for _, forbidden := range []string{"dedupe_key", "seq", "created_at_ms"} {
		if _, present := msg[forbidden]; present {
			t.Errorf("message must not expose %q", forbidden)
		}
	}
	if msg["channel"] != "投资" || msg["priority"] != "normal" || msg["sensitive"] != false {
		t.Fatalf("msg = %v", msg)
	}
}

func TestGetExpiredFiltered(t *testing.T) {
	h := newHarness(t)
	if _, err := h.store.Insert(store.Message{
		Channel: "投资", Priority: "normal", Title: "旧消息", Body: "过期正文",
		CreatedAtMs: h.now.UnixMilli() - 8*24*int64(time.Hour/time.Millisecond),
	}); err != nil {
		t.Fatal(err)
	}
	resp := h.get(t, phoneToken, "")
	payload := readBody(t, resp)
	messages, _ := payload["messages"].([]any)
	if len(messages) != 0 || payload["cursor"] != "" || payload["has_more"] != false {
		t.Fatalf("payload = %v, want empty degraded result", payload)
	}
}

func TestGetPaginationFlow(t *testing.T) {
	h := newHarness(t)
	for i := 0; i < 5; i++ {
		body := `{"channel":"投资","title":"消息 ` + string(rune('A'+i)) + `","body":"正文"}`
		if resp := h.post(t, writeToken, body); resp.StatusCode != http.StatusCreated {
			t.Fatalf("insert %d status = %d", i, resp.StatusCode)
		}
	}

	resp := h.get(t, phoneToken, "limit=2")
	payload := readBody(t, resp)
	if len(payload["messages"].([]any)) != 2 || payload["has_more"] != true {
		t.Fatalf("page1 = %v", payload)
	}
	cursor1 := payload["cursor"].(string)
	if !strings.HasPrefix(cursor1, "inst_") || !strings.Contains(cursor1, ":") {
		t.Fatalf("cursor = %q", cursor1)
	}

	resp2 := h.get(t, phoneToken, "since="+cursor1+"&limit=2")
	payload2 := readBody(t, resp2)
	if len(payload2["messages"].([]any)) != 2 || payload2["has_more"] != true {
		t.Fatalf("page2 = %v", payload2)
	}

	resp3 := h.get(t, phoneToken, "since="+payload2["cursor"].(string)+"&limit=100")
	payload3 := readBody(t, resp3)
	if len(payload3["messages"].([]any)) != 1 || payload3["has_more"] != false {
		t.Fatalf("page3 = %v", payload3)
	}

	resp4 := h.get(t, phoneToken, "since="+payload3["cursor"].(string))
	payload4 := readBody(t, resp4)
	if len(payload4["messages"].([]any)) != 0 || payload4["has_more"] != false {
		t.Fatalf("page4 = %v", payload4)
	}
	if payload4["cursor"] != payload3["cursor"] {
		t.Fatalf("cursor must stay when no new messages: %v vs %v", payload4["cursor"], payload3["cursor"])
	}
}

func TestGetLimitBoundaries(t *testing.T) {
	h := newHarness(t)
	for _, q := range []string{"limit=0", "limit=-1", "limit=101", "limit=abc"} {
		if resp := h.get(t, phoneToken, q); resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s status = %d, want 400", q, resp.StatusCode)
		}
	}
	if resp := h.get(t, phoneToken, "limit=100"); resp.StatusCode != http.StatusOK {
		t.Fatalf("limit=100 status = %d", resp.StatusCode)
	}
	if resp := h.get(t, phoneToken, ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("default limit status = %d", resp.StatusCode)
	}
}

func TestGetStaleCursorDegradesTo7Days(t *testing.T) {
	h := newHarness(t)
	if resp := h.post(t, writeToken, validBody()); resp.StatusCode != http.StatusCreated {
		t.Fatal("setup failed")
	}
	for _, since := range []string{"inst_deadbeefdeadbeef:42", "garbage", ""} {
		query := ""
		if since != "" {
			query = "since=" + since
		}
		resp := h.get(t, phoneToken, query)
		payload := readBody(t, resp)
		messages, _ := payload["messages"].([]any)
		if len(messages) != 1 {
			t.Fatalf("since=%q degraded to %d messages, want 7 天全量 1 条", since, len(messages))
		}
		cursor := payload["cursor"].(string)
		if !strings.HasPrefix(cursor, h.store.InstanceID()) {
			t.Fatalf("since=%q cursor = %q, want current instance prefix", since, cursor)
		}
	}
}

// ---------------------------------------------------------------------------
// 限流 / 方法 / 404 / health
// ---------------------------------------------------------------------------

func TestWriteRateLimited(t *testing.T) {
	c := &mutableClock{now: time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)}
	st, err := store.Open(store.Options{
		DBPath:    filepath.Join(t.TempDir(), "xinjia.db"),
		Retention: 168 * time.Hour,
		Now:       c.Now,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	limiter := ratelimit.New(0.0001, 1, c.Now)
	srv := New(Options{
		Store:        st,
		Notifier:     ntfy.NoopPublisher{},
		WriteToken:   writeToken,
		PhoneToken:   phoneToken,
		MaxBodyBytes: 16384,
		WriteLimiter: limiter,
		Logger:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		Now:          c.Now,
	})
	ts := httptest.NewServer(srv)
	defer ts.Close()

	client := &http.Client{}
	doPost := func() *http.Response {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/messages",
			strings.NewReader(`{"channel":"投资","title":"t","body":"b"}`))
		req.Header.Set("Authorization", "Bearer "+writeToken)
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp
	}

	if resp := doPost(); resp.StatusCode != http.StatusCreated {
		t.Fatalf("first = %d, want 201", resp.StatusCode)
	}
	blocked := doPost()
	if blocked.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("second = %d, want 429", blocked.StatusCode)
	}
	if blocked.Header.Get("Retry-After") == "" {
		t.Error("429 must carry Retry-After")
	}
}

func TestMethodNotAllowedAndNotFound(t *testing.T) {
	h := newHarness(t)

	req, _ := http.NewRequest(http.MethodPut, h.recorder.URL+"/api/v1/messages", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("PUT /api/v1/messages = %d, want 405", resp.StatusCode)
	}
	if allow := resp.Header.Get("Allow"); !strings.Contains(allow, "GET") || !strings.Contains(allow, "POST") {
		t.Errorf("Allow = %q", allow)
	}

	req2, _ := http.NewRequest(http.MethodGet, h.recorder.URL+"/api/v1/other", nil)
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown path = %d, want 404", resp2.StatusCode)
	}
}

func TestHealthChecksStorage(t *testing.T) {
	h := newHarness(t)

	resp, err := http.Get(h.recorder.URL + "/health")
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("health = %d", resp.StatusCode)
	}
	var payload struct {
		Status string `json:"status"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil || payload.Status != "ok" {
		t.Fatalf("health payload = %s", raw)
	}
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Error("health must send Cache-Control no-store")
	}
}
