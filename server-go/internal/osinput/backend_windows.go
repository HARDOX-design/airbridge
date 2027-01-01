//go:build windows

package osinput

import (
	"syscall"
	"unicode/utf16"
	"unsafe"
)

const (
	winInputMouse    = 0
	winInputKeyboard = 1

	winMouseEventMove       = 0x0001
	winMouseEventLeftDown   = 0x0002
	winMouseEventLeftUp     = 0x0004
	winMouseEventRightDown  = 0x0008
	winMouseEventRightUp    = 0x0010
	winMouseEventMiddleDown = 0x0020
	winMouseEventMiddleUp   = 0x0040
	winMouseEventWheel      = 0x0800
	winMouseEventHWheel     = 0x01000

	winKeyEventKeyUp   = 0x0002
	winKeyEventUnicode = 0x0004
)

type winMouseInput struct {
	dx          int32
	dy          int32
	mouseData   uint32
	dwFlags     uint32
	time        uint32
	dwExtraInfo uintptr
}

type winKeybdInput struct {
	wVk         uint16
	wScan       uint16
	dwFlags     uint32
	time        uint32
	dwExtraInfo uintptr
}

type winInput struct {
	inputType uint32
	_         uint32
	mi        winMouseInput
}

type winKeyInput struct {
	inputType uint32
	_         uint32
	ki        winKeybdInput
	_         [8]byte // pad to match sizeof(winInput) on 64-bit Windows
}

var winVKMap = map[string]uint16{
	"enter":     0x0D,
	"backspace": 0x08,
	"tab":       0x09,
	"escape":    0x1B,
	"space":     0x20,
	"delete":    0x2E,
	"left":      0x25,
	"up":        0x26,
	"right":     0x27,
	"down":      0x28,
	"home":      0x24,
	"end":       0x23,
	"pageup":    0x21,
	"pagedown":  0x22,
	"f5":        0x74,
	"0":         0x30,
	"1":         0x31,
	"2":         0x32,
	"3":         0x33,
	"4":         0x34,
	"5":         0x35,
	"6":         0x36,
	"7":         0x37,
	"8":         0x38,
	"9":         0x39,
	"a":         0x41,
	"b":         0x42,
	"c":         0x43,
	"d":         0x44,
	"e":         0x45,
	"f":         0x46,
	"g":         0x47,
	"h":         0x48,
	"i":         0x49,
	"j":         0x4A,
	"k":         0x4B,
	"l":         0x4C,
	"m":         0x4D,
	"n":         0x4E,
	"o":         0x4F,
	"p":         0x50,
	"q":         0x51,
	"r":         0x52,
	"s":         0x53,
	"t":         0x54,
	"u":         0x55,
	"v":         0x56,
	"w":         0x57,
	"x":         0x58,
	"y":         0x59,
	"z":         0x5A,
	";":         0xBA,
	"=":         0xBB,
	",":         0xBC,
	"-":         0xBD,
	".":         0xBE,
	"/":         0xBF,
	"`":         0xC0,
	"[":         0xDB,
	"\\":        0xDC,
	"]":         0xDD,
	"'":         0xDE,
}

var winModMap = map[string]uint16{
	"ctrl":  0x11,
	"alt":   0x12,
	"shift": 0x10,
	"meta":  0x5B,
}

type windowsBackend struct {
	sendInput *syscall.LazyProc
}

func probeAndCreateNativeBackend() (Capabilities, Backend) {
	user32 := syscall.NewLazyDLL("user32.dll")
	proc := user32.NewProc("SendInput")
	if err := proc.Find(); err != nil {
		return Capabilities{
			Platform: "win32",
			Backend:  "none",
		}, nil
	}
	return Capabilities{
		Pointer:   true,
		Keyboard:  true,
		Presenter: true,
		Platform:  "win32",
		Backend:   "sendinput",
	}, &windowsBackend{sendInput: proc}
}

func (b *windowsBackend) sendMouse(dx, dy int32, data, flags uint32) error {
	inp := winInput{
		inputType: winInputMouse,
		mi: winMouseInput{
			dx:        dx,
			dy:        dy,
			mouseData: data,
			dwFlags:   flags,
		},
	}
	r, _, err := b.sendInput.Call(1, uintptr(unsafe.Pointer(&inp)), unsafe.Sizeof(inp))
	if r == 0 && err != nil {
		return err
	}
	return nil
}

