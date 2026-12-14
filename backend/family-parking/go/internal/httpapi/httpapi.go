package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"family-parking/internal/store"
)

const (
	APIPrefix       = "/api/parking/v1"
	maxRequestBytes = 64 << 10 // 64 KiB (nginx enforces 4 KiB externally)
	maxFutureSkew   = 5 * time.Minute
	maxNoteRunes    = 200
)

var rfc3339Re = regexp.MustCompile(
	`^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}:[0-9]{2}` +
		`(?:\.[0-9]+)?(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$`,
)

// StoreBackend is the storage contract needed by the HTTP API handler.
type StoreBackend interface {
	Check(ctx context.Context) error
	ListVehicles(ctx context.Context) ([]store.Vehicle, error)
	GetVehicle(ctx context.Context, vehicleID uuid.UUID) (store.Vehicle, error)
	ReportPosition(
		ctx context.Context,
		vehicleID uuid.UUID,
		report store.Report,
		receivedAt time.Time,
	) (store.Outcome, store.ParkingPosition, error)
}

type Server struct {
	store StoreBackend
	clock func() time.Time
	mux   *http.ServeMux
}

func NewHandler(st StoreBackend, clock func() time.Time) http.Handler {
	if clock == nil {
		clock = func() time.Time { return time.Now().UTC() }
	}
	s := &Server{
		store: st,
		clock: clock,
		mux:   http.NewServeMux(),
	}
	s.mux.HandleFunc("GET /healthz", s.handleHealthz)
	s.mux.HandleFunc("GET "+APIPrefix+"/vehicles", s.handleListVehicles)
	s.mux.HandleFunc("GET "+APIPrefix+"/vehicles/{vehicle_id}", s.handleGetVehicle)
	s.mux.HandleFunc("PUT "+APIPrefix+"/vehicles/{vehicle_id}/latest-parking", s.handlePutLatestParking)
	return s.mux
}

type parkingView struct {
	ReportID   string  `json:"report_id"`
	Latitude   float64 `json:"latitude"`
	Longitude  float64 `json:"longitude"`
	CapturedAt string  `json:"captured_at"`
	ReceivedAt string  `json:"received_at"`
	Note       *string `json:"note"`
}

type vehicleView struct {
	VehicleID     string       `json:"vehicle_id"`
	DisplayName   string       `json:"display_name"`
	LatestParking *parkingView `json:"latest_parking"`
}

type vehiclesView struct {
	Vehicles []vehicleView `json:"vehicles"`
}

type submitView struct {
	Outcome       store.Outcome `json:"outcome"`
	LatestParking parkingView   `json:"latest_parking"`
}

type detailStringResponse struct {
	Detail string `json:"detail"`
}

type validationErrorItem struct {
	Loc  []any  `json:"loc"`
	Msg  string `json:"msg"`
	Type string `json:"type"`
}

type validationErrorResponse struct {
	Detail []validationErrorItem `json:"detail"`
}

func toParkingView(pos store.ParkingPosition) parkingView {
	return parkingView{
		ReportID:   pos.Report.ReportID.String(),
		Latitude:   pos.Report.Latitude,
		Longitude:  pos.Report.Longitude,
		CapturedAt: formatUTCMicro(pos.Report.CapturedAt),
		ReceivedAt: formatUTCMicro(pos.ReceivedAt),
		Note:       pos.Report.Note,
	}
}

func toVehicleView(car store.Vehicle) vehicleView {
	var latest *parkingView
	if car.LatestParking != nil {
		pv := toParkingView(*car.LatestParking)
		latest = &pv
	}
	return vehicleView{
		VehicleID:     car.VehicleID.String(),
		DisplayName:   car.DisplayName,
		LatestParking: latest,
	}
}

// formatUTCMicro matches Python/Pydantic v2 UTC datetime JSON formatting:
// whole seconds omit fractional digits ("...Z"), while sub-second values
// emit 6-digit microseconds ("...123400Z").
func formatUTCMicro(t time.Time) string {
	u := store.NormalizeUTCMicro(t)
	if u.Nanosecond() == 0 {
		return u.Format("2006-01-02T15:04:05Z")
	}
	return u.Format("2006-01-02T15:04:05.000000Z")
}

func writeJSON(w http.ResponseWriter, status int, payload any, noStore bool) {
	data, err := json.Marshal(payload)
	if err != nil {
		http.Error(w, `{"detail":"Internal server error."}`, http.StatusInternalServerError)
		return
	}
	if noStore {
		w.Header().Set("Cache-Control", "no-store")
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

func writeDetailError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, detailStringResponse{Detail: msg}, false)
}

