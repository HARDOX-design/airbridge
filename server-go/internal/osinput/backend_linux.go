//go:build linux

package osinput

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
)

var xdotoolKeyMap = map[string]string{
	"enter":     "Return",
	"backspace": "BackSpace",
	"tab":       "Tab",
	"escape":    "Escape",
	"space":     "space",
	"delete":    "Delete",
	"up":        "Up",
	"down":      "Down",
	"left":      "Left",
	"right":     "Right",
	"home":      "Home",
	"end":       "End",
	"pageup":    "Prior",
	"pagedown":  "Next",
	"f5":        "F5",
	"0":         "0",
	"1":         "1",
	"2":         "2",
	"3":         "3",
	"4":         "4",
	"5":         "5",
	"6":         "6",
	"7":         "7",
	"8":         "8",
	"9":         "9",
	"a":         "a",
	"b":         "b",
	"c":         "c",
	"d":         "d",
	"e":         "e",
	"f":         "f",
	"g":         "g",
	"h":         "h",
	"i":         "i",
	"j":         "j",
	"k":         "k",
	"l":         "l",
	"m":         "m",
	"n":         "n",
	"o":         "o",
	"p":         "p",
	"q":         "q",
	"r":         "r",
	"s":         "s",
	"t":         "t",
	"u":         "u",
	"v":         "v",
	"w":         "w",
	"x":         "x",
	"y":         "y",
	"z":         "z",
	"-":         "minus",
	"=":         "equal",
	"[":         "bracketleft",
	"]":         "bracketright",
	"\\":        "backslash",
	";":         "semicolon",
	"'":         "apostrophe",
	"`":         "grave",
	",":         "comma",
	".":         "period",
	"/":         "slash",
}

var xdotoolModMap = map[string]string{
	"ctrl":  "ctrl",
	"alt":   "alt",
	"shift": "shift",
	"meta":  "super",
}

type xdotoolBackend struct {
	mu    sync.Mutex
	cmd   *exec.Cmd
	stdin io.WriteCloser
}

func (b *xdotoolBackend) ensureStartedLocked() error {
	if b.cmd != nil && b.stdin != nil && b.cmd.ProcessState == nil {
		return nil
	}
	cmd := exec.Command("xdotool", "-")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return err
	}
	b.cmd = cmd
	b.stdin = stdin
	go func(c *exec.Cmd) {
		_ = c.Wait()
	}(cmd)
	return nil
}

