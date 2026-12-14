package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	_ "modernc.org/sqlite"
)

const (
	// DatabaseFilename matches the existing Python backend SQLite file name.
	DatabaseFilename = "parking.sqlite3"
	// BusyTimeoutMS matches Python sqlite3.connect(..., timeout=5).
	BusyTimeoutMS = 5000
)

const schemaDDL = `
CREATE TABLE IF NOT EXISTS vehicles (
    vehicle_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS latest_parking (
    vehicle_id TEXT PRIMARY KEY REFERENCES vehicles(vehicle_id),
    report_id TEXT NOT NULL,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    captured_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    note TEXT
);
`

const selectVehiclesSQL = `
SELECT v.vehicle_id, v.display_name, v.created_at,
       p.report_id, p.latitude, p.longitude, p.captured_at, p.received_at, p.note
FROM vehicles AS v
LEFT JOIN latest_parking AS p ON p.vehicle_id = v.vehicle_id
`

const upsertLatestParkingSQL = `
INSERT INTO latest_parking
    (vehicle_id, report_id, latitude, longitude, captured_at, received_at, note)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(vehicle_id) DO UPDATE SET
    report_id = excluded.report_id,
    latitude = excluded.latitude,
    longitude = excluded.longitude,
    captured_at = excluded.captured_at,
    received_at = excluded.received_at,
    note = excluded.note
`

var (
	ErrVehicleNotFound    = errors.New("Vehicle not found.")
	ErrReportConflict     = errors.New("Report ID was already used with different content.")
	ErrInvalidVehicleName = errors.New("Vehicle name must contain 1 to 80 characters.")
	ErrDatabaseNotFound   = errors.New("Parking database file does not exist.")
	ErrInvalidSchema      = errors.New("Parking database schema is missing required tables or columns.")
)

type Outcome string

const (
	OutcomeApplied   Outcome = "applied"
	OutcomeDuplicate Outcome = "duplicate"
	OutcomeStale     Outcome = "stale"
)

type Report struct {
	ReportID   uuid.UUID
	Latitude   float64
	Longitude  float64
	CapturedAt time.Time
	Note       *string
}

type ParkingPosition struct {
	Report     Report
	ReceivedAt time.Time
}

type Vehicle struct {
	VehicleID     uuid.UUID
	DisplayName   string
	CreatedAt     time.Time
	LatestParking *ParkingPosition
}

type OpenOptions struct {
	// RequireExisting refuses to initialize a brand-new database when
	// parking.sqlite3 does not yet exist (or is empty).
	RequireExisting bool
	// Clock provides UTC timestamps for vehicle creation. Defaults to time.Now().UTC().
	Clock func() time.Time
}

type BackupResult struct {
	OutputPath      string
	VehicleCount    int
	IntegrityCheck  string
	ForeignKeyCheck string
}

type Store struct {
	path  string
	db    *sql.DB
	clock func() time.Time
}

// DataDir resolves PARKING_DATA_DIR with the same default ("data") as Python.
func DataDir() string {
	if v, ok := os.LookupEnv("PARKING_DATA_DIR"); ok && v != "" {
		return v
	}
	return "data"
}

// RequireExistingFromEnv parses PARKING_REQUIRE_EXISTING_DB (default false).
func RequireExistingFromEnv() bool {
	v := strings.TrimSpace(strings.ToLower(os.Getenv("PARKING_REQUIRE_EXISTING_DB")))
	return v == "1" || v == "true" || v == "yes"
}

// NormalizeUTCMicro truncates a timestamp to UTC microsecond precision (floor).
func NormalizeUTCMicro(t time.Time) time.Time {
	return time.UnixMicro(t.UTC().UnixMicro()).UTC()
}

