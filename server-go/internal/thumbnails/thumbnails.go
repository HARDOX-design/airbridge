package thumbnails

import (
	"bytes"
	"container/list"
	"encoding/binary"
	"fmt"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

const (
	DefaultWidth = 300
	MinWidth     = 64
	MaxWidth     = 640

	ExifHeaderReadBytes = 64 * 1024
	MaxExifThumbBytes   = 64 * 1024
	MinThumbBytes       = 64
	MaxIFDEntries       = 512
	MaxIFDChainSteps    = 4

	DefaultCacheMaxEntries = 256
	DefaultCacheMaxBytes   = 16 * 1024 * 1024
	DefaultMaxConcurrency  = 4
	DefaultMaxPixels       = 64_000_000
	DefaultMaxSourceBytes  = 100 * 1024 * 1024
	DefaultJPEGQuality     = 75
)

// Result represents a generated or cached thumbnail.
type Result struct {
	Data        []byte
	ContentType string
	Source      string // "exif" or "decode"
}

// Options configures the thumbnail service limits.
type Options struct {
	MaxEntries     int
	MaxBytes       int
	MaxConcurrency int
	MaxPixels      int64
	MaxSourceBytes int64
}

type cacheEntry struct {
	key    string
	result Result
	found  bool
	size   int
}

type inflightCall struct {
	done   chan struct{}
	result Result
	found  bool
}

// Service generates and caches pure-Go image thumbnails with bounded memory and concurrency.
type Service struct {
	maxEntries     int
	maxBytes       int
	maxPixels      int64
	maxSourceBytes int64
	sem            chan struct{}

	mu       sync.Mutex
	lru      *list.List
	items    map[string]*list.Element
	curBytes int
	inflight map[string]*inflightCall
}

// New creates a new thumbnail Service with sensible defaults.
func New(opts Options) *Service {
	maxEntries := opts.MaxEntries
	if maxEntries <= 0 {
		maxEntries = DefaultCacheMaxEntries
	}
	maxBytes := opts.MaxBytes
	if maxBytes <= 0 {
		maxBytes = DefaultCacheMaxBytes
	}
	maxConc := opts.MaxConcurrency
	if maxConc <= 0 {
		maxConc = DefaultMaxConcurrency
	}
	maxPixels := opts.MaxPixels
	if maxPixels <= 0 {
		maxPixels = DefaultMaxPixels
	}
	maxSource := opts.MaxSourceBytes
	if maxSource <= 0 {
		maxSource = DefaultMaxSourceBytes
	}
	return &Service{
		maxEntries:     maxEntries,
		maxBytes:       maxBytes,
		maxPixels:      maxPixels,
		maxSourceBytes: maxSource,
		sem:            make(chan struct{}, maxConc),
		lru:            list.New(),
		items:          make(map[string]*list.Element),
		inflight:       make(map[string]*inflightCall),
	}
}

// NormalizeWidth parses and clamps a requested thumbnail width to [MinWidth, MaxWidth].
func NormalizeWidth(raw string) int {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return DefaultWidth
	}
	parsed, err := strconv.Atoi(raw)
	if err != nil || parsed <= 0 {
		return DefaultWidth
	}
	if parsed < MinWidth {
		return MinWidth
	}
	if parsed > MaxWidth {
		return MaxWidth
	}
	return parsed
}

// IsSupportedExtension reports whether the filename extension is supported by the pure-Go thumbnailer.
func IsSupportedExtension(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".jpg", ".jpeg", ".png", ".gif":
		return true
	default:
		return false
	}
}

func isJPEGExtension(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".jpg", ".jpeg":
		return true
	default:
		return false
	}
}

// CacheStats returns the current number of cached entries and bytes.
func (s *Service) CacheStats() (entries int, totalBytes int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lru.Len(), s.curBytes
}

