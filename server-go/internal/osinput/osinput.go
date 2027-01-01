package osinput

import (
	"math"
	"runtime"
	"strings"
	"sync"
	"unicode/utf8"
)

const (
	MaxPointerDelta      = 120
	MaxScrollDelta       = 40
	MaxKeyboardTextBytes = 256
)

// Capabilities describes available host remote-input controls and permission status.
type Capabilities struct {
	Pointer            bool   `json:"pointer"`
	Keyboard           bool   `json:"keyboard"`
	Presenter          bool   `json:"presenter"`
	PermissionRequired bool   `json:"permissionRequired"`
	Platform           string `json:"platform"`
	Backend            string `json:"backend"`
}

// CommandError describes a structured input_error response matching Node's wire format.
type CommandError struct {
	Code    string
	Reason  string
	Message string
}

func (e *CommandError) Error() string {
	return e.Message
}

// DeltaEvent is a clamped relative pointer + scroll event.
type DeltaEvent struct {
	DX      int
	DY      int
	ScrollX int
	ScrollY int
}

// MouseEvent is a validated mouse button or scroll event.
type MouseEvent struct {
	Action  string
	Button  string
	ScrollX int
	ScrollY int
}

// KeyEvent is a validated keyboard text or special-key event.
type KeyEvent struct {
	Text      string
	Key       string
	Modifiers []string
}

// Backend dispatches normalized input events through a persistent OS-native driver.
type Backend interface {
	SendDelta(ev DeltaEvent) error
	SendMouse(ev MouseEvent) error
	SendKey(ev KeyEvent) error
	Close() error
}

var validMouseActions = map[string]bool{
	"click":        true,
	"double_click": true,
	"right_click":  true,
	"middle_click": true,
	"down":         true,
	"up":           true,
	"scroll":       true,
}

var validMouseButtons = map[string]bool{
	"left":   true,
	"right":  true,
	"middle": true,
}

var validSpecialKeys = map[string]bool{
	"enter":     true,
	"backspace": true,
	"tab":       true,
	"escape":    true,
	"space":     true,
	"delete":    true,
	"up":        true,
	"down":      true,
	"left":      true,
	"right":     true,
	"home":      true,
	"end":       true,
	"pageup":    true,
	"pagedown":  true,
	"f5":        true,
	"b":         true,
}

var validModifiers = map[string]bool{
	"ctrl":  true,
	"alt":   true,
	"shift": true,
	"meta":  true,
}

var presenterKeyMap = map[string]string{
	"next":     "right",
	"previous": "left",
	"start":    "f5",
	"stop":     "escape",
	"blank":    "b",
}

// NodePlatformName maps Go's runtime.GOOS to the shared Node/Go platform name.
func NodePlatformName(goos string) string {
	if goos == "windows" {
		return "win32"
	}
	return goos
}

func clampFiniteInt(v float64, maxAbs int) (int, bool) {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, false
	}
	rounded := int(math.Round(v))
	if rounded > maxAbs {
		return maxAbs, true
	}
	if rounded < -maxAbs {
		return -maxAbs, true
	}
	return rounded, true
}

// ClampPointerDelta clamps finite dx and dy to [-MaxPointerDelta, MaxPointerDelta].
func ClampPointerDelta(dx, dy float64) (int, int, bool) {
	cx, okX := clampFiniteInt(dx, MaxPointerDelta)
	cy, okY := clampFiniteInt(dy, MaxPointerDelta)
	if !okX || !okY {
		return 0, 0, false
	}
	return cx, cy, true
}

// ClampScrollDelta clamps finite scrollX and scrollY to [-MaxScrollDelta, MaxScrollDelta].
func ClampScrollDelta(scrollX, scrollY float64) (int, int, bool) {
	cx, okX := clampFiniteInt(scrollX, MaxScrollDelta)
	cy, okY := clampFiniteInt(scrollY, MaxScrollDelta)
	if !okX || !okY {
		return 0, 0, false
	}
	return cx, cy, true
}

