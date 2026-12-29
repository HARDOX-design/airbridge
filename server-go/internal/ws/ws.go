package ws

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	wsGUID         = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	DefaultMaxSize = 512 * 1024
	opcodeCont     = 0x0
	opcodeText     = 0x1
	opcodeClose    = 0x8
	opcodePing     = 0x9
	opcodePong     = 0xA
)

var (
	ErrNotUpgrade    = errors.New("not a websocket upgrade request")
	ErrPayloadTooBig = errors.New("websocket message exceeds max payload")
	ErrProtocol      = errors.New("websocket protocol error")
	ErrInvalidUTF8   = errors.New("invalid utf-8 in text message")
	ErrClosed        = errors.New("websocket closed")
)

// IsUpgrade reports whether r requests a WebSocket upgrade.
func IsUpgrade(r *http.Request) bool {
	if r.Method != http.MethodGet {
		return false
	}
	if !strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") {
		return false
	}
	for _, token := range strings.Split(r.Header.Get("Connection"), ",") {
		if strings.EqualFold(strings.TrimSpace(token), "upgrade") {
			return true
		}
	}
	return false
}

// Conn is a minimal RFC 6455 server-side WebSocket connection using only stdlib.
type Conn struct {
	conn         net.Conn
	rw           *bufio.ReadWriter
	maxPayload   int
	wmu          sync.Mutex
	writeTimeout time.Duration
	pongMu       sync.RWMutex
	onPong       func([]byte)
	closedMu     sync.Mutex
	closed       bool
}

// Upgrade performs an RFC 6455 server handshake on w and r.
func Upgrade(w http.ResponseWriter, r *http.Request, maxPayload int) (*Conn, error) {
	if !IsUpgrade(r) {
		return nil, ErrNotUpgrade
	}
	if strings.TrimSpace(r.Header.Get("Sec-WebSocket-Version")) != "13" {
		http.Error(w, "Unsupported WebSocket version", http.StatusUpgradeRequired)
		return nil, ErrProtocol
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		http.Error(w, "Missing Sec-WebSocket-Key", http.StatusBadRequest)
		return nil, ErrProtocol
	}

	setCookies := append([]string(nil), w.Header().Values("Set-Cookie")...)

	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "WebSocket hijacking unsupported", http.StatusInternalServerError)
		return nil, ErrProtocol
	}

	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}

	h := sha1.New()
	_, _ = io.WriteString(h, key)
	_, _ = io.WriteString(h, wsGUID)
	accept := base64.StdEncoding.EncodeToString(h.Sum(nil))

	var sb strings.Builder
	sb.WriteString("HTTP/1.1 101 Switching Protocols\r\n")
	sb.WriteString("Upgrade: websocket\r\n")
	sb.WriteString("Connection: Upgrade\r\n")
	sb.WriteString("Sec-WebSocket-Accept: ")
	sb.WriteString(accept)
	sb.WriteString("\r\n")
	for _, c := range setCookies {
		sb.WriteString("Set-Cookie: ")
		sb.WriteString(c)
		sb.WriteString("\r\n")
	}
	sb.WriteString("\r\n")

	if _, err := rw.WriteString(sb.String()); err != nil {
		_ = conn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		_ = conn.Close()
		return nil, err
	}

	if maxPayload <= 0 {
		maxPayload = DefaultMaxSize
	}
	return &Conn{
		conn:       conn,
		rw:         rw,
		maxPayload: maxPayload,
	}, nil
}

// ReadText reads the next complete UTF-8 text message, answering pings automatically.
func (c *Conn) ReadText() ([]byte, error) {
	var msgBuf []byte
	inText := false

	for {
		fin, opcode, payload, err := c.readFrame()
		if err != nil {
			if errors.Is(err, ErrPayloadTooBig) {
				_ = c.WriteClose(1009, "message too big")
			} else if errors.Is(err, ErrProtocol) {
				_ = c.WriteClose(1002, "protocol error")
			}
			return nil, err
		}

		switch opcode {
		case opcodePing:
			_ = c.writeFrame(opcodePong, payload)
		case opcodePong:
			// Keepalive pong received.
			c.pongMu.RLock()
			fn := c.onPong
			c.pongMu.RUnlock()
			if fn != nil {
				fn(payload)
			}
		case opcodeClose:
			_ = c.WriteClose(1000, "")
			return nil, ErrClosed
		case opcodeText:
			if inText {
				_ = c.WriteClose(1002, "nested text frame")
				return nil, ErrProtocol
			}
			if len(payload) > c.maxPayload {
				_ = c.WriteClose(1009, "message too big")
				return nil, ErrPayloadTooBig
			}
			msgBuf = append(msgBuf[:0], payload...)
			if fin {
				if !utf8.Valid(msgBuf) {
					_ = c.WriteClose(1007, "invalid utf-8")
					return nil, ErrInvalidUTF8
				}
				out := make([]byte, len(msgBuf))
				copy(out, msgBuf)
				return out, nil
			}
			inText = true
		case opcodeCont:
			if !inText {
				_ = c.WriteClose(1002, "unexpected continuation frame")
				return nil, ErrProtocol
			}
			if len(msgBuf)+len(payload) > c.maxPayload {
				_ = c.WriteClose(1009, "message too big")
				return nil, ErrPayloadTooBig
			}
			msgBuf = append(msgBuf, payload...)
			if fin {
				if !utf8.Valid(msgBuf) {
					_ = c.WriteClose(1007, "invalid utf-8")
					return nil, ErrInvalidUTF8
				}
				out := make([]byte, len(msgBuf))
				copy(out, msgBuf)
				return out, nil
			}
		default:
			_ = c.WriteClose(1003, "unsupported opcode")
			return nil, ErrProtocol
		}
	}
}

