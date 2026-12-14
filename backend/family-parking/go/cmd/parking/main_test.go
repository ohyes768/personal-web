package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/makiuchi-d/gozxing"
	"github.com/makiuchi-d/gozxing/qrcode"

	"family-parking/internal/httpapi"
	"family-parking/internal/store"
)

func decodeQR(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read qr %s: %v", path, err)
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("decode png: %v", err)
	}
	bmp, err := gozxing.NewBinaryBitmapFromImage(img)
	if err != nil {
		t.Fatalf("binary bitmap: %v", err)
	}
	res, err := qrcode.NewQRCodeReader().Decode(bmp, nil)
	if err != nil {
		t.Fatalf("decode qr: %v", err)
	}
	return res.GetText()
}

func TestCLIAddReprintAndDecode(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "data")
	outDir := t.TempDir()
	qr1 := filepath.Join(outDir, "vehicle.png")
	qr2 := filepath.Join(outDir, "reprint.png")

	var stdout, stderr bytes.Buffer
	code := run([]string{"add", "--name", "  合成家用车  ", "--qr", qr1, "--data-dir", dataDir}, &stdout, &stderr, defaultHooks())
	if code != 0 {
		t.Fatalf("add failed: code=%d stderr=%s", code, stderr.String())
	}
	var added struct {
		VehicleID string `json:"vehicle_id"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &added); err != nil {
		t.Fatalf("parse add stdout %q: %v", stdout.String(), err)
	}
	if _, err := uuid.Parse(added.VehicleID); err != nil {
		t.Fatalf("invalid vehicle_id %q: %v", added.VehicleID, err)
	}
	wantQR := "family-parking:v1:" + added.VehicleID
	if got := decodeQR(t, qr1); got != wantQR {
		t.Fatalf("QR content mismatch: got %q want %q", got, wantQR)
	}

	// Reprint QR for registered vehicle.
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"qr", "--vehicle-id", added.VehicleID, "--out", qr2, "--data-dir", dataDir}, &stdout, &stderr, defaultHooks())
	if code != 0 {
		t.Fatalf("qr reprint failed: code=%d stderr=%s", code, stderr.String())
	}
	b1, _ := os.ReadFile(qr1)
	b2, _ := os.ReadFile(qr2)
	if !bytes.Equal(b1, b2) {
		t.Fatal("reprinted PNG bytes differ from original")
	}

	// Verify stored vehicle via HTTP handler.
	st, err := store.Open(dataDir, store.OpenOptions{RequireExisting: true})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	rec := httptest.NewRecorder()
	httpapi.NewHandler(st, nil).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, httpapi.APIPrefix+"/vehicles", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), added.VehicleID) || !strings.Contains(rec.Body.String(), "合成家用车") {
		t.Fatalf("HTTP list mismatch: code=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestCLIPrintFailureKeepsIDForReprint(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "data")
	outPath := filepath.Join(t.TempDir(), "vehicle.png")

	var stdout, stderr bytes.Buffer
	failingHooks := cliHooks{
		saveQR: func(uuid.UUID, string) error {
			return errors.New("disk write failed")
		},
	}
	code := run([]string{"add", "--name", "合成家用车", "--qr", outPath, "--data-dir", dataDir}, &stdout, &stderr, failingHooks)
	if code != 1 {
		t.Fatalf("expected exit 1 on QR failure, got %d", code)
	}
	var added struct {
		VehicleID string `json:"vehicle_id"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &added); err != nil {
		t.Fatalf("expected vehicle_id on stdout even when QR fails: %q (%v)", stdout.String(), err)
	}
	if !strings.Contains(stderr.String(), "disk write failed") {
		t.Fatalf("expected error on stderr, got %q", stderr.String())
	}

	// Reprint using saved vehicle_id succeeds.
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"qr", "--vehicle-id", added.VehicleID, "--out", outPath, "--data-dir", dataDir}, &stdout, &stderr, defaultHooks())
	if code != 0 {
		t.Fatalf("reprint after failure failed: code=%d stderr=%s", code, stderr.String())
	}
	if got := decodeQR(t, outPath); got != "family-parking:v1:"+added.VehicleID {
		t.Fatalf("reprint QR decode mismatch: %q", got)
	}
}