func sqliteDSN(dbPath string, readOnly bool) string {
	absPath, err := filepath.Abs(dbPath)
	if err == nil {
		dbPath = absPath
	}
	slashed := filepath.ToSlash(dbPath)
	if len(slashed) >= 2 && slashed[1] == ':' {
		// Windows drive path C:/... -> /C:/... in RFC 8089 file URI.
		slashed = "/" + slashed
	}
	u := url.URL{
		Scheme: "file",
		Path:   slashed,
	}
	q := url.Values{}
	q.Add("_pragma", "foreign_keys(1)")
	q.Add("_pragma", fmt.Sprintf("busy_timeout(%d)", BusyTimeoutMS))
	if readOnly {
		q.Set("mode", "ro")
	}
	u.RawQuery = q.Encode()
	return u.String()
}

func Open(directory string, opts OpenOptions) (*Store, error) {
	if strings.TrimSpace(directory) == "" {
		return nil, errors.New("data directory must not be empty")
	}
	clock := opts.Clock
	if clock == nil {
		clock = func() time.Time { return time.Now().UTC() }
	}
	dbPath := filepath.Join(directory, DatabaseFilename)

	info, statErr := os.Stat(dbPath)
	exists := false
	size := int64(0)
	if statErr == nil {
		if info.IsDir() {
			return nil, fmt.Errorf("database path %q is a directory", dbPath)
		}
		exists = true
		size = info.Size()
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return nil, statErr
	}

	if !exists {
		if opts.RequireExisting {
			return nil, fmt.Errorf("%w: %s", ErrDatabaseNotFound, dbPath)
		}
		if err := os.MkdirAll(directory, 0o755); err != nil {
			return nil, err
		}
	} else if size == 0 && opts.RequireExisting {
		return nil, fmt.Errorf("%w: empty file %s", ErrInvalidSchema, dbPath)
	}

	db, err := sql.Open("sqlite", sqliteDSN(dbPath, false))
	if err != nil {
		return nil, err
	}
	// Single-connection pool avoids intra-process SQLITE_BUSY and guarantees
	// write transactions execute on a single dedicated connection.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if exists && size > 0 {
		// Existing non-empty database: validate tables & columns rather than
		// silently creating tables inside an unrelated database file.
		if err := validateSchema(ctx, db); err != nil {
			_ = db.Close()
			return nil, err
		}
	} else {
		if _, err := db.ExecContext(ctx, schemaDDL); err != nil {
			_ = db.Close()
			return nil, err
		}
		if err := validateSchema(ctx, db); err != nil {
			_ = db.Close()
			return nil, err
		}
	}

	return &Store{
		path:  dbPath,
		db:    db,
		clock: clock,
	}, nil
}

func (s *Store) Path() string {
	return s.path
}

func (s *Store) Close() error {
	if s.db == nil {
		return nil
	}
	return s.db.Close()
}

