package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

func strPtr(s string) *string { return &s }

func TestOpenPragmasEmptyInitAndSchemaGuards(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()

	// RequireExisting fails cleanly on empty dir without creating file.
	if _, err := Open(dir, OpenOptions{RequireExisting: true}); !errors.Is(err, ErrDatabaseNotFound) {
		t.Fatalf("expected ErrDatabaseNotFound, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, DatabaseFilename)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("RequireExisting must not create database file, stat err=%v", err)
	}

	// Empty volume init creates parking.sqlite3 with expected pragmas.
	st, err := Open(dir, OpenOptions{})
	if err != nil {
		t.Fatalf("Open empty dir failed: %v", err)
	}
	defer st.Close()

	var fk int
	if err := st.db.QueryRowContext(ctx, "PRAGMA foreign_keys").Scan(&fk); err != nil {
		t.Fatalf("PRAGMA foreign_keys query failed: %v", err)
	}
	if fk != 1 {
		t.Fatalf("expected foreign_keys=1, got %d", fk)
	}

	var busy int
	if err := st.db.QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&busy); err != nil {
		t.Fatalf("PRAGMA busy_timeout query failed: %v", err)
	}
	if busy != BusyTimeoutMS {
		t.Fatalf("expected busy_timeout=%d, got %d", BusyTimeoutMS, busy)
	}

	// Foreign key enforcement prevents inserting latest_parking for unknown vehicle.
	_, err = st.db.ExecContext(
		ctx,
		upsertLatestParkingSQL,
		uuid.New().String(),
		uuid.New().String(),
		12.34,
		56.78,
		time.Now().UTC().UnixMicro(),
		time.Now().UTC().UnixMicro(),
		nil,
	)
	if err == nil {
		t.Fatal("expected foreign key error inserting latest_parking for nonexistent vehicle")
	}

	// Unrelated existing SQLite DB must be rejected instead of silently adding tables.
	wrongDir := t.TempDir()
	wrongDBPath := filepath.Join(wrongDir, DatabaseFilename)
	rawDB, err := sql.Open("sqlite", sqliteDSN(wrongDBPath, false))
	if err != nil {
		t.Fatalf("open wrong db: %v", err)
	}
	if _, err := rawDB.ExecContext(ctx, "CREATE TABLE other_app (id INTEGER PRIMARY KEY)"); err != nil {
		t.Fatalf("create unrelated table: %v", err)
	}
	_ = rawDB.Close()

	if _, err := Open(wrongDir, OpenOptions{}); !errors.Is(err, ErrInvalidSchema) {
		t.Fatalf("expected ErrInvalidSchema for unrelated database, got %v", err)
	}
}

