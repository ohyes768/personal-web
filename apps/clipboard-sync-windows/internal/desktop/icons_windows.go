//go:build windows

package desktop

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

// TrayIconState selects the rendered tray icon appearance.
type TrayIconState int

const (
	IconNormal TrayIconState = iota
	IconPaused
	IconPending
	IconError
)

type iconSet struct {
	normal  windows.Handle
	paused  windows.Handle
	pending windows.Handle
	errIcon windows.Handle
}

func createIconSet() iconSet {
	return iconSet{
		normal:  buildClipboardIcon([4]byte{0xD6, 0x7A, 0x0F, 0xFF}, [4]byte{0xF8, 0xFA, 0xFC, 0xFF}, false, [4]byte{}), // Deep blue-teal
		paused:  buildClipboardIcon([4]byte{0x78, 0x71, 0x6C, 0xFF}, [4]byte{0xE7, 0xE5, 0xE4, 0xFF}, false, [4]byte{}), // Neutral slate gray
		pending: buildClipboardIcon([4]byte{0xD6, 0x7A, 0x0F, 0xFF}, [4]byte{0xF8, 0xFA, 0xFC, 0xFF}, true, [4]byte{0x0B, 0x9E, 0xF5, 0xFF}), // Amber dot
		errIcon: buildClipboardIcon([4]byte{0x3C, 0x3C, 0xDC, 0xFF}, [4]byte{0xFE, 0xF2, 0xF2, 0xFF}, true, [4]byte{0x26, 0x26, 0xEF, 0xFF}), // Crimson badge
	}
}

func (s iconSet) get(state TrayIconState) windows.Handle {
	switch state {
	case IconPaused:
		return s.paused
	case IconPending:
		return s.pending
	case IconError:
		return s.errIcon
	default:
		return s.normal
	}
}

func (s *iconSet) destroy() {
	for _, h := range []windows.Handle{s.normal, s.paused, s.pending, s.errIcon} {
		if h != 0 {
			_, _, _ = procDestroyIcon.Call(uintptr(h))
		}
	}
	*s = iconSet{}
}

// buildClipboardIcon renders a clean 32x32 BGRA clipboard tray icon in memory.
// bgBGRA and fgBGRA use Windows BGRA byte order.
func buildClipboardIcon(bgBGRA, fgBGRA [4]byte, withBadge bool, badgeBGRA [4]byte) windows.Handle {
	const size = 32
	bmi := bitmapInfoHeader{
		BiSize:        uint32(unsafe.Sizeof(bitmapInfoHeader{})),
		BiWidth:       size,
		BiHeight:      -size, // top-down DIB
		BiPlanes:      1,
		BiBitCount:    32,
		BiCompression: 0, // BI_RGB
	}

	var bitsPtr uintptr
	hColor, _, _ := procCreateDIBSection.Call(
		0,
		uintptr(unsafe.Pointer(&bmi)),
		0, // DIB_RGB_COLORS
		uintptr(unsafe.Pointer(&bitsPtr)),
		0,
		0,
	)
	if hColor == 0 || bitsPtr == 0 {
		return 0
	}
	defer procDeleteObject.Call(hColor)

	pixels := make([]byte, size*size*4)
	setPx := func(x, y int, c [4]byte) {
		if x < 0 || x >= size || y < 0 || y >= size {
			return
		}
		off := (y*size + x) * 4
		pixels[off+0] = c[0]
		pixels[off+1] = c[1]
		pixels[off+2] = c[2]
		pixels[off+3] = c[3]
	}

	// Rounded clipboard board body: x in [5..26], y in [6..29]
	for y := 6; y <= 29; y++ {
		for x := 5; x <= 26; x++ {
			corner := (x == 5 || x == 26) && (y == 6 || y == 29)
			if corner {
				continue
			}
			setPx(x, y, bgBGRA)
		}
	}
	// Top metal clip: x in [10..21], y in [2..8]
	for y := 2; y <= 8; y++ {
		for x := 10; x <= 21; x++ {
			if (x == 10 || x == 21) && y == 2 {
				continue
			}
			setPx(x, y, fgBGRA)
		}
	}
	// Inner clip cutout
	for y := 4; y <= 6; y++ {
		for x := 13; x <= 18; x++ {
			setPx(x, y, bgBGRA)
		}
	}
	// Three crisp text lines inside clipboard
	for _, ly := range []int{13, 18, 23} {
		endX := 22
		if ly == 23 {
			endX = 18
		}
		for y := ly; y <= ly+1; y++ {
			for x := 9; x <= endX; x++ {
				setPx(x, y, fgBGRA)
			}
		}
	}

	// Optional status indicator dot in top-right corner
	if withBadge {
		cx, cy, r := 25, 7, 5
		for y := cy - r; y <= cy+r; y++ {
			for x := cx - r; x <= cx+r; x++ {
				dx, dy := x-cx, y-cy
				if dx*dx+dy*dy <= r*r {
					setPx(x, y, badgeBGRA)
				}
			}
		}
	}

	// Copy pixel buffer into DIB section via RtlMoveMemory (avoids unsafe.Pointer(uintptr) vet warning).
	procRtlMoveMemory := modKernel32.NewProc("RtlMoveMemory")
	_, _, _ = procRtlMoveMemory.Call(bitsPtr, uintptr(unsafe.Pointer(&pixels[0])), uintptr(len(pixels)))

	// Empty monochrome AND mask (alpha channel controls transparency).
	maskBits := make([]byte, (size/8)*size)
	hMask, _, _ := procCreateBitmap.Call(size, size, 1, 1, uintptr(unsafe.Pointer(&maskBits[0])))
	if hMask == 0 {
		return 0
	}
	defer procDeleteObject.Call(hMask)

	ii := iconInfo{
		FIcon:    1,
		HbmMask:  windows.Handle(hMask),
		HbmColor: windows.Handle(hColor),
	}
	hIcon, _, _ := procCreateIconIndirect.Call(uintptr(unsafe.Pointer(&ii)))
	return windows.Handle(hIcon)
}