// NormalizeMouseAction validates action and resolves the effective button.
func NormalizeMouseAction(rawAction, rawButton string) (string, string, bool) {
	action := strings.ToLower(strings.TrimSpace(rawAction))
	if !validMouseActions[action] {
		return "", "", false
	}
	button := "left"
	switch action {
	case "right_click":
		button = "right"
	case "middle_click":
		button = "middle"
	default:
		if cleaned := strings.ToLower(strings.TrimSpace(rawButton)); cleaned != "" {
			if !validMouseButtons[cleaned] {
				return "", "", false
			}
			button = cleaned
		}
	}
	return action, button, true
}

// NormalizeSpecialKey validates allowlisted special key names.
func NormalizeSpecialKey(raw string) (string, bool) {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	if !validSpecialKeys[cleaned] {
		return "", false
	}
	return cleaned, true
}

// NormalizeModifiers validates and deduplicates modifier names.
func NormalizeModifiers(raw []string) ([]string, bool) {
	if len(raw) == 0 {
		return nil, true
	}
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, m := range raw {
		cleaned := strings.ToLower(strings.TrimSpace(m))
		if !validModifiers[cleaned] {
			return nil, false
		}
		if !seen[cleaned] {
			seen[cleaned] = true
			out = append(out, cleaned)
		}
	}
	return out, true
}

// SanitizeKeyboardText strips disallowed control chars and caps UTF-8 length to MaxKeyboardTextBytes.
func SanitizeKeyboardText(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if r == 0 {
			continue
		}
		if r < 0x20 && r != '\t' && r != '\n' && r != '\r' {
			continue
		}
		rl := utf8.RuneLen(r)
		if rl < 0 {
			continue
		}
		if b.Len()+rl > MaxKeyboardTextBytes {
			break
		}
		b.WriteRune(r)
	}
	return b.String()
}

var shiftedShortcutBaseKeys = map[byte]string{
	'!': "1",
	'@': "2",
	'#': "3",
	'$': "4",
	'%': "5",
	'^': "6",
	'&': "7",
	'*': "8",
	'(': "9",
	')': "0",
	'_': "-",
	'+': "=",
	'{': "[",
	'}': "]",
	'|': "\\",
	':': ";",
	'"': "'",
	'~': "`",
	'<': ",",
	'>': ".",
	'?': "/",
}

// HasShortcutModifier reports whether mods includes ctrl, alt, or meta.
func HasShortcutModifier(mods []string) bool {
	for _, m := range mods {
		if m == "ctrl" || m == "alt" || m == "meta" {
			return true
		}
	}
	return false
}

// ResolveShortcutTextKey maps a single printable ASCII character to its canonical
// OS key name and reports whether an implicit Shift modifier is required.
func ResolveShortcutTextKey(text string) (key string, impliedShift bool, ok bool) {
	if len(text) != 1 {
		return "", false, false
	}
	b := text[0]
	switch {
	case b == ' ':
		return "space", false, true
	case b >= 'a' && b <= 'z':
		return text, false, true
	case b >= 'A' && b <= 'Z':
		return string(b + ('a' - 'A')), false, true
	case b >= '0' && b <= '9':
		return text, false, true
	case b == '-' || b == '=' || b == '[' || b == ']' || b == '\\' ||
		b == ';' || b == '\'' || b == '`' || b == ',' || b == '.' || b == '/':
		return text, false, true
	default:
		if base, exists := shiftedShortcutBaseKeys[b]; exists {
			return base, true, true
		}
		return "", false, false
	}
}

func appendModifierIfMissing(mods []string, mod string) []string {
	for _, m := range mods {
		if m == mod {
			return mods
		}
	}
	out := make([]string, len(mods), len(mods)+1)
	copy(out, mods)
	return append(out, mod)
}