// Check opens a fresh read-only probe against parking.sqlite3 and queries both
// tables so /healthz catches corruption, dropped tables, or deleted files
// without ever creating an empty database.
func (s *Store) Check(ctx context.Context) error {
	info, err := os.Stat(s.path)
	if err != nil {
		return err
	}
	if info.IsDir() || info.Size() == 0 {
		return fmt.Errorf("invalid database file %s", s.path)
	}

	probe, err := sql.Open("sqlite", sqliteDSN(s.path, true))
	if err != nil {
		return err
	}
	defer probe.Close()
	probe.SetMaxOpenConns(1)

	rows, err := probe.QueryContext(ctx, selectVehiclesSQL+" LIMIT 1")
	if err != nil {
		return err
	}
	defer rows.Close()
	if rows.Next() {
		// Scan one row to ensure types/columns are readable.
		if _, err := scanVehicle(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

func (s *Store) AddVehicle(ctx context.Context, displayName string) (Vehicle, error) {
	name := strings.TrimSpace(displayName)
	count := utf8.RuneCountInString(name)
	if count < 1 || count > 80 {
		return Vehicle{}, ErrInvalidVehicleName
	}

	vehicle := Vehicle{
		VehicleID:   uuid.New(),
		DisplayName: name,
		CreatedAt:   NormalizeUTCMicro(s.clock()),
	}

	conn, err := s.db.Conn(ctx)
	if err != nil {
		return Vehicle{}, err
	}
	defer conn.Close()

	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return Vehicle{}, err
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(context.Background(), "ROLLBACK")
		}
	}()

	if _, err := conn.ExecContext(
		ctx,
		"INSERT INTO vehicles (vehicle_id, display_name, created_at) VALUES (?, ?, ?)",
		vehicle.VehicleID.String(),
		vehicle.DisplayName,
		vehicle.CreatedAt.UnixMicro(),
	); err != nil {
		return Vehicle{}, err
	}

	if _, err := conn.ExecContext(ctx, "COMMIT"); err != nil {
		return Vehicle{}, err
	}
	committed = true
	return vehicle, nil
}

func (s *Store) ListVehicles(ctx context.Context) ([]Vehicle, error) {
	rows, err := s.db.QueryContext(ctx, selectVehiclesSQL+" ORDER BY v.created_at, v.vehicle_id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	vehicles := make([]Vehicle, 0)
	for rows.Next() {
		v, err := scanVehicle(rows)
		if err != nil {
			return nil, err
		}
		vehicles = append(vehicles, v)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return vehicles, nil
}

func (s *Store) GetVehicle(ctx context.Context, vehicleID uuid.UUID) (Vehicle, error) {
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return Vehicle{}, err
	}
	defer conn.Close()
	return getVehicleOnConn(ctx, conn, vehicleID)
}

func (s *Store) ReportPosition(
	ctx context.Context,
	vehicleID uuid.UUID,
	report Report,
	receivedAt time.Time,
) (Outcome, ParkingPosition, error) {
	report.CapturedAt = NormalizeUTCMicro(report.CapturedAt)
	receivedAt = NormalizeUTCMicro(receivedAt)
	if report.Note != nil {
		noteCopy := *report.Note
		report.Note = &noteCopy
	}

	conn, err := s.db.Conn(ctx)
	if err != nil {
		return "", ParkingPosition{}, err
	}
	defer conn.Close()

	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return "", ParkingPosition{}, err
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(context.Background(), "ROLLBACK")
		}
	}()

	car, err := getVehicleOnConn(ctx, conn, vehicleID)
	if err != nil {
		return "", ParkingPosition{}, err
	}

	if current := car.LatestParking; current != nil {
		if report.ReportID == current.Report.ReportID {
			if !reportsEqual(report, current.Report) {
				return "", ParkingPosition{}, ErrReportConflict
			}
			return OutcomeDuplicate, *current, nil
		}
		if !report.CapturedAt.After(current.Report.CapturedAt) {
			return OutcomeStale, *current, nil
		}
	}

	var noteArg any
	if report.Note != nil {
		noteArg = *report.Note
	}
	if _, err := conn.ExecContext(
		ctx,
		upsertLatestParkingSQL,
		vehicleID.String(),
		report.ReportID.String(),
		report.Latitude,
		report.Longitude,
		report.CapturedAt.UnixMicro(),
		receivedAt.UnixMicro(),
		noteArg,
	); err != nil {
		return "", ParkingPosition{}, err
	}

	if _, err := conn.ExecContext(ctx, "COMMIT"); err != nil {
		return "", ParkingPosition{}, err
	}
	committed = true
	return OutcomeApplied, ParkingPosition{
		Report:     report,
		ReceivedAt: receivedAt,
	}, nil
}