func TestCLIFailureExitCodesAndBackupAndHealthcheck(t *testing.T) {
	emptyDir := t.TempDir()
	outDir := t.TempDir()

	// Invalid name (blank & >80 runes) -> exit 1, no DB created.
	for _, badName := range []string{"   ", strings.Repeat("车", 81)} {
		var stdout, stderr bytes.Buffer
		code := run([]string{"add", "--name", badName, "--qr", filepath.Join(outDir, "x.png"), "--data-dir", emptyDir}, &stdout, &stderr, defaultHooks())
		if code != 1 {
			t.Fatalf("expected exit 1 for bad name %q, got %d", badName, code)
		}
	}
	// Output directory missing -> exit 1, no DB created.
	{
		var stdout, stderr bytes.Buffer
		code := run([]string{"add", "--name", "车", "--qr", filepath.Join(outDir, "missing", "x.png"), "--data-dir", emptyDir}, &stdout, &stderr, defaultHooks())
		if code != 1 {
			t.Fatalf("expected exit 1 for missing qr dir, got %d", code)
		}
		if _, err := os.Stat(filepath.Join(emptyDir, store.DatabaseFilename)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("failed add must not initialize DB, stat err=%v", err)
		}
	}

	// qr on nonexistent DB -> exit 1 without creating DB.
	{
		var stdout, stderr bytes.Buffer
		code := run([]string{"qr", "--vehicle-id", uuid.New().String(), "--out", filepath.Join(outDir, "x.png"), "--data-dir", emptyDir}, &stdout, &stderr, defaultHooks())
		if code != 1 {
			t.Fatalf("expected exit 1 for qr on empty dir, got %d", code)
		}
	}

	// backup on nonexistent DB -> exit 1.
	{
		var stdout, stderr bytes.Buffer
		code := run([]string{"backup", "--out", filepath.Join(outDir, "b.sqlite3"), "--data-dir", emptyDir}, &stdout, &stderr, defaultHooks())
		if code != 1 {
			t.Fatalf("expected exit 1 for backup on empty dir, got %d", code)
		}
	}

	// Create vehicle, run backup CLI, verify snapshot & JSON output.
	dataDir := filepath.Join(t.TempDir(), "data")
	var stdout, stderr bytes.Buffer
	if code := run([]string{"add", "--name", "备份车", "--qr", filepath.Join(outDir, "b.png"), "--data-dir", dataDir}, &stdout, &stderr, defaultHooks()); code != 0 {
		t.Fatalf("add failed: %s", stderr.String())
	}

	// qr for unknown UUID -> exit 1 + "Vehicle not found."
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"qr", "--vehicle-id", uuid.New().String(), "--out", filepath.Join(outDir, "missing.png"), "--data-dir", dataDir}, &stdout, &stderr, defaultHooks()); code != 1 || !strings.Contains(stderr.String(), "Vehicle not found.") {
		t.Fatalf("expected exit 1 Vehicle not found, got code=%d stderr=%q", code, stderr.String())
	}

	// backup succeeds and produces valid verified snapshot.
	backupFile := filepath.Join(outDir, "parking-backup.sqlite3")
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"backup", "--out", backupFile, "--data-dir", dataDir}, &stdout, &stderr, defaultHooks()); code != 0 {
		t.Fatalf("backup CLI failed: code=%d stderr=%s", code, stderr.String())
	}
	var backupOut struct {
		Vehicles        int    `json:"vehicles"`
		IntegrityCheck  string `json:"integrity_check"`
		ForeignKeyCheck string `json:"foreign_key_check"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &backupOut); err != nil {
		t.Fatalf("parse backup stdout: %v", err)
	}
	if backupOut.Vehicles != 1 || backupOut.IntegrityCheck != "ok" || backupOut.ForeignKeyCheck != "ok" {
		t.Fatalf("unexpected backup output: %+v", backupOut)
	}
	if count, err := store.VerifySnapshot(context.Background(), backupFile); err != nil || count != 1 {
		t.Fatalf("VerifySnapshot failed: count=%d err=%v", count, err)
	}

	// healthcheck CLI against healthy and unhealthy httptest servers.
	healthySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	}))
	defer healthySrv.Close()
	stderr.Reset()
	if code := run([]string{"healthcheck", "--url", healthySrv.URL, "--timeout", (2 * time.Second).String()}, &stdout, &stderr, defaultHooks()); code != 0 {
		t.Fatalf("expected healthcheck exit 0, got %d (%s)", code, stderr.String())
	}

	unhealthySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"detail":"Parking database unavailable."}`))
	}))
	defer unhealthySrv.Close()
	stderr.Reset()
	if code := run([]string{"healthcheck", "--url", unhealthySrv.URL}, &stdout, &stderr, defaultHooks()); code != 1 {
		t.Fatalf("expected healthcheck exit 1 on 503, got %d", code)
	}
}