// Get returns a thumbnail for the given already-opened vault file.
// Returns (Result, true) on success, or (Result{}, false) if unsupported or unreadable.
func (s *Service) Get(relPath string, f *os.File, info os.FileInfo, width int) (Result, bool) {
	if f == nil || info == nil || !IsSupportedExtension(relPath) {
		return Result{}, false
	}
	if width < MinWidth || width > MaxWidth {
		width = NormalizeWidth(strconv.Itoa(width))
	}
	key := fmt.Sprintf("%s|%d|%d|%d", relPath, info.ModTime().UnixNano(), info.Size(), width)

	s.mu.Lock()
	if elem, ok := s.items[key]; ok {
		s.lru.MoveToFront(elem)
		ent := elem.Value.(*cacheEntry)
		res, found := ent.result, ent.found
		s.mu.Unlock()
		return res, found
	}
	if call, ok := s.inflight[key]; ok {
		s.mu.Unlock()
		<-call.done
		return call.result, call.found
	}
	call := &inflightCall{done: make(chan struct{})}
	s.inflight[key] = call
	s.mu.Unlock()

	res, found := s.generate(relPath, f, info, width)

	s.mu.Lock()
	s.setCachedLocked(key, res, found)
	call.result = res
	call.found = found
	delete(s.inflight, key)
	close(call.done)
	s.mu.Unlock()

	return res, found
}

func (s *Service) setCachedLocked(key string, res Result, found bool) {
	size := len(res.Data)
	if size > s.maxBytes {
		return
	}
	if elem, ok := s.items[key]; ok {
		old := elem.Value.(*cacheEntry)
		s.curBytes -= old.size
		old.result = res
		old.found = found
		old.size = size
		s.curBytes += size
		s.lru.MoveToFront(elem)
	} else {
		ent := &cacheEntry{key: key, result: res, found: found, size: size}
		elem := s.lru.PushFront(ent)
		s.items[key] = elem
		s.curBytes += size
	}
	for s.lru.Len() > s.maxEntries || s.curBytes > s.maxBytes {
		back := s.lru.Back()
		if back == nil {
			break
		}
		ent := back.Value.(*cacheEntry)
		s.lru.Remove(back)
		delete(s.items, ent.key)
		s.curBytes -= ent.size
	}
}

func (s *Service) generate(relPath string, f *os.File, info os.FileInfo, width int) (Result, bool) {
	// 1. Fast path: extract embedded EXIF APP1 JPEG thumbnail from initial 64 KB.
	if isJPEGExtension(relPath) {
		if _, err := f.Seek(0, io.SeekStart); err == nil {
			header := make([]byte, ExifHeaderReadBytes)
			n, _ := io.ReadFull(f, header)
			if n >= 24 {
				if thumb := ExtractExifThumbnail(header[:n]); thumb != nil {
					return Result{
						Data:        thumb,
						ContentType: "image/jpeg",
						Source:      "exif",
					}, true
				}
			}
		}
	}

	if info.Size() <= 0 || info.Size() > s.maxSourceBytes {
		return Result{}, false
	}

	// 2. Fallback: concurrency-limited pure-Go decode and downscale.
	s.sem <- struct{}{}
	defer func() { <-s.sem }()

	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return Result{}, false
	}
	cfg, _, err := image.DecodeConfig(f)
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return Result{}, false
	}
	if int64(cfg.Width)*int64(cfg.Height) > s.maxPixels {
		return Result{}, false
	}

	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return Result{}, false
	}
	src, _, err := image.Decode(f)
	if err != nil {
		return Result{}, false
	}

	dst := downscaleImage(src, width)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: DefaultJPEGQuality}); err != nil {
		return Result{}, false
	}
	if buf.Len() < MinThumbBytes {
		return Result{}, false
	}
	return Result{
		Data:        buf.Bytes(),
		ContentType: "image/jpeg",
		Source:      "decode",
	}, true
}

