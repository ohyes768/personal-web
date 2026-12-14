//go:build windows

package desktop

import (
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// NetworkWatcher listens to Windows IP address table change notifications via NotifyAddrChange
// and invokes a debounced callback when interfaces change (e.g. Wi-Fi reconnect / wake).
type NetworkWatcher struct {
	onChange func()
	stopEv   windows.Handle
	done     chan struct{}
	once     sync.Once
}

// StartNetworkWatcher starts monitoring Windows IP address changes in a background goroutine.
func StartNetworkWatcher(onChange func()) (*NetworkWatcher, error) {
	stopEv, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return nil, err
	}
	w := &NetworkWatcher{
		onChange: onChange,
		stopEv:   stopEv,
		done:     make(chan struct{}),
	}
	go w.loop()
	return w, nil
}

// Stop stops the network watcher and waits for its goroutine to exit cleanly.
func (w *NetworkWatcher) Stop() {
	if w == nil {
		return
	}
	w.once.Do(func() {
		_ = windows.SetEvent(w.stopEv)
		<-w.done
		_ = windows.CloseHandle(w.stopEv)
	})
}

func (w *NetworkWatcher) loop() {
	defer close(w.done)

	addrEv, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return
	}
	defer windows.CloseHandle(addrEv)

	var lastNotify time.Time
	const debounce = 600 * time.Millisecond

	for {
		_ = windows.ResetEvent(addrEv)
		var ov windows.Overlapped
		ov.HEvent = addrEv
		var handle windows.Handle

		r1, _, _ := procNotifyAddrChange.Call(
			uintptr(unsafe.Pointer(&handle)),
			uintptr(unsafe.Pointer(&ov)),
		)
		if r1 != uintptr(windows.ERROR_IO_PENDING) && r1 != 0 {
			// Fallback short wait before retrying registration so we never spin.
			evt, _ := windows.WaitForSingleObject(w.stopEv, 5000)
			if evt == windows.WAIT_OBJECT_0 {
				return
			}
			continue
		}

		handles := []windows.Handle{w.stopEv, addrEv}
		evt, err := windows.WaitForMultipleObjects(handles, false, windows.INFINITE)
		if err != nil || evt == windows.WAIT_OBJECT_0 {
			if handle != 0 {
				_ = windows.CancelIoEx(handle, &ov)
			}
			return
		}
		if evt == windows.WAIT_OBJECT_0+1 {
			now := time.Now()
			if now.Sub(lastNotify) >= debounce {
				lastNotify = now
				if w.onChange != nil {
					w.onChange()
				}
			}
		}
	}
}