func (b *windowsBackend) sendKeyRaw(vk, scan uint16, flags uint32) error {
	inp := winKeyInput{
		inputType: winInputKeyboard,
		ki: winKeybdInput{
			wVk:     vk,
			wScan:   scan,
			dwFlags: flags,
		},
	}
	r, _, err := b.sendInput.Call(1, uintptr(unsafe.Pointer(&inp)), unsafe.Sizeof(winInput{}))
	if r == 0 && err != nil {
		return err
	}
	return nil
}

func (b *windowsBackend) SendDelta(ev DeltaEvent) error {
	if ev.DX != 0 || ev.DY != 0 {
		if err := b.sendMouse(int32(ev.DX), int32(ev.DY), 0, winMouseEventMove); err != nil {
			return err
		}
	}
	if ev.ScrollY != 0 {
		if err := b.sendMouse(0, 0, uint32(-ev.ScrollY*120), winMouseEventWheel); err != nil {
			return err
		}
	}
	if ev.ScrollX != 0 {
		if err := b.sendMouse(0, 0, uint32(ev.ScrollX*120), winMouseEventHWheel); err != nil {
			return err
		}
	}
	return nil
}

func (b *windowsBackend) SendMouse(ev MouseEvent) error {
	if ev.Action == "scroll" {
		return b.SendDelta(DeltaEvent{ScrollX: ev.ScrollX, ScrollY: ev.ScrollY})
	}
	var downFlag, upFlag uint32
	switch ev.Button {
	case "right":
		downFlag, upFlag = winMouseEventRightDown, winMouseEventRightUp
	case "middle":
		downFlag, upFlag = winMouseEventMiddleDown, winMouseEventMiddleUp
	default:
		downFlag, upFlag = winMouseEventLeftDown, winMouseEventLeftUp
	}
	switch ev.Action {
	case "down":
		return b.sendMouse(0, 0, 0, downFlag)
	case "up":
		return b.sendMouse(0, 0, 0, upFlag)
	case "double_click":
		_ = b.sendMouse(0, 0, 0, downFlag)
		_ = b.sendMouse(0, 0, 0, upFlag)
		_ = b.sendMouse(0, 0, 0, downFlag)
		return b.sendMouse(0, 0, 0, upFlag)
	default:
		_ = b.sendMouse(0, 0, 0, downFlag)
		return b.sendMouse(0, 0, 0, upFlag)
	}
}

func (b *windowsBackend) sendVKChord(vk uint16, modifiers []string) error {
	var pressed []uint16
	defer func() {
		for i := len(pressed) - 1; i >= 0; i-- {
			_ = b.sendKeyRaw(pressed[i], 0, winKeyEventKeyUp)
		}
	}()
	for _, m := range modifiers {
		if mvk, exists := winModMap[m]; exists {
			if err := b.sendKeyRaw(mvk, 0, 0); err != nil {
				return err
			}
			pressed = append(pressed, mvk)
		}
	}
	downErr := b.sendKeyRaw(vk, 0, 0)
	upErr := b.sendKeyRaw(vk, 0, winKeyEventKeyUp)
	if downErr != nil {
		return downErr
	}
	return upErr
}

func (b *windowsBackend) SendKey(ev KeyEvent) error {
	if ev.Key == "" && ev.Text != "" && len(ev.Modifiers) > 0 {
		chordKey, chordMods, isChord, cmdErr := ResolveModifiedTextChord(ev.Text, ev.Modifiers)
		if cmdErr != nil {
			return cmdErr
		}
		if isChord {
			ev.Key = chordKey
			ev.Modifiers = chordMods
			ev.Text = ""
		}
	}
	if ev.Key != "" {
		vk, ok := winVKMap[ev.Key]
		if !ok {
			return nil
		}
		return b.sendVKChord(vk, ev.Modifiers)
	}
	if ev.Text != "" {
		units := utf16.Encode([]rune(ev.Text))
		for _, u := range units {
			if err := b.sendKeyRaw(0, u, winKeyEventUnicode); err != nil {
				return err
			}
			if err := b.sendKeyRaw(0, u, winKeyEventUnicode|winKeyEventKeyUp); err != nil {
				return err
			}
		}
	}
	return nil
}

func (b *windowsBackend) Close() error {
	return nil
}
