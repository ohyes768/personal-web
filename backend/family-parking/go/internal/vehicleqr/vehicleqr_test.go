package vehicleqr

import (
	"bytes"
	"image/png"
	"os"
	"path/filepath"
	"testing"

	"github.com/google/uuid"
	"github.com/makiuchi-d/gozxing"
	"github.com/makiuchi-d/gozxing/qrcode"
)

func decodeQRFile(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read qr png %s: %v", path, err)
	}
	if !bytes.HasPrefix(raw, []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		t.Fatalf("file %s does not start with PNG signature", path)
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("decode png %s: %v", path, err)
	}
	bmp, err := gozxing.NewBinaryBitmapFromImage(img)
	if err != nil {
		t.Fatalf("build binary bitmap: %v", err)
	}
	result, err := qrcode.NewQRCodeReader().Decode(bmp, nil)
	if err != nil {
		t.Fatalf("decode qr code from %s: %v", path, err)
	}
	return result.GetText()
}

func TestSavePNGDecodesAndReprintsDeterministically(t *testing.T) {
	dir := t.TempDir()
	id := uuid.MustParse("12345678-1234-4234-8234-123456789abc")
	first := filepath.Join(dir, "car.png")
	second := filepath.Join(dir, "reprint.png")

	if err := CheckOutputPath(first); err != nil {
		t.Fatalf("CheckOutputPath valid: %v", err)
	}
	if err := SavePNG(id, first); err != nil {
		t.Fatalf("SavePNG first: %v", err)
	}
	if err := SavePNG(id, second); err != nil {
		t.Fatalf("SavePNG second: %v", err)
	}

	want := "family-parking:v1:12345678-1234-4234-8234-123456789abc"
	if got := decodeQRFile(t, first); got != want {
		t.Fatalf("decoded QR mismatch: got %q want %q", got, want)
	}
	if got := decodeQRFile(t, second); got != want {
		t.Fatalf("decoded reprint QR mismatch: got %q want %q", got, want)
	}

	b1, err := os.ReadFile(first)
	if err != nil {
		t.Fatalf("read first: %v", err)
	}
	b2, err := os.ReadFile(second)
	if err != nil {
		t.Fatalf("read second: %v", err)
	}
	if !bytes.Equal(b1, b2) {
		t.Fatal("reprinted QR bytes differ from initial QR")
	}

	// Overwriting an existing file atomically succeeds without leaving temp files.
	if err := SavePNG(id, first); err != nil {
		t.Fatalf("SavePNG overwrite: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected only 2 PNG files (no leftover temp files), got %d", len(entries))
	}
}

func TestOutputPathValidationErrors(t *testing.T) {
	dir := t.TempDir()
	if err := CheckOutputPath(dir); err == nil {
		t.Fatal("expected error when output path is a directory")
	}
	if err := SavePNG(uuid.New(), dir); err == nil {
		t.Fatal("expected SavePNG error when output path is a directory")
	}
	missingParent := filepath.Join(dir, "nonexistent", "car.png")
	if err := CheckOutputPath(missingParent); err == nil {
		t.Fatal("expected error when parent directory does not exist")
	}
	if err := SavePNG(uuid.New(), missingParent); err == nil {
		t.Fatal("expected SavePNG error when parent directory does not exist")
	}
}