func TestStoreBusinessRulesConcurrencyAndRestart(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	baseNow := time.Date(2026, 12, 10, 10, 0, 0, 123456000, time.UTC)

	st, err := Open(dir, OpenOptions{Clock: func() time.Time { return baseNow }})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	// Invalid names rejected.
	if _, err := st.AddVehicle(ctx, "   "); !errors.Is(err, ErrInvalidVehicleName) {
		t.Fatalf("expected ErrInvalidVehicleName for blank, got %v", err)
	}
	if _, err := st.AddVehicle(ctx, strings.Repeat("车", 81)); !errors.Is(err, ErrInvalidVehicleName) {
		t.Fatalf("expected ErrInvalidVehicleName for 81 runes, got %v", err)
	}
	// Exact 80 Chinese runes allowed and trimmed.
	v80, err := st.AddVehicle(ctx, "  "+strings.Repeat("车", 80)+"  ")
	if err != nil {
		t.Fatalf("AddVehicle 80 runes: %v", err)
	}
	if len([]rune(v80.DisplayName)) != 80 {
		t.Fatalf("expected 80 runes after trim, got %d", len([]rune(v80.DisplayName)))
	}

	car, err := st.AddVehicle(ctx, "合成测试车")
	if err != nil {
		t.Fatalf("AddVehicle: %v", err)
	}

	rid1 := uuid.New()
	t1 := time.Date(2026, 12, 10, 9, 55, 0, 123456789, time.UTC) // truncated to .123456
	rec1 := time.Date(2026, 12, 10, 10, 0, 0, 500000999, time.UTC)
	out, pos, err := st.ReportPosition(ctx, car.VehicleID, Report{
		ReportID:   rid1,
		Latitude:   12.3456,
		Longitude:  45.6789,
		CapturedAt: t1,
		Note:       strPtr("B2"),
	}, rec1)
	if err != nil || out != OutcomeApplied {
		t.Fatalf("first report: out=%q err=%v", out, err)
	}
	if pos.Report.CapturedAt.Nanosecond() != 123456000 {
		t.Fatalf("expected microsecond truncation, got %v", pos.Report.CapturedAt)
	}
	if pos.ReceivedAt.Nanosecond() != 500000000 {
		t.Fatalf("expected received_at microsecond truncation, got %v", pos.ReceivedAt)
	}

	// Duplicate with later receivedAt does not refresh received_at.
	rec2 := rec1.Add(2 * time.Minute)
	out, posDup, err := st.ReportPosition(ctx, car.VehicleID, Report{
		ReportID:   rid1,
		Latitude:   12.3456,
		Longitude:  45.6789,
		CapturedAt: t1.In(time.FixedZone("UTC+8", 8*3600)),
		Note:       strPtr("B2"),
	}, rec2)
	if err != nil || out != OutcomeDuplicate {
		t.Fatalf("duplicate report: out=%q err=%v", out, err)
	}
	if !posDup.ReceivedAt.Equal(pos.ReceivedAt) {
		t.Fatalf("duplicate refreshed received_at: got %v want %v", posDup.ReceivedAt, pos.ReceivedAt)
	}

	// Conflict: same report_id, note changed from "B2" to nil or "" or different coord.
	for _, bad := range []Report{
		{ReportID: rid1, Latitude: 12.3456, Longitude: 45.6789, CapturedAt: t1, Note: nil},
		{ReportID: rid1, Latitude: 12.3456, Longitude: 45.6789, CapturedAt: t1, Note: strPtr("")},
		{ReportID: rid1, Latitude: 12.3457, Longitude: 45.6789, CapturedAt: t1, Note: strPtr("B2")},
		{ReportID: rid1, Latitude: 12.3456, Longitude: 45.6789, CapturedAt: t1.Add(time.Microsecond), Note: strPtr("B2")},
	} {
		if _, _, err := st.ReportPosition(ctx, car.VehicleID, bad, rec2); !errors.Is(err, ErrReportConflict) {
			t.Fatalf("expected ErrReportConflict for %+v, got %v", bad, err)
		}
	}

	// Stale: same timestamp different ID AND earlier timestamp.
	for _, older := range []Report{
		{ReportID: uuid.New(), Latitude: 1.0, Longitude: 2.0, CapturedAt: t1, Note: nil},
		{ReportID: uuid.New(), Latitude: 1.0, Longitude: 2.0, CapturedAt: t1.Add(-time.Microsecond), Note: nil},
	} {
		out, posStale, err := st.ReportPosition(ctx, car.VehicleID, older, rec2)
		if err != nil || out != OutcomeStale {
			t.Fatalf("stale report: out=%q err=%v", out, err)
		}
		if posStale.Report.ReportID != rid1 || !posStale.ReceivedAt.Equal(pos.ReceivedAt) {
			t.Fatalf("stale returned wrong authoritative record: %+v", posStale)
		}
	}

	// Concurrent submissions keep strictly newest report.
	seconds := []int{5, 2, 14, 3, 9, 20, 1, 18}
	reports := make([]Report, len(seconds))
	for i, sec := range seconds {
		reports[i] = Report{
			ReportID:   uuid.New(),
			Latitude:   float64(sec),
			Longitude:  float64(sec) * 2,
			CapturedAt: time.Date(2026, 12, 10, 9, 59, sec, 0, time.UTC),
			Note:       strPtr("concurrent"),
		}
	}
	var wg sync.WaitGroup
	errs := make(chan error, len(reports))
	for _, r := range reports {
		wg.Add(1)
		go func(rep Report) {
			defer wg.Done()
			_, _, err := st.ReportPosition(ctx, car.VehicleID, rep, rec2)
			if err != nil {
				errs <- err
			}
		}(r)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent report error: %v", err)
	}

	// Reopen store to verify persistence across restarts.
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	st2, err := Open(dir, OpenOptions{RequireExisting: true})
	if err != nil {
		t.Fatalf("Reopen: %v", err)
	}
	defer st2.Close()

	got, err := st2.GetVehicle(ctx, car.VehicleID)
	if err != nil {
		t.Fatalf("GetVehicle after reopen: %v", err)
	}
	if got.LatestParking == nil || got.LatestParking.Report.ReportID != reports[5].ReportID {
		t.Fatalf("expected newest report (sec=20) to win, got %+v", got.LatestParking)
	}

	// Old replaced rid1 resubmitted later is NOT a conflict (no global dedup), just stale.
	out, _, err = st2.ReportPosition(ctx, car.VehicleID, Report{
		ReportID:   rid1,
		Latitude:   9.9,
		Longitude:  8.8,
		CapturedAt: t1,
		Note:       strPtr("different"),
	}, rec2)
	if err != nil || out != OutcomeStale {
		t.Fatalf("expected stale for replaced report_id, got out=%q err=%v", out, err)
	}
}