func (c *Conn) readFrame() (bool, byte, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(c.rw, hdr[:]); err != nil {
		return false, 0, nil, err
	}
	fin := hdr[0]&0x80 != 0
	rsv := hdr[0] & 0x70
	opcode := hdr[0] & 0x0F
	masked := hdr[1]&0x80 != 0
	length := uint64(hdr[1] & 0x7F)

	if rsv != 0 || !masked {
		return false, 0, nil, ErrProtocol
	}

	isControl := opcode&0x08 != 0
	if isControl && !fin {
		return false, 0, nil, ErrProtocol
	}

	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.rw, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(c.rw, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
		if length>>63 != 0 {
			return false, 0, nil, ErrProtocol
		}
	}

	if isControl && length > 125 {
		return false, 0, nil, ErrProtocol
	}
	if length > uint64(c.maxPayload) {
		return false, 0, nil, ErrPayloadTooBig
	}

	var mask [4]byte
	if _, err := io.ReadFull(c.rw, mask[:]); err != nil {
		return false, 0, nil, err
	}

	payload := make([]byte, int(length))
	if len(payload) > 0 {
		if _, err := io.ReadFull(c.rw, payload); err != nil {
			return false, 0, nil, err
		}
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
	}
	return fin, opcode, payload, nil
}

// SetReadDeadline sets the read deadline on the underlying network connection.
func (c *Conn) SetReadDeadline(t time.Time) error {
	return c.conn.SetReadDeadline(t)
}

// SetWriteTimeout configures the per-frame write timeout. Non-positive values use the 10s default.
func (c *Conn) SetWriteTimeout(d time.Duration) {
	c.wmu.Lock()
	c.writeTimeout = d
	c.wmu.Unlock()
}

// SetPongHandler registers a callback invoked whenever a Pong control frame is received by ReadText.
func (c *Conn) SetPongHandler(fn func([]byte)) {
	c.pongMu.Lock()
	c.onPong = fn
	c.pongMu.Unlock()
}

// WritePing sends a WebSocket Ping control frame (payload truncated to RFC 6455 125-byte limit).
func (c *Conn) WritePing(payload []byte) error {
	if len(payload) > 125 {
		payload = payload[:125]
	}
	return c.writeFrame(opcodePing, payload)
}

// WriteText writes a complete unmasked UTF-8 text frame.
func (c *Conn) WriteText(data []byte) error {
	return c.writeFrame(opcodeText, data)
}

// WriteJSON marshals v and sends it as a text frame.
func (c *Conn) WriteJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.WriteText(b)
}

// WriteClose sends a close control frame with status code and optional reason.
func (c *Conn) WriteClose(code uint16, reason string) error {
	reasonBytes := []byte(reason)
	if len(reasonBytes) > 123 {
		reasonBytes = reasonBytes[:123]
	}
	buf := make([]byte, 2+len(reasonBytes))
	binary.BigEndian.PutUint16(buf[:2], code)
	copy(buf[2:], reasonBytes)
	return c.writeFrame(opcodeClose, buf)
}

func (c *Conn) writeFrame(opcode byte, payload []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()

	if c.isClosed() {
		return ErrClosed
	}

	timeout := c.writeTimeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(timeout))
	var hdr [10]byte
	hdr[0] = 0x80 | opcode
	n := 2
	l := len(payload)
	switch {
	case l < 126:
		hdr[1] = byte(l)
	case l <= 65535:
		hdr[1] = 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(l))
		n = 4
	default:
		hdr[1] = 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(l))
		n = 10
	}

	if _, err := c.rw.Write(hdr[:n]); err != nil {
		return err
	}
	if l > 0 {
		if _, err := c.rw.Write(payload); err != nil {
			return err
		}
	}
	return c.rw.Flush()
}

// Close closes the underlying network connection idempotently.
func (c *Conn) Close() error {
	c.closedMu.Lock()
	if c.closed {
		c.closedMu.Unlock()
		return nil
	}
	c.closed = true
	c.closedMu.Unlock()
	return c.conn.Close()
}

func (c *Conn) isClosed() bool {
	c.closedMu.Lock()
	defer c.closedMu.Unlock()
	return c.closed
}
