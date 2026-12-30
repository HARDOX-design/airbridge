package main

import (
	"log"
	"os/exec"
	"runtime"

	"github.com/ursishant/airbridge/server-go/internal/installer"
)

func browserCommand(goos, rawURL string) (string, []string) {
	switch goos {
	case "darwin":
		return "bash", []string{"-c", installer.MacFocusOrOpenScript(), "airbridge-open", rawURL}
	case "windows":
		return "rundll32", []string{"url.dll,FileProtocolHandler", rawURL}
	default:
		return "xdg-open", []string{rawURL}
	}
}

func openBrowser(rawURL string) error {
	return openBrowserForOS(runtime.GOOS, rawURL)
}

func openBrowserForOS(goos, rawURL string) error {
	name, args := browserCommand(goos, rawURL)
	cmd := exec.Command(name, args...)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() {
		if err := cmd.Wait(); err != nil {
			log.Printf("warning: browser opener %q exited with error: %v", name, err)
		}
	}()
	return nil
}