func (b *xdotoolBackend) writeLines(lines []string) error {
	if len(lines) == 0 {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.ensureStartedLocked(); err != nil {
		return err
	}
	payload := strings.Join(lines, "\n") + "\n"
	if _, err := io.WriteString(b.stdin, payload); err != nil {
		b.closeLocked()
		return err
	}
	return nil
}

func (b *xdotoolBackend) closeLocked() {
	if b.stdin != nil {
		_ = b.stdin.Close()
		b.stdin = nil
	}
	if b.cmd != nil && b.cmd.Process != nil {
		_ = b.cmd.Process.Kill()
	}
	b.cmd = nil
}

func (b *xdotoolBackend) SendDelta(ev DeltaEvent) error {
	var lines []string
	if ev.DX != 0 || ev.DY != 0 {
		lines = append(lines, fmt.Sprintf("mousemove_relative -- %d %d", ev.DX, ev.DY))
	}
	if ev.ScrollY != 0 {
		btn := "4"
		steps := -ev.ScrollY
		if ev.ScrollY > 0 {
			btn = "5"
			steps = ev.ScrollY
		}
		lines = append(lines, fmt.Sprintf("click --repeat %d --delay 1 %s", steps, btn))
	}
	if ev.ScrollX != 0 {
		btn := "6"
		steps := -ev.ScrollX
		if ev.ScrollX > 0 {
			btn = "7"
			steps = ev.ScrollX
		}
		lines = append(lines, fmt.Sprintf("click --repeat %d --delay 1 %s", steps, btn))
	}
	return b.writeLines(lines)
}

func (b *xdotoolBackend) SendMouse(ev MouseEvent) error {
	if ev.Action == "scroll" {
		return b.SendDelta(DeltaEvent{ScrollX: ev.ScrollX, ScrollY: ev.ScrollY})
	}
	btn := "1"
	switch ev.Button {
	case "middle":
		btn = "2"
	case "right":
		btn = "3"
	}
	var lines []string
	switch ev.Action {
	case "down":
		lines = append(lines, "mousedown "+btn)
	case "up":
		lines = append(lines, "mouseup "+btn)
	case "double_click":
		lines = append(lines, "click --repeat 2 --delay 40 "+btn)
	default:
		lines = append(lines, "click "+btn)
	}
	return b.writeLines(lines)
}

func formatXdotoolTextLines(text string) []string {
	normalized := strings.ReplaceAll(text, "\r", " ")
	normalized = strings.ReplaceAll(normalized, "\n", " ")
	segments := strings.Split(normalized, "'")
	lines := make([]string, 0, len(segments)*2-1)
	for i, seg := range segments {
		if seg != "" {
			lines = append(lines, fmt.Sprintf("type --delay 1 -- '%s'", seg))
		}
		if i < len(segments)-1 {
			lines = append(lines, `type --delay 1 -- "'"`)
		}
	}
	return lines
}

func formatXdotoolKeyLines(ev KeyEvent) ([]string, error) {
	if ev.Key == "" && ev.Text != "" && len(ev.Modifiers) > 0 {
		chordKey, chordMods, isChord, cmdErr := ResolveModifiedTextChord(ev.Text, ev.Modifiers)
		if cmdErr != nil {
			return nil, cmdErr
		}
		if isChord {
			ev.Key = chordKey
			ev.Modifiers = chordMods
			ev.Text = ""
		}
	}
	var lines []string
	if ev.Key != "" {
		if xk, ok := xdotoolKeyMap[ev.Key]; ok {
			parts := make([]string, 0, len(ev.Modifiers)+1)
			for _, m := range ev.Modifiers {
				if xm, exists := xdotoolModMap[m]; exists {
					parts = append(parts, xm)
				}
			}
			parts = append(parts, xk)
			lines = append(lines, "key --clearmodifiers "+strings.Join(parts, "+"))
		}
	} else if ev.Text != "" {
		lines = append(lines, formatXdotoolTextLines(ev.Text)...)
	}
	return lines, nil
}

func (b *xdotoolBackend) SendKey(ev KeyEvent) error {
	lines, err := formatXdotoolKeyLines(ev)
	if err != nil {
		return err
	}
	return b.writeLines(lines)
}

func (b *xdotoolBackend) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closeLocked()
	return nil
}

func checkUinputPermission() (writable bool, permDenied bool) {
	f, err := os.OpenFile("/dev/uinput", os.O_WRONLY, 0)
	if err == nil {
		_ = f.Close()
		return true, false
	}
	if errors.Is(err, os.ErrPermission) {
		return false, true
	}
	return false, false
}

func probeAndCreateNativeBackend() (Capabilities, Backend) {
	hasDisplay := strings.TrimSpace(os.Getenv("DISPLAY")) != ""
	_, xdoErr := exec.LookPath("xdotool")
	hasXdotool := xdoErr == nil

	if hasDisplay && hasXdotool {
		return Capabilities{
			Pointer:   true,
			Keyboard:  true,
			Presenter: true,
			Platform:  "linux",
			Backend:   "xdotool",
		}, &xdotoolBackend{}
	}

	_, permDenied := checkUinputPermission()
	if permDenied {
		return Capabilities{
			PermissionRequired: true,
			Platform:           "linux",
			Backend:            "uinput",
		}, nil
	}

	return Capabilities{
		Platform: "linux",
		Backend:  "none",
	}, nil
}