func writeValidationErrors(w http.ResponseWriter, items []validationErrorItem) {
	writeJSON(w, http.StatusUnprocessableEntity, validationErrorResponse{Detail: items}, false)
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	if err := s.store.Check(r.Context()); err != nil {
		writeDetailError(w, http.StatusServiceUnavailable, "Parking database unavailable.")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"}, false)
}

func (s *Server) handleListVehicles(w http.ResponseWriter, r *http.Request) {
	cars, err := s.store.ListVehicles(r.Context())
	if err != nil {
		writeDetailError(w, http.StatusInternalServerError, "Internal server error.")
		return
	}
	views := make([]vehicleView, 0, len(cars))
	for _, car := range cars {
		views = append(views, toVehicleView(car))
	}
	writeJSON(w, http.StatusOK, vehiclesView{Vehicles: views}, true)
}

func (s *Server) handleGetVehicle(w http.ResponseWriter, r *http.Request) {
	vehicleID, err := uuid.Parse(r.PathValue("vehicle_id"))
	if err != nil {
		writeValidationErrors(w, []validationErrorItem{
			{
				Loc:  []any{"path", "vehicle_id"},
				Msg:  "Input should be a valid UUID.",
				Type: "uuid_parsing",
			},
		})
		return
	}

	car, err := s.store.GetVehicle(r.Context(), vehicleID)
	if err != nil {
		if errors.Is(err, store.ErrVehicleNotFound) {
			writeDetailError(w, http.StatusNotFound, "Vehicle not found.")
			return
		}
		writeDetailError(w, http.StatusInternalServerError, "Internal server error.")
		return
	}
	writeJSON(w, http.StatusOK, toVehicleView(car), true)
}

func (s *Server) handlePutLatestParking(w http.ResponseWriter, r *http.Request) {
	var errs []validationErrorItem

	vehicleID, pathErr := uuid.Parse(r.PathValue("vehicle_id"))
	if pathErr != nil {
		errs = append(errs, validationErrorItem{
			Loc:  []any{"path", "vehicle_id"},
			Msg:  "Input should be a valid UUID.",
			Type: "uuid_parsing",
		})
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBytes)
	bodyBytes, readErr := io.ReadAll(r.Body)
	if readErr != nil {
		var maxErr *http.MaxBytesError
		if errors.As(readErr, &maxErr) {
			writeDetailError(w, http.StatusRequestEntityTooLarge, "Request body too large.")
			return
		}
		errs = append(errs, validationErrorItem{
			Loc:  []any{"body"},
			Msg:  "Failed to read request body.",
			Type: "json_invalid",
		})
		writeValidationErrors(w, errs)
		return
	}

	report, bodyErrs := parseReportJSON(bodyBytes)
	errs = append(errs, bodyErrs...)
	if len(errs) > 0 {
		writeValidationErrors(w, errs)
		return
	}

	receivedAt := store.NormalizeUTCMicro(s.clock())
	if report.CapturedAt.Sub(receivedAt) > maxFutureSkew {
		writeDetailError(
			w,
			http.StatusUnprocessableEntity,
			"Capture time is more than 5 minutes ahead of the server.",
		)
		return
	}

	outcome, pos, err := s.store.ReportPosition(r.Context(), vehicleID, report, receivedAt)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrVehicleNotFound):
			writeDetailError(w, http.StatusNotFound, "Vehicle not found.")
		case errors.Is(err, store.ErrReportConflict):
			writeDetailError(w, http.StatusConflict, "Report ID was already used with different content.")
		default:
			writeDetailError(w, http.StatusInternalServerError, "Internal server error.")
		}
		return
	}

	writeJSON(w, http.StatusOK, submitView{
		Outcome:       outcome,
		LatestParking: toParkingView(pos),
	}, true)
}

