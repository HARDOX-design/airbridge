//go:build !windows

package osmedia

import "os/exec"

func configureHiddenProcess(_ *exec.Cmd) {}
