package main

import (
	"log"
	"os/exec"
	"runtime"

	"github.com/ursishant/airbridge/server-go/internal/maclaunch"
)

func browserCommand(goos, rawURL string, candidateOrigins ...string) (string, []string) {
	switch goos {
	case "darwin":
		args := make([]string, 0, 4+len(candidateOrigins))
		args = append(args, "-c", maclaunch.FocusOrOpenScript(), "airbridge-open", rawURL)
		for _, orig := range candidateOrigins {
			if orig != "" && orig != rawURL {
				args = append(args, orig)
			}
		}
		return "bash", args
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
	var origins []string
	if goos == "darwin" {
		origins = maclaunch.DiscoverCandidateOrigins(rawURL)
	}
	name, args := browserCommand(goos, rawURL, origins...)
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
