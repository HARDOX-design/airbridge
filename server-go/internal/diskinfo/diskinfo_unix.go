//go:build !windows

package diskinfo

import "syscall"

type Space struct {
	FreeBytes      uint64
	AvailableBytes uint64
}

func Stat(dir string) (Space, bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return Space{}, false
	}
	free := st.Bavail * uint64(st.Bsize)
	// Reserve 64 MiB headroom to match Node upload preflight safety margin.
	const reserve = 64 * 1024 * 1024
	avail := free
	if avail > reserve {
		avail -= reserve
	} else {
		avail = 0
	}
	return Space{
		FreeBytes:      free,
		AvailableBytes: avail,
	}, true
}