// ResolveModifiedTextChord resolves single-character printable ASCII text paired with
// modifiers into a native key chord. Multi-character or non-ASCII text paired with
// ctrl, alt, or meta returns an INVALID_ARGUMENT CommandError.
func ResolveModifiedTextChord(text string, mods []string) (key string, chordMods []string, isChord bool, cmdErr *CommandError) {
	if len(mods) == 0 {
		return "", nil, false, nil
	}
	if resolvedKey, impliedShift, ok := ResolveShortcutTextKey(text); ok {
		effectiveMods := mods
		if impliedShift {
			effectiveMods = appendModifierIfMissing(mods, "shift")
		}
		return resolvedKey, effectiveMods, true, nil
	}
	if HasShortcutModifier(mods) {
		return "", nil, false, &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_modified_text",
			Message: "Modifiers ctrl, alt, and meta require a single printable ASCII character or special key",
		}
	}
	return "", mods, false, nil
}

// NormalizePresenterAction validates allowlisted presenter commands and returns the mapped key.
func NormalizePresenterAction(raw string) (action string, key string, ok bool) {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	k, exists := presenterKeyMap[cleaned]
	if !exists {
		return "", "", false
	}
	return cleaned, k, true
}

// Config configures a Controller.
type Config struct {
	CapabilitiesOverride *Capabilities
	Backend              Backend
}

// Controller validates, clamps, and dispatches remote input events to a persistent Backend.
type Controller struct {
	mu      sync.Mutex
	caps    Capabilities
	backend Backend
}

// New creates a new OS input Controller using the native platform backend unless overridden.
func New(cfg Config) *Controller {
	if cfg.CapabilitiesOverride != nil {
		return &Controller{
			caps:    *cfg.CapabilitiesOverride,
			backend: cfg.Backend,
		}
	}
	caps, backend := probeAndCreateNativeBackend()
	if cfg.Backend != nil {
		if backend != nil {
			_ = backend.Close()
		}
		backend = cfg.Backend
	}
	return &Controller{
		caps:    caps,
		backend: backend,
	}
}

// Capabilities returns the host remote-input capability snapshot.
func (c *Controller) Capabilities() Capabilities {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.caps
}

func (c *Controller) checkReadyLocked(feature string) *CommandError {
	if c.caps.PermissionRequired {
		msg := "Host input device permission is required for remote input"
		if c.caps.Platform == "darwin" || runtime.GOOS == "darwin" {
			msg = "macOS Accessibility permission is required for remote input"
		}
		return &CommandError{
			Code:    "PERMISSION_REQUIRED",
			Reason:  "permission_required",
			Message: msg,
		}
	}
	supported := false
	switch feature {
	case "pointer":
		supported = c.caps.Pointer
	case "keyboard":
		supported = c.caps.Keyboard
	case "presenter":
		supported = c.caps.Presenter
	}
	if !supported || c.backend == nil {
		return &CommandError{
			Code:    "CAPABILITY_UNAVAILABLE",
			Reason:  "capability_unavailable",
			Message: "Remote input is unavailable on this host",
		}
	}
	return nil
}

// MovePointerDelta clamps and dispatches a relative pointer/scroll delta.
func (c *Controller) MovePointerDelta(dx, dy, scrollX, scrollY float64) *CommandError {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkReadyLocked("pointer"); err != nil {
		return err
	}
	cdx, cdy, ok := ClampPointerDelta(dx, dy)
	if !ok {
		return &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_delta",
			Message: "Pointer deltas dx and dy must be finite numbers",
		}
	}
	csx, csy, ok := ClampScrollDelta(scrollX, scrollY)
	if !ok {
		return &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_scroll",
			Message: "Scroll deltas must be finite numbers",
		}
	}
	if cdx == 0 && cdy == 0 && csx == 0 && csy == 0 {
		return nil
	}
	if err := c.backend.SendDelta(DeltaEvent{DX: cdx, DY: cdy, ScrollX: csx, ScrollY: csy}); err != nil {
		return &CommandError{
			Code:    "EXECUTION_FAILED",
			Reason:  "execution_failed",
			Message: "Failed to dispatch pointer movement on host",
		}
	}
	return nil
}