// downscaleImage scales src preserving aspect ratio so max(width, height) <= maxDim,
// compositing transparent pixels onto a white background for JPEG encoding.
func downscaleImage(src image.Image, maxDim int) *image.RGBA {
	sb := src.Bounds()
	srcW := sb.Dx()
	srcH := sb.Dy()
	if srcW <= 0 || srcH <= 0 {
		return image.NewRGBA(image.Rect(0, 0, 1, 1))
	}

	dstW, dstH := srcW, srcH
	if srcW > maxDim || srcH > maxDim {
		if srcW >= srcH {
			dstW = maxDim
			dstH = max(1, (srcH*maxDim+srcW/2)/srcW)
		} else {
			dstH = maxDim
			dstW = max(1, (srcW*maxDim+srcH/2)/srcH)
		}
	}

	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	if dstW == srcW && dstH == srcH {
		for y := 0; y < dstH; y++ {
			for x := 0; x < dstW; x++ {
				dst.SetRGBA(x, y, compositeWhite(src.At(sb.Min.X+x, sb.Min.Y+y)))
			}
		}
		return dst
	}

	scaleX := float64(srcW) / float64(dstW)
	scaleY := float64(srcH) / float64(dstH)

	for y := 0; y < dstH; y++ {
		sy := (float64(y)+0.5)*scaleY - 0.5
		y0 := int(sy)
		if y0 < 0 {
			y0 = 0
		}
		y1 := y0 + 1
		if y1 >= srcH {
			y1 = srcH - 1
		}
		wy := sy - float64(y0)
		if wy < 0 {
			wy = 0
		} else if wy > 1 {
			wy = 1
		}

		for x := 0; x < dstW; x++ {
			sx := (float64(x)+0.5)*scaleX - 0.5
			x0 := int(sx)
			if x0 < 0 {
				x0 = 0
			}
			x1 := x0 + 1
			if x1 >= srcW {
				x1 = srcW - 1
			}
			wx := sx - float64(x0)
			if wx < 0 {
				wx = 0
			} else if wx > 1 {
				wx = 1
			}

			c00 := compositeWhite(src.At(sb.Min.X+x0, sb.Min.Y+y0))
			c10 := compositeWhite(src.At(sb.Min.X+x1, sb.Min.Y+y0))
			c01 := compositeWhite(src.At(sb.Min.X+x0, sb.Min.Y+y1))
			c11 := compositeWhite(src.At(sb.Min.X+x1, sb.Min.Y+y1))

			w00 := (1 - wx) * (1 - wy)
			w10 := wx * (1 - wy)
			w01 := (1 - wx) * wy
			w11 := wx * wy

			r := uint8(float64(c00.R)*w00 + float64(c10.R)*w10 + float64(c01.R)*w01 + float64(c11.R)*w11 + 0.5)
			g := uint8(float64(c00.G)*w00 + float64(c10.G)*w10 + float64(c01.G)*w01 + float64(c11.G)*w11 + 0.5)
			b := uint8(float64(c00.B)*w00 + float64(c10.B)*w10 + float64(c01.B)*w01 + float64(c11.B)*w11 + 0.5)
			dst.SetRGBA(x, y, color.RGBA{R: r, G: g, B: b, A: 255})
		}
	}
	return dst
}

func compositeWhite(c color.Color) color.RGBA {
	r, g, b, a := c.RGBA()
	if a == 0xffff {
		return color.RGBA{R: uint8(r >> 8), G: uint8(g >> 8), B: uint8(b >> 8), A: 255}
	}
	inv := 0xffff - a
	outR := (r + inv) >> 8
	outG := (g + inv) >> 8
	outB := (b + inv) >> 8
	return color.RGBA{R: uint8(outR), G: uint8(outG), B: uint8(outB), A: 255}
}

// ExtractExifThumbnail extracts an embedded JPEG thumbnail from the EXIF APP1
// segment of a JPEG header buffer (up to the initial 64 KB).
func ExtractExifThumbnail(buf []byte) []byte {
	if len(buf) < 24 || buf[0] != 0xff || buf[1] != 0xd8 {
		return nil
	}
	limit := min(len(buf), ExifHeaderReadBytes)
	offset := 2

	for offset < limit {
		if buf[offset] != 0xff {
			return nil
		}
		for offset < limit && buf[offset] == 0xff {
			offset++
		}
		if offset >= limit {
			return nil
		}
		marker := buf[offset]
		offset++

		if marker == 0xd9 || marker == 0xda {
			return nil
		}
		if (marker >= 0xd0 && marker <= 0xd8) || marker == 0x01 {
			continue
		}
		if offset+2 > limit {
			return nil
		}
		segLen := int(binary.BigEndian.Uint16(buf[offset : offset+2]))
		if segLen < 2 {
			return nil
		}
		segDataStart := offset + 2
		segDataEnd := offset + segLen
		availEnd := min(segDataEnd, limit)

		if marker == 0xe1 && availEnd-segDataStart >= 14 &&
			buf[segDataStart] == 'E' &&
			buf[segDataStart+1] == 'x' &&
			buf[segDataStart+2] == 'i' &&
			buf[segDataStart+3] == 'f' &&
			buf[segDataStart+4] == 0x00 &&
			buf[segDataStart+5] == 0x00 {
			tiffStart := segDataStart + 6
			if thumb := parseExifTiffForThumbnail(buf[tiffStart:availEnd]); thumb != nil {
				return thumb
			}
		}

		if segDataEnd <= offset {
			return nil
		}
		offset = segDataEnd
	}
	return nil
}