// Backup writes a consistent SQLite snapshot using VACUUM INTO to a temporary
// file in outPath's parent directory, verifies PRAGMA integrity_check and
// PRAGMA foreign_key_check plus schema readability, and atomically renames the
// verified snapshot into outPath.
func (s *Store) Backup(ctx context.Context, outPath string) (BackupResult, error) {
	if strings.TrimSpace(outPath) == "" {
		return BackupResult{}, errors.New("backup output path must not be empty")
	}
	if info, err := os.Stat(outPath); err == nil && info.IsDir() {
		return BackupResult{}, fmt.Errorf("backup output path %q is a directory", outPath)
	}

	absOut, err := filepath.Abs(outPath)
	if err != nil {
		return BackupResult{}, err
	}
	absSrc, err := filepath.Abs(s.path)
	if err != nil {
		return BackupResult{}, err
	}
	if samePath(absOut, absSrc) {
		return BackupResult{}, errors.New("backup output path must not overwrite the live database")
	}

	parentDir := filepath.Dir(absOut)
	tmpDir, err := os.MkdirTemp(parentDir, ".parking-backup-*")
	if err != nil {
		return BackupResult{}, fmt.Errorf("backup directory %q is not writable: %w", parentDir, err)
	}
	defer os.RemoveAll(tmpDir)

	snapshotPath := filepath.Join(tmpDir, "snapshot.sqlite3")
	if _, err := s.db.ExecContext(ctx, "VACUUM INTO ?", snapshotPath); err != nil {
		return BackupResult{}, fmt.Errorf("create sqlite snapshot: %w", err)
	}

	vehicleCount, err := VerifySnapshot(ctx, snapshotPath)
	if err != nil {
		return BackupResult{}, fmt.Errorf("verify snapshot: %w", err)
	}

	if err := os.Rename(snapshotPath, absOut); err != nil {
		return BackupResult{}, fmt.Errorf("replace backup file: %w", err)
	}

	return BackupResult{
		OutputPath:      absOut,
		VehicleCount:    vehicleCount,
		IntegrityCheck:  "ok",
		ForeignKeyCheck: "ok",
	}, nil
}

// VerifySnapshot opens a SQLite file read-only and checks PRAGMA integrity_check,
// PRAGMA foreign_key_check, required schema, and returns the vehicle count.
func VerifySnapshot(ctx context.Context, dbPath string) (int, error) {
	info, err := os.Stat(dbPath)
	if err != nil {
		return 0, err
	}
	if info.IsDir() || info.Size() == 0 {
		return 0, fmt.Errorf("snapshot %q is empty or a directory", dbPath)
	}

	snap, err := sql.Open("sqlite", sqliteDSN(dbPath, true))
	if err != nil {
		return 0, err
	}
	defer snap.Close()
	snap.SetMaxOpenConns(1)

	if err := checkIntegrity(ctx, snap); err != nil {
		return 0, err
	}
	if err := checkForeignKeys(ctx, snap); err != nil {
		return 0, err
	}
	if err := validateSchema(ctx, snap); err != nil {
		return 0, err
	}

	var count int
	if err := snap.QueryRowContext(ctx, "SELECT COUNT(*) FROM vehicles").Scan(&count); err != nil {
		return 0, err
	}
	return count, nil
}