func TestCheckCorruptAndMissingDB(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := Open(dir, OpenOptions{})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	if err := st.Check(ctx); err != nil {
		t.Fatalf("Check healthy db: %v", err)
	}

	// Close before overwriting on Windows if locked; also verify Check catches corruption.
	dbPath := st.Path()
	_ = st.Close()
	if err := os.WriteFile(dbPath, []byte("invalid database"), 0o600); err != nil {
		t.Fatalf("corrupt file: %v", err)
	}
	if err := st.Check(ctx); err == nil {
		t.Fatal("expected Check to fail on corrupted database")
	}

	if err := os.Remove(dbPath); err != nil {
		t.Fatalf("remove file: %v", err)
	}
	if err := st.Check(ctx); err == nil {
		t.Fatal("expected Check to fail on missing database")
	}
	if _, err := os.Stat(dbPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Check must not recreate missing database, err=%v", err)
	}
}

func TestBackupVerifyAndRestore(t *testing.T) {
	ctx := context.Background()
	srcDir := t.TempDir()
	backupDir := t.TempDir()

	st, err := Open(srcDir, OpenOptions{})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	car, err := st.AddVehicle(ctx, "备份测试车")
	if err != nil {
		t.Fatalf("AddVehicle: %v", err)
	}
	rid := uuid.New()
	capTime := time.Date(2026, 12, 10, 9, 59, 0, 123000000, time.UTC)
	recTime := time.Date(2026, 12, 10, 10, 0, 0, 456000000, time.UTC)
	if _, _, err := st.ReportPosition(ctx, car.VehicleID, Report{
		ReportID:   rid,
		Latitude:   12.34,
		Longitude:  56.78,
		CapturedAt: capTime,
		Note:       strPtr("快照备注"),
	}, recTime); err != nil {
		t.Fatalf("ReportPosition: %v", err)
	}

	// Refuses overwriting live DB.
	if _, err := st.Backup(ctx, st.Path()); err == nil {
		t.Fatal("expected error when backup output equals live database path")
	}
	// Refuses directory output path.
	if _, err := st.Backup(ctx, backupDir); err == nil {
		t.Fatal("expected error when backup output is a directory")
	}

	backupFile := filepath.Join(backupDir, "parking-backup.sqlite3")
	res, err := st.Backup(ctx, backupFile)
	if err != nil {
		t.Fatalf("Backup: %v", err)
	}
	if res.VehicleCount != 1 || res.IntegrityCheck != "ok" || res.ForeignKeyCheck != "ok" {
		t.Fatalf("unexpected backup result: %+v", res)
	}

	// Second backup atomically replaces existing backup file.
	if _, err := st.Backup(ctx, backupFile); err != nil {
		t.Fatalf("Second Backup overwrite: %v", err)
	}

	// Restore into a fresh directory and verify read + subsequent write.
	restoreDir := t.TempDir()
	raw, err := os.ReadFile(backupFile)
	if err != nil {
		t.Fatalf("read backup: %v", err)
	}
	if err := os.WriteFile(filepath.Join(restoreDir, DatabaseFilename), raw, 0o600); err != nil {
		t.Fatalf("write restored db: %v", err)
	}

	restored, err := Open(restoreDir, OpenOptions{RequireExisting: true})
	if err != nil {
		t.Fatalf("Open restored db: %v", err)
	}
	defer restored.Close()

	got, err := restored.GetVehicle(ctx, car.VehicleID)
	if err != nil {
		t.Fatalf("GetVehicle restored: %v", err)
	}
	if got.DisplayName != "备份测试车" || got.LatestParking == nil ||
		got.LatestParking.Report.ReportID != rid ||
		got.LatestParking.Report.Note == nil || *got.LatestParking.Report.Note != "快照备注" {
		t.Fatalf("restored vehicle mismatch: %+v", got)
	}

	// Verify restored DB accepts new writes.
	out, _, err := restored.ReportPosition(ctx, car.VehicleID, Report{
		ReportID:   uuid.New(),
		Latitude:   13.0,
		Longitude:  57.0,
		CapturedAt: capTime.Add(time.Minute),
		Note:       nil,
	}, recTime.Add(time.Minute))
	if err != nil || out != OutcomeApplied {
		t.Fatalf("write after restore failed: out=%q err=%v", out, err)
	}
}

