package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"family-parking/internal/store"
)

func setupTestServer(t *testing.T, now time.Time) (*store.Store, http.Handler, store.Vehicle) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(dir, store.OpenOptions{Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatalf("Open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	car, err := st.AddVehicle(context.Background(), "合成测试车")
	if err != nil {
		t.Fatalf("AddVehicle: %v", err)
	}
	return st, NewHandler(st, func() time.Time { return now }), car
}

func doReq(h http.Handler, method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestHTTPContractEndpointsAndNullFields(t *testing.T) {
	now := time.Date(2026, 12, 10, 10, 0, 0, 123400000, time.UTC)
	st, h, car := setupTestServer(t, now)

	// /healthz returns 200 {"status":"ok"}
	hz := doReq(h, http.MethodGet, "/healthz", "")
	if hz.Code != http.StatusOK || strings.TrimSpace(hz.Body.String()) != `{"status":"ok"}` {
		t.Fatalf("unexpected /healthz: code=%d body=%s", hz.Code, hz.Body.String())
	}

	// GET /vehicles returns Cache-Control: no-store and explicit null latest_parking
	list := doReq(h, http.MethodGet, APIPrefix+"/vehicles", "")
	if list.Code != http.StatusOK || list.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("GET /vehicles failed: code=%d cc=%q", list.Code, list.Header().Get("Cache-Control"))
	}
	if !strings.Contains(list.Body.String(), `"latest_parking":null`) {
		t.Fatalf("expected explicit latest_parking:null, got %s", list.Body.String())
	}

	// PUT with 0 coordinates, lowercase t/z, >6 fractional digits, omitted note -> explicit note:null
	rid := uuid.New().String()
	putBody := `{"report_id":"` + rid + `","latitude":0,"longitude":0,"captured_at":"2026-12-10t09:59:02.123456999z"}`
	put := doReq(h, http.MethodPut, APIPrefix+"/vehicles/"+car.VehicleID.String()+"/latest-parking", putBody)
	if put.Code != http.StatusOK || put.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("PUT failed: code=%d body=%s", put.Code, put.Body.String())
	}
	if !strings.Contains(put.Body.String(), `"note":null`) {
		t.Fatalf("expected explicit note:null, got %s", put.Body.String())
	}
	var submitResp struct {
		Outcome       string `json:"outcome"`
		LatestParking struct {
			ReportID   string  `json:"report_id"`
			Latitude   float64 `json:"latitude"`
			Longitude  float64 `json:"longitude"`
			CapturedAt string  `json:"captured_at"`
			ReceivedAt string  `json:"received_at"`
			Note       *string `json:"note"`
		} `json:"latest_parking"`
	}
	if err := json.Unmarshal(put.Body.Bytes(), &submitResp); err != nil {
		t.Fatalf("decode submit response: %v", err)
	}
	if submitResp.Outcome != "applied" ||
		submitResp.LatestParking.CapturedAt != "2026-12-10T09:59:02.123456Z" ||
		submitResp.LatestParking.ReceivedAt != "2026-12-10T10:00:00.123400Z" ||
		submitResp.LatestParking.Note != nil {
		t.Fatalf("unexpected submit body: %+v", submitResp)
	}

	// Duplicate with +08:00 timezone offset
	dupBody := `{"report_id":"` + rid + `","latitude":0,"longitude":0,"captured_at":"2026-12-10T17:59:02.123456000+08:00","note":null}`
	dup := doReq(h, http.MethodPut, APIPrefix+"/vehicles/"+car.VehicleID.String()+"/latest-parking", dupBody)
	if dup.Code != http.StatusOK || !strings.Contains(dup.Body.String(), `"outcome":"duplicate"`) {
		t.Fatalf("expected duplicate, got code=%d body=%s", dup.Code, dup.Body.String())
	}

	// Conflict 409 (note "" vs null)
	conflictBody := `{"report_id":"` + rid + `","latitude":0,"longitude":0,"captured_at":"2026-12-10T09:59:02.123456Z","note":""}`
	conflict := doReq(h, http.MethodPut, APIPrefix+"/vehicles/"+car.VehicleID.String()+"/latest-parking", conflictBody)
	if conflict.Code != http.StatusConflict || !strings.Contains(conflict.Body.String(), `"detail":"Report ID was already used with different content."`) {
		t.Fatalf("expected 409 conflict, got code=%d body=%s", conflict.Code, conflict.Body.String())
	}

	// Exact +5m allowed; +5m0s.000001 rejected with 422 STRING detail
	exact5m := `{"report_id":"` + uuid.New().String() + `","latitude":-90,"longitude":180,"captured_at":"2026-12-10T10:05:00.123400Z"}`
	ok5m := doReq(h, http.MethodPut, APIPrefix+"/vehicles/"+car.VehicleID.String()+"/latest-parking", exact5m)
	if ok5m.Code != http.StatusOK {
		t.Fatalf("exact +5m should succeed, got code=%d body=%s", ok5m.Code, ok5m.Body.String())
	}
	over5m := `{"report_id":"` + uuid.New().String() + `","latitude":10,"longitude":20,"captured_at":"2026-12-10T10:05:00.123401Z"}`
	rej5m := doReq(h, http.MethodPut, APIPrefix+"/vehicles/"+car.VehicleID.String()+"/latest-parking", over5m)
	if rej5m.Code != http.StatusUnprocessableEntity {
		t.Fatalf("+5m+1us should be 422, got %d", rej5m.Code)
	}
	var strDetail map[string]string
	if err := json.Unmarshal(rej5m.Body.Bytes(), &strDetail); err != nil || strDetail["detail"] != "Capture time is more than 5 minutes ahead of the server." {
		t.Fatalf("expected string detail for >5m skew, got %s", rej5m.Body.String())
	}

	// 404 unknown valid UUID
	missing := uuid.New().String()
	nf := doReq(h, http.MethodGet, APIPrefix+"/vehicles/"+missing, "")
	if nf.Code != http.StatusNotFound || !strings.Contains(nf.Body.String(), `"detail":"Vehicle not found."`) {
		t.Fatalf("expected 404 string detail, got code=%d body=%s", nf.Code, nf.Body.String())
	}

	// Corrupt DB -> /healthz 503
	dbPath := st.Path()
	_ = st.Close()
	if err := os.WriteFile(dbPath, []byte("corrupt"), 0o600); err != nil {
		t.Fatalf("corrupt db: %v", err)
	}
	hzFail := doReq(h, http.MethodGet, "/healthz", "")
	if hzFail.Code != http.StatusServiceUnavailable || !strings.Contains(hzFail.Body.String(), `"detail":"Parking database unavailable."`) {
		t.Fatalf("expected 503 on corrupt DB, got code=%d body=%s", hzFail.Code, hzFail.Body.String())
	}
}

func TestValidation422NeverEchoesInputOrCoordinates(t *testing.T) {
	now := time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC)
	_, h, car := setupTestServer(t, now)
	id := uuid.New().String()

	badPayloads := []string{
		`{bad`,
		`[]`,
		`null`,
		`{"report_id":"` + id + `","latitude":91,"longitude":10,"captured_at":"2026-12-10T09:59:00Z"}`,
		`{"report_id":"` + id + `","latitude":10,"longitude":-181,"captured_at":"2026-12-10T09:59:00Z"}`,
		`{"report_id":"` + id + `","latitude":1e500,"longitude":10,"captured_at":"2026-12-10T09:59:00Z"}`,
		`{"report_id":"` + id + `","latitude":true,"longitude":10,"captured_at":"2026-12-10T09:59:00Z"}`,
		`{"report_id":"` + id + `","latitude":"12.3456","longitude":10,"captured_at":"2026-12-10T09:59:00Z"}`,
		`{"report_id":"` + id + `","latitude":null,"longitude":10,"captured_at":"2026-12-10T09:59:00Z"}`,
		`{"report_id":"` + id + `","longitude":10,"captured_at":"2026-12-10T09:59:00Z"}`,
		`{"report_id":"` + id + `","latitude":10,"longitude":20,"captured_at":"2026-12-10T09:59:00"}`,
		`{"report_id":"` + id + `","latitude":10,"longitude":20,"captured_at":"2026-12-10 09:59:00Z"}`,
		`{"report_id":"` + id + `","latitude":10,"longitude":20,"captured_at":"2026-12-10T09:59:00+08:60"}`,
		`{"report_id":"` + id + `","latitude":10,"longitude":20,"captured_at":"2026-02-29T00:00:00Z"}`,
		`{"report_id":"` + id + `","latitude":10,"longitude":20,"captured_at":1796896740}`,
		`{"report_id":"` + id + `","latitude":77.654321,"longitude":12.34,"captured_at":"2026-12-10T09:59:00Z","note":"SECRET_NOTE` + strings.Repeat("a", 200) + `"}`,
		`{"report_id":"` + id + `","latitude":10,"longitude":20,"captured_at":"2026-12-10T09:59:00Z","note":"` + strings.Repeat("停", 201) + `"}`,
		`{"report_id":"` + id + `","latitude":10,"longitude":20,"captured_at":"2026-12-10T09:59:00Z","note":123}`,
		`{"report_id":"` + id + `","latitude":10,"longitude":20,"captured_at":"2026-12-10T09:59:00Z"} trailing`,
	}

	for _, payload := range badPayloads {
		rec := doReq(h, http.MethodPut, APIPrefix+"/vehicles/"+car.VehicleID.String()+"/latest-parking", payload)
		if rec.Code != http.StatusUnprocessableEntity {
			t.Fatalf("expected 422 for %s, got %d (%s)", payload, rec.Code, rec.Body.String())
		}
		var parsed validationErrorResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil || len(parsed.Detail) == 0 {
			t.Fatalf("expected 422 detail array for %s, got %s", payload, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "SECRET_NOTE") || strings.Contains(rec.Body.String(), "77.654321") {
			t.Fatalf("422 error leaked raw input: %s", rec.Body.String())
		}
	}

	// Invalid path UUID returns 422 array without echoing path value.
	badPath := doReq(h, http.MethodGet, APIPrefix+"/vehicles/SECRET_BAD_UUID", "")
	if badPath.Code != http.StatusUnprocessableEntity || strings.Contains(badPath.Body.String(), "SECRET_BAD_UUID") {
		t.Fatalf("bad path UUID failed: code=%d body=%s", badPath.Code, badPath.Body.String())
	}
}

func TestConcurrentHTTPSubmissionsKeepNewest(t *testing.T) {
	now := time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC)
	_, h, car := setupTestServer(t, now)

	seconds := []int{5, 2, 14, 3, 9}
	ids := make([]string, len(seconds))
	var wg sync.WaitGroup
	codes := make([]int, len(seconds))
	for i, sec := range seconds {
		ids[i] = uuid.New().String()
		wg.Add(1)
		go func(idx, s int, rid string) {
			defer wg.Done()
			payload, _ := json.Marshal(map[string]any{
				"report_id":   rid,
				"latitude":    12.34,
				"longitude":   56.78,
				"captured_at": time.Date(2026, 12, 10, 9, 59, s, 0, time.UTC).Format(time.RFC3339),
			})
			rec := doReq(h, http.MethodPut, APIPrefix+"/vehicles/"+car.VehicleID.String()+"/latest-parking", string(bytes.TrimSpace(payload)))
			codes[idx] = rec.Code
		}(i, sec, ids[i])
	}
	wg.Wait()
	for i, c := range codes {
		if c != http.StatusOK {
			t.Fatalf("request %d returned %d", i, c)
		}
	}

	got := doReq(h, http.MethodGet, APIPrefix+"/vehicles/"+car.VehicleID.String(), "")
	if got.Code != http.StatusOK || !strings.Contains(got.Body.String(), ids[2]) {
		t.Fatalf("expected report %s (sec=14) to win, got %s", ids[2], got.Body.String())
	}
}