func checkIntegrity(ctx context.Context, db *sql.DB) error {
	rows, err := db.QueryContext(ctx, "PRAGMA integrity_check")
	if err != nil {
		return err
	}
	defer rows.Close()

	var results []string
	for rows.Next() {
		var msg string
		if err := rows.Scan(&msg); err != nil {
			return err
		}
		results = append(results, msg)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(results) != 1 || results[0] != "ok" {
		return fmt.Errorf("sqlite integrity_check failed: %s", strings.Join(results, "; "))
	}
	return nil
}

func checkForeignKeys(ctx context.Context, db *sql.DB) error {
	rows, err := db.QueryContext(ctx, "PRAGMA foreign_key_check")
	if err != nil {
		return err
	}
	defer rows.Close()

	violations := 0
	for rows.Next() {
		violations++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if violations > 0 {
		return fmt.Errorf("sqlite foreign_key_check found %d violation(s)", violations)
	}
	return nil
}

func validateSchema(ctx context.Context, db *sql.DB) error {
	required := map[string][]string{
		"vehicles":       {"vehicle_id", "display_name", "created_at"},
		"latest_parking": {"vehicle_id", "report_id", "latitude", "longitude", "captured_at", "received_at", "note"},
	}
	for table, wantCols := range required {
		var name string
		err := db.QueryRowContext(
			ctx,
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
			table,
		).Scan(&name)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return fmt.Errorf("%w: missing table %s", ErrInvalidSchema, table)
			}
			return err
		}

		cols, err := tableColumns(ctx, db, table)
		if err != nil {
			return err
		}
		for _, want := range wantCols {
			if !cols[want] {
				return fmt.Errorf("%w: table %s missing column %s", ErrInvalidSchema, table, want)
			}
		}
	}

	rows, err := db.QueryContext(ctx, selectVehiclesSQL+" LIMIT 1")
	if err != nil {
		return err
	}
	defer rows.Close()
	if rows.Next() {
		if _, err := scanVehicle(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

func tableColumns(ctx context.Context, db *sql.DB, table string) (map[string]bool, error) {
	// table is from a static allowlist in validateSchema.
	rows, err := db.QueryContext(ctx, fmt.Sprintf("PRAGMA table_info(%s)", table))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	cols := make(map[string]bool)
	for rows.Next() {
		var (
			cid       int
			name      string
			colType   string
			notNull   int
			dfltValue sql.NullString
			pk        int
		)
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dfltValue, &pk); err != nil {
			return nil, err
		}
		cols[name] = true
	}
	return cols, rows.Err()
}

func getVehicleOnConn(ctx context.Context, conn *sql.Conn, vehicleID uuid.UUID) (Vehicle, error) {
	rows, err := conn.QueryContext(
		ctx,
		selectVehiclesSQL+" WHERE v.vehicle_id = ?",
		vehicleID.String(),
	)
	if err != nil {
		return Vehicle{}, err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return Vehicle{}, err
		}
		return Vehicle{}, ErrVehicleNotFound
	}
	v, err := scanVehicle(rows)
	if err != nil {
		return Vehicle{}, err
	}
	return v, rows.Err()
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanVehicle(row rowScanner) (Vehicle, error) {
	var (
		vehicleIDStr string
		displayName  string
		createdAtUS  int64
		reportIDStr  sql.NullString
		latitude     sql.NullFloat64
		longitude    sql.NullFloat64
		capturedAtUS sql.NullInt64
		receivedAtUS sql.NullInt64
		note         sql.NullString
	)
	if err := row.Scan(
		&vehicleIDStr,
		&displayName,
		&createdAtUS,
		&reportIDStr,
		&latitude,
		&longitude,
		&capturedAtUS,
		&receivedAtUS,
		&note,
	); err != nil {
		return Vehicle{}, err
	}

	vid, err := uuid.Parse(vehicleIDStr)
	if err != nil {
		return Vehicle{}, fmt.Errorf("invalid vehicle_id in database: %w", err)
	}

	var latest *ParkingPosition
	if reportIDStr.Valid {
		rid, err := uuid.Parse(reportIDStr.String)
		if err != nil {
			return Vehicle{}, fmt.Errorf("invalid report_id in database: %w", err)
		}
		if !latitude.Valid || !longitude.Valid || !capturedAtUS.Valid || !receivedAtUS.Valid {
			return Vehicle{}, errors.New("incomplete latest_parking row in database")
		}
		var notePtr *string
		if note.Valid {
			s := note.String
			notePtr = &s
		}
		latest = &ParkingPosition{
			Report: Report{
				ReportID:   rid,
				Latitude:   latitude.Float64,
				Longitude:  longitude.Float64,
				CapturedAt: time.UnixMicro(capturedAtUS.Int64).UTC(),
				Note:       notePtr,
			},
			ReceivedAt: time.UnixMicro(receivedAtUS.Int64).UTC(),
		}
	}

	return Vehicle{
		VehicleID:     vid,
		DisplayName:   displayName,
		CreatedAt:     time.UnixMicro(createdAtUS).UTC(),
		LatestParking: latest,
	}, nil
}

func reportsEqual(a, b Report) bool {
	if a.ReportID != b.ReportID ||
		a.Latitude != b.Latitude ||
		a.Longitude != b.Longitude ||
		!a.CapturedAt.Equal(b.CapturedAt) {
		return false
	}
	if a.Note == nil && b.Note == nil {
		return true
	}
	if a.Note == nil || b.Note == nil {
		return false
	}
	return *a.Note == *b.Note
}

func samePath(a, b string) bool {
	ra, errA := filepath.EvalSymlinks(a)
	if errA == nil {
		a = ra
	}
	rb, errB := filepath.EvalSymlinks(b)
	if errB == nil {
		b = rb
	}
	return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}
