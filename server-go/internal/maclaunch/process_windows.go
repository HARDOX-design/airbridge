//go:build windows

package maclaunch

import "os/exec"

func detachProcess(_ *exec.Cmd) {}