// MouseAction validates and dispatches a mouse click/press/release/scroll action.
func (c *Controller) MouseAction(rawAction, rawButton string, scrollX, scrollY float64) *CommandError {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkReadyLocked("pointer"); err != nil {
		return err
	}
	action, button, ok := NormalizeMouseAction(rawAction, rawButton)
	if !ok {
		return &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_mouse_action",
			Message: "Unsupported mouse action or button",
		}
	}
	var csx, csy int
	if action == "scroll" {
		var scrollOK bool
		csx, csy, scrollOK = ClampScrollDelta(scrollX, scrollY)
		if !scrollOK {
			return &CommandError{
				Code:    "INVALID_ARGUMENT",
				Reason:  "invalid_scroll",
				Message: "Scroll deltas must be finite numbers",
			}
		}
	}
	if err := c.backend.SendMouse(MouseEvent{Action: action, Button: button, ScrollX: csx, ScrollY: csy}); err != nil {
		return &CommandError{
			Code:    "EXECUTION_FAILED",
			Reason:  "execution_failed",
			Message: "Failed to dispatch mouse action on host",
		}
	}
	return nil
}

// KeyboardInput validates and dispatches UTF-8 text or special keys with modifiers.
func (c *Controller) KeyboardInput(text, rawKey string, rawModifiers []string) *CommandError {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkReadyLocked("keyboard"); err != nil {
		return err
	}
	mods, ok := NormalizeModifiers(rawModifiers)
	if !ok {
		return &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_modifiers",
			Message: "Unsupported keyboard modifiers",
		}
	}
	if strings.TrimSpace(rawKey) != "" {
		key, keyOK := NormalizeSpecialKey(rawKey)
		if !keyOK {
			return &CommandError{
				Code:    "INVALID_ARGUMENT",
				Reason:  "invalid_key",
				Message: "Unsupported special key",
			}
		}
		if err := c.backend.SendKey(KeyEvent{Key: key, Modifiers: mods}); err != nil {
			return &CommandError{
				Code:    "EXECUTION_FAILED",
				Reason:  "execution_failed",
				Message: "Failed to dispatch key press on host",
			}
		}
		return nil
	}
	safeText := SanitizeKeyboardText(text)
	if safeText == "" {
		return &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "empty_keyboard_input",
			Message: "Keyboard input requires non-empty text or a valid key",
		}
	}
	chordKey, chordMods, isChord, cmdErr := ResolveModifiedTextChord(safeText, mods)
	if cmdErr != nil {
		return cmdErr
	}
	if isChord {
		if err := c.backend.SendKey(KeyEvent{Key: chordKey, Modifiers: chordMods}); err != nil {
			return &CommandError{
				Code:    "EXECUTION_FAILED",
				Reason:  "execution_failed",
				Message: "Failed to dispatch key press on host",
			}
		}
		return nil
	}
	if err := c.backend.SendKey(KeyEvent{Text: safeText, Modifiers: mods}); err != nil {
		return &CommandError{
			Code:    "EXECUTION_FAILED",
			Reason:  "execution_failed",
			Message: "Failed to type text on host",
		}
	}
	return nil
}

// PresenterCommand maps a presenter command (next, previous, start, stop, blank) to its host key.
func (c *Controller) PresenterCommand(rawAction string) *CommandError {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkReadyLocked("presenter"); err != nil {
		return err
	}
	_, key, ok := NormalizePresenterAction(rawAction)
	if !ok {
		return &CommandError{
			Code:    "INVALID_ARGUMENT",
			Reason:  "invalid_presenter_action",
			Message: "Unsupported presenter command",
		}
	}
	if err := c.backend.SendKey(KeyEvent{Key: key}); err != nil {
		return &CommandError{
			Code:    "EXECUTION_FAILED",
			Reason:  "execution_failed",
			Message: "Failed to execute presenter command on host",
		}
	}
	return nil
}

// Shutdown closes any persistent OS input backend resources.
func (c *Controller) Shutdown() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.backend != nil {
		_ = c.backend.Close()
	}
}