func TestPythonGoPythonDatabaseRoundtrip(t *testing.T) {
	pythonExe, err := exec.LookPath("python")
	if err != nil {
		pythonExe, err = exec.LookPath("python3")
		if err != nil {
			t.Skip("python not installed in PATH")
		}
	}

	backendRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatalf("resolve backend root: %v", err)
	}
	if _, err := os.Stat(filepath.Join(backendRoot, "parking", "store.py")); err != nil {
		t.Skipf("python parking package not found at %s", backendRoot)
	}

	dataDir := t.TempDir()
	runPython := func(script string) string {
		t.Helper()
		cmd := exec.Command(pythonExe, "-c", script, dataDir)
		cmd.Dir = backendRoot
		cmd.Env = append(os.Environ(), "PYTHONPATH="+backendRoot)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("python step failed: %v\noutput:\n%s", err, string(out))
		}
		return strings.TrimSpace(string(out))
	}

	// Step 1: Python creates DB, adds 2 synthetic vehicles, writes initial parking.
	pyInit := runPython(`
import json, sys
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID
from parking.store import ParkingStore, Report

store = ParkingStore(Path(sys.argv[1]))
v1 = store.add_vehicle("合成车一")
v2 = store.add_vehicle("合成车二")
r1 = UUID("11111111-1111-4111-8111-111111111111")
outcome, pos = store.report_position(
    v1.vehicle_id,
    Report(r1, 12.345678, 45.678901, datetime(2026, 12, 10, 9, 50, 0, 123456, tzinfo=UTC), "Python首条"),
    datetime(2026, 12, 10, 9, 51, 0, 654321, tzinfo=UTC),
)
assert outcome == "applied"
print(json.dumps({"v1": str(v1.vehicle_id), "v2": str(v2.vehicle_id)}))
`)

	var ids struct {
		V1 string `json:"v1"`
		V2 string `json:"v2"`
	}
	if err := json.Unmarshal([]byte(pyInit), &ids); err != nil {
		t.Fatalf("parse python init output %q: %v", pyInit, err)
	}
	v1ID := uuid.MustParse(ids.V1)
	v2ID := uuid.MustParse(ids.V2)

	// Step 2: Go opens Python DB, verifies exact state, updates v1 & writes v2.
	ctx := context.Background()
	st, err := Open(dataDir, OpenOptions{RequireExisting: true})
	if err != nil {
		t.Fatalf("Go Open Python DB: %v", err)
	}
	list, err := st.ListVehicles(ctx)
	if err != nil {
		t.Fatalf("Go ListVehicles: %v", err)
	}
	if len(list) != 2 || list[0].VehicleID != v1ID || list[1].VehicleID != v2ID {
		t.Fatalf("Go vehicle order mismatch: %+v", list)
	}
	if list[0].DisplayName != "合成车一" || list[0].LatestParking == nil ||
		list[0].LatestParking.Report.Latitude != 12.345678 ||
		list[0].LatestParking.Report.Longitude != 45.678901 ||
		list[0].LatestParking.Report.CapturedAt != time.Date(2026, 12, 10, 9, 50, 0, 123456000, time.UTC) ||
		list[0].LatestParking.ReceivedAt != time.Date(2026, 12, 10, 9, 51, 0, 654321000, time.UTC) ||
		list[0].LatestParking.Report.Note == nil || *list[0].LatestParking.Report.Note != "Python首条" {
		t.Fatalf("Go read of Python record mismatch: %+v", list[0])
	}
	if list[1].LatestParking != nil {
		t.Fatalf("expected v2 latest_parking nil, got %+v", list[1].LatestParking)
	}

	// Go updates v1 with newer report & writes v2 with nil note.
	r2 := uuid.MustParse("22222222-2222-4222-8222-222222222222")
	r3 := uuid.MustParse("33333333-3333-4333-8333-333333333333")
	out, _, err := st.ReportPosition(ctx, v1ID, Report{
		ReportID:   r2,
		Latitude:   -23.456789,
		Longitude:  98.765432,
		CapturedAt: time.Date(2026, 12, 10, 9, 55, 0, 777000000, time.UTC),
		Note:       strPtr("Go更新"),
	}, time.Date(2026, 12, 10, 9, 56, 0, 888000000, time.UTC))
	if err != nil || out != OutcomeApplied {
		t.Fatalf("Go update v1: out=%q err=%v", out, err)
	}
	out, _, err = st.ReportPosition(ctx, v2ID, Report{
		ReportID:   r3,
		Latitude:   0.0,
		Longitude:  0.0,
		CapturedAt: time.Date(2026, 12, 10, 9, 52, 0, 0, time.UTC),
		Note:       nil,
	}, time.Date(2026, 12, 10, 9, 52, 1, 0, time.UTC))
	if err != nil || out != OutcomeApplied {
		t.Fatalf("Go update v2: out=%q err=%v", out, err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Go Close: %v", err)
	}

	// Step 3: Python reopens DB, verifies Go's writes, and writes another update.
	runPython(`
import sys
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID
from parking.store import ParkingStore, Report

store = ParkingStore(Path(sys.argv[1]))
cars = store.list_vehicles()
assert len(cars) == 2
assert cars[0].display_name == "合成车一"
assert str(cars[0].latest_parking.report.report_id) == "22222222-2222-4222-8222-222222222222"
assert cars[0].latest_parking.report.latitude == -23.456789
assert cars[0].latest_parking.report.longitude == 98.765432
assert cars[0].latest_parking.report.captured_at == datetime(2026, 12, 10, 9, 55, 0, 777000, tzinfo=UTC)
assert cars[0].latest_parking.received_at == datetime(2026, 12, 10, 9, 56, 0, 888000, tzinfo=UTC)
assert cars[0].latest_parking.report.note == "Go更新"

assert cars[1].display_name == "合成车二"
assert str(cars[1].latest_parking.report.report_id) == "33333333-3333-4333-8333-333333333333"
assert cars[1].latest_parking.report.latitude == 0.0
assert cars[1].latest_parking.report.longitude == 0.0
assert cars[1].latest_parking.report.note is None

# Python writes a subsequent update cleanly
r4 = UUID("44444444-4444-4444-8444-444444444444")
outcome, pos = store.report_position(
    cars[0].vehicle_id,
    Report(r4, 10.5, 20.5, datetime(2026, 12, 10, 10, 0, 0, 0, tzinfo=UTC), "Python再更新"),
    datetime(2026, 12, 10, 10, 0, 1, 0, tzinfo=UTC),
)
assert outcome == "applied"
assert pos.report.note == "Python再更新"
`)
}
