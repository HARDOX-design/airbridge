//go:build linux

package vault

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

type plannedOpener struct {
	dirFD int
}

func initPlannedOpener(abs string) (plannedOpener, error) {
	for {
		fd, err := syscall.Open(abs, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		if err != nil {
			return plannedOpener{dirFD: -1}, err
		}
		return plannedOpener{dirFD: fd}, nil
	}
}

func (p *plannedOpener) closePlannedOpener() error {
	if p.dirFD < 0 {
		return nil
	}
	fd := p.dirFD
	p.dirFD = -1
	return syscall.Close(fd)
}

func openatNoFollow(dirfd int, name string, flags int) (int, error) {
	for {
		fd, err := syscall.Openat(dirfd, name, flags, 0)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		return fd, err
	}
}

func fstatRetry(fd int, st *syscall.Stat_t) error {
	for {
		err := syscall.Fstat(fd, st)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		return err
	}
}

func mapPlannedOpenErr(err error) error {
	if errors.Is(err, syscall.ENOENT) {
		return ErrNotFound
	}
	return ErrForbidden
}

// openPlannedFile opens a previously planned regular file inside the vault
// without running Lstat/newfstatat, rejecting symlinks (both intra-vault and
// escaping) via O_NOFOLLOW and rejecting non-regular files via fstat.
func (s *Store) openPlannedFile(rawRel string) (*os.File, error) {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return nil, err
	}
	if s.dirFD < 0 {
		return nil, ErrForbidden
	}

	parts := strings.Split(filepath.ToSlash(clean), "/")
	dirfd := s.dirFD
	for i := 0; i < len(parts)-1; i++ {
		nextFD, err := openatNoFollow(dirfd, parts[i], syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC)
		if dirfd != s.dirFD {
			_ = syscall.Close(dirfd)
		}
		if err != nil {
			return nil, mapPlannedOpenErr(err)
		}
		dirfd = nextFD
	}

	leafFD, err := openatNoFollow(dirfd, parts[len(parts)-1], syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC)
	if dirfd != s.dirFD {
		_ = syscall.Close(dirfd)
	}
	if err != nil {
		return nil, mapPlannedOpenErr(err)
	}

	var st syscall.Stat_t
	if err := fstatRetry(leafFD, &st); err != nil || st.Mode&syscall.S_IFMT != syscall.S_IFREG {
		_ = syscall.Close(leafFD)
		return nil, ErrForbidden
	}
	return os.NewFile(uintptr(leafFD), filepath.Join(s.dir, clean)), nil
}
