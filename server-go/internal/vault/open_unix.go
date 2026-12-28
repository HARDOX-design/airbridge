//go:build unix && !linux

package vault

import (
	"errors"
	"os"
	"syscall"
)

type plannedOpener struct{}

func initPlannedOpener(string) (plannedOpener, error) {
	return plannedOpener{}, nil
}

func (p *plannedOpener) closePlannedOpener() error {
	return nil
}

// openPlannedFile opens a previously planned regular file inside the vault
// without running Lstat, using O_NOFOLLOW and verifying the opened descriptor
// is a regular file.
func (s *Store) openPlannedFile(rawRel string) (*os.File, error) {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return nil, err
	}
	f, err := s.root.OpenFile(clean, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrNotFound
		}
		return nil, ErrForbidden
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, ErrForbidden
	}
	return f, nil
}
