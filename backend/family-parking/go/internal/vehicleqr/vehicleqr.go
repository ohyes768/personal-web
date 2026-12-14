package vehicleqr

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	qrcode "github.com/skip2/go-qrcode"
)

const (
	payloadPrefix = "family-parking:v1:"
	pngSizePixels = 512
)

// Payload returns the canonical QR text scanned by the Android app.
func Payload(vehicleID uuid.UUID) string {
	return payloadPrefix + vehicleID.String()
}

// CheckOutputPath verifies that outPath is not a directory and that its parent
// directory exists and accepts temporary files before registering a vehicle.
func CheckOutputPath(outPath string) error {
	if strings.TrimSpace(outPath) == "" {
		return errors.New("QR output path must not be empty")
	}
	if info, err := os.Stat(outPath); err == nil && info.IsDir() {
		return fmt.Errorf("QR output path %q is a directory", outPath)
	}
	parent := filepath.Dir(outPath)
	tmp, err := os.CreateTemp(parent, ".qr-check-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	_ = tmp.Close()
	_ = os.Remove(tmpName)
	return nil
}

// SavePNG renders the vehicle QR code as PNG to a temporary file in outPath's
// directory and atomically replaces outPath.
func SavePNG(vehicleID uuid.UUID, outPath string) error {
	if strings.TrimSpace(outPath) == "" {
		return errors.New("QR output path must not be empty")
	}
	if info, err := os.Stat(outPath); err == nil && info.IsDir() {
		return fmt.Errorf("QR output path %q is a directory", outPath)
	}

	pngBytes, err := qrcode.Encode(Payload(vehicleID), qrcode.Medium, pngSizePixels)
	if err != nil {
		return fmt.Errorf("encode qr png: %w", err)
	}

	parent := filepath.Dir(outPath)
	tmp, err := os.CreateTemp(parent, ".qr-*.png")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	if _, err := tmp.Write(pngBytes); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, outPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}