func parseExifTiffForThumbnail(tiff []byte) []byte {
	if len(tiff) < 8 {
		return nil
	}
	var order binary.ByteOrder
	if tiff[0] == 'I' && tiff[1] == 'I' {
		order = binary.LittleEndian
	} else if tiff[0] == 'M' && tiff[1] == 'M' {
		order = binary.BigEndian
	} else {
		return nil
	}
	if order.Uint16(tiff[2:4]) != 42 {
		return nil
	}
	ifd0Offset := int(order.Uint32(tiff[4:8]))
	if ifd0Offset < 8 || ifd0Offset+2 > len(tiff) {
		return nil
	}

	visited := make(map[int]struct{}, MaxIFDChainSteps)
	current := ifd0Offset

	for step := 0; step < MaxIFDChainSteps; step++ {
		if current < 8 || current+2 > len(tiff) {
			return nil
		}
		if _, seen := visited[current]; seen {
			return nil
		}
		visited[current] = struct{}{}

		numEntries := int(order.Uint16(tiff[current : current+2]))
		if numEntries > MaxIFDEntries {
			return nil
		}
		entriesEnd := current + 2 + numEntries*12
		if entriesEnd > len(tiff) {
			return nil
		}

		// IFD0 is primary image; embedded thumbnails live in IFD1 (step >= 1).
		if step >= 1 {
			thumbOffset := -1
			thumbLength := -1
			for i := 0; i < numEntries; i++ {
				pos := current + 2 + i*12
				tag := order.Uint16(tiff[pos : pos+2])
				if tag == 0x0201 {
					if v, ok := readTiffScalar(tiff[pos:pos+12], order); ok {
						thumbOffset = v
					}
				} else if tag == 0x0202 {
					if v, ok := readTiffScalar(tiff[pos:pos+12], order); ok {
						thumbLength = v
					}
				}
				if thumbOffset >= 0 && thumbLength >= 0 {
					break
				}
			}
			if thumbOffset >= 8 &&
				thumbLength >= MinThumbBytes &&
				thumbLength <= MaxExifThumbBytes &&
				thumbOffset <= len(tiff) &&
				thumbLength <= len(tiff)-thumbOffset {
				slice := tiff[thumbOffset : thumbOffset+thumbLength]
				if hasValidJpegMarkers(slice) {
					out := make([]byte, len(slice))
					copy(out, slice)
					return out
				}
			}
		}

		if entriesEnd+4 > len(tiff) {
			return nil
		}
		nextIFD := int(order.Uint32(tiff[entriesEnd : entriesEnd+4]))
		if nextIFD == 0 {
			return nil
		}
		current = nextIFD
	}
	return nil
}

func readTiffScalar(entry []byte, order binary.ByteOrder) (int, bool) {
	typ := order.Uint16(entry[2:4])
	count := order.Uint32(entry[4:8])
	if count != 1 {
		return 0, false
	}
	switch typ {
	case 4: // LONG (uint32)
		return int(order.Uint32(entry[8:12])), true
	case 3: // SHORT (uint16)
		return int(order.Uint16(entry[8:10])), true
	default:
		return 0, false
	}
}

func hasValidJpegMarkers(thumb []byte) bool {
	if len(thumb) < MinThumbBytes || thumb[0] != 0xff || thumb[1] != 0xd8 {
		return false
	}
	for i := len(thumb) - 2; i >= 2; i-- {
		if thumb[i] == 0xff && thumb[i+1] == 0xd9 {
			return true
		}
	}
	return false
}
