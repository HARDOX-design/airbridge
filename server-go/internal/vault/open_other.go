//go:build !unix

package vault

import "os"

type plannedOpener struct{}

func initPlannedOpener(string) (plannedOpener, error) {
	return plannedOpener{}, nil
}

func (p *plannedOpener) closePlannedOpener() error {
	return nil
}

// openPlannedFile falls back to OpenFile on non-Unix platforms.
func (s *Store) openPlannedFile(rawRel string) (*os.File, error) {
	f, _, _, err := s.OpenFile(rawRel)
	return f, err
}
