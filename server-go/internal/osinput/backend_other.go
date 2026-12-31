//go:build !linux && !windows && !darwin

package osinput

import "runtime"

func probeAndCreateNativeBackend() (Capabilities, Backend) {
	return Capabilities{
		Platform: NodePlatformName(runtime.GOOS),
		Backend:  "none",
	}, nil
}
