//go:build windows

package diskinfo

import (
	"syscall"
	"unsafe"
)

type Space struct {
	FreeBytes      uint64
	AvailableBytes uint64
}

var (
	kernel32              = syscall.NewLazyDLL("kernel32.dll")
	procGetDiskFreeSpaceW = kernel32.NewProc("GetDiskFreeSpaceExW")
)

func Stat(dir string) (Space, bool) {
	p, err := syscall.UTF16PtrFromString(dir)
	if err != nil {
		return Space{}, false
	}
	var freeBytesAvail, totalBytes, totalFreeBytes uint64
	r1, _, _ := procGetDiskFreeSpaceW.Call(
		uintptr(unsafe.Pointer(p)),
		uintptr(unsafe.Pointer(&freeBytesAvail)),
		uintptr(unsafe.Pointer(&totalBytes)),
		uintptr(unsafe.Pointer(&totalFreeBytes)),
	)
	if r1 == 0 {
		return Space{}, false
	}
	const reserve = 64 * 1024 * 1024
	avail := freeBytesAvail
	if avail > reserve {
		avail -= reserve
	} else {
		avail = 0
	}
	return Space{
		FreeBytes:      freeBytesAvail,
		AvailableBytes: avail,
	}, true
}