func parseReportJSON(body []byte) (store.Report, []validationErrorItem) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return store.Report{}, []validationErrorItem{
			{Loc: []any{"body"}, Msg: "JSON decode error", Type: "json_invalid"},
		}
	}

	// Validate full JSON syntax & ensure no trailing garbage.
	var generic any
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	if err := dec.Decode(&generic); err != nil {
		return store.Report{}, []validationErrorItem{
			{Loc: []any{"body"}, Msg: "JSON decode error", Type: "json_invalid"},
		}
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return store.Report{}, []validationErrorItem{
			{Loc: []any{"body"}, Msg: "JSON decode error", Type: "json_invalid"},
		}
	}
	if trimmed[0] != '{' {
		return store.Report{}, []validationErrorItem{
			{Loc: []any{"body"}, Msg: "Input should be a valid JSON object.", Type: "model_attributes_type"},
		}
	}

	var fields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &fields); err != nil || fields == nil {
		return store.Report{}, []validationErrorItem{
			{Loc: []any{"body"}, Msg: "JSON decode error", Type: "json_invalid"},
		}
	}

	var (
		out  store.Report
		errs []validationErrorItem
	)

	// report_id (required UUID string)
	if raw, ok := fields["report_id"]; !ok {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "report_id"}, Msg: "Field required", Type: "missing",
		})
	} else if s, ok := parseJSONString(raw); !ok {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "report_id"}, Msg: "Input should be a valid UUID string.", Type: "uuid_type",
		})
	} else if id, err := uuid.Parse(s); err != nil {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "report_id"}, Msg: "Input should be a valid UUID.", Type: "uuid_parsing",
		})
	} else {
		out.ReportID = id
	}

	// latitude (required strict finite JSON number in [-90, 90])
	if raw, ok := fields["latitude"]; !ok {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "latitude"}, Msg: "Field required", Type: "missing",
		})
	} else if lat, ok := parseStrictJSONNumber(raw); !ok {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "latitude"}, Msg: "Input should be a valid number", Type: "float_type",
		})
	} else if lat < -90 {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "latitude"}, Msg: "Input should be greater than or equal to -90", Type: "greater_than_equal",
		})
	} else if lat > 90 {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "latitude"}, Msg: "Input should be less than or equal to 90", Type: "less_than_equal",
		})
	} else {
		out.Latitude = lat
	}

	// longitude (required strict finite JSON number in [-180, 180])
	if raw, ok := fields["longitude"]; !ok {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "longitude"}, Msg: "Field required", Type: "missing",
		})
	} else if lon, ok := parseStrictJSONNumber(raw); !ok {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "longitude"}, Msg: "Input should be a valid number", Type: "float_type",
		})
	} else if lon < -180 {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "longitude"}, Msg: "Input should be greater than or equal to -180", Type: "greater_than_equal",
		})
	} else if lon > 180 {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "longitude"}, Msg: "Input should be less than or equal to 180", Type: "less_than_equal",
		})
	} else {
		out.Longitude = lon
	}

	// captured_at (required RFC 3339 string with timezone, normalized to UTC microseconds)
	if raw, ok := fields["captured_at"]; !ok {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "captured_at"}, Msg: "Field required", Type: "missing",
		})
	} else if s, ok := parseJSONString(raw); !ok {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "captured_at"}, Msg: "Capture time must use RFC 3339 with a timezone.", Type: "value_error",
		})
	} else if ts, msg, ok := parseRFC3339UTCMicro(s); !ok {
		errs = append(errs, validationErrorItem{
			Loc: []any{"body", "captured_at"}, Msg: msg, Type: "value_error",
		})
	} else {
		out.CapturedAt = ts
	}

	// note (optional string | null, at most 200 Unicode code points)
	if raw, ok := fields["note"]; ok {
		tb := bytes.TrimSpace(raw)
		if !bytes.Equal(tb, []byte("null")) {
			if s, ok := parseJSONString(tb); !ok {
				errs = append(errs, validationErrorItem{
					Loc: []any{"body", "note"}, Msg: "Input should be a valid string", Type: "string_type",
				})
			} else if utf8.RuneCountInString(s) > maxNoteRunes {
				errs = append(errs, validationErrorItem{
					Loc: []any{"body", "note"}, Msg: "String should have at most 200 characters", Type: "string_too_long",
				})
			} else {
				noteVal := s
				out.Note = &noteVal
			}
		}
	}

	return out, errs
}

func parseJSONString(raw json.RawMessage) (string, bool) {
	b := bytes.TrimSpace(raw)
	if len(b) < 2 || b[0] != '"' {
		return "", false
	}
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return "", false
	}
	return s, true
}

func parseStrictJSONNumber(raw json.RawMessage) (float64, bool) {
	b := bytes.TrimSpace(raw)
	if len(b) == 0 {
		return 0, false
	}
	if b[0] != '-' && (b[0] < '0' || b[0] > '9') {
		return 0, false
	}
	v, err := strconv.ParseFloat(string(b), 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, false
	}
	if v == 0 {
		v = 0
	}
	return v, true
}

func parseRFC3339UTCMicro(raw string) (time.Time, string, bool) {
	if !rfc3339Re.MatchString(raw) {
		return time.Time{}, "Capture time must use RFC 3339 with a timezone.", false
	}
	upper := strings.ToUpper(raw)
	if dot := strings.IndexByte(upper, '.'); dot >= 0 {
		tzIdx := strings.IndexAny(upper[dot+1:], "Z+-")
		if tzIdx < 0 {
			return time.Time{}, "Capture time must use RFC 3339 with a timezone.", false
		}
		tzPos := dot + 1 + tzIdx
		frac := upper[dot+1 : tzPos]
		if len(frac) > 6 {
			upper = upper[:dot+1] + frac[:6] + upper[tzPos:]
		}
	}
	parsed, err := time.Parse(time.RFC3339Nano, upper)
	if err != nil {
		return time.Time{}, "Invalid capture time.", false
	}
	return store.NormalizeUTCMicro(parsed.UTC()), "", true
}
