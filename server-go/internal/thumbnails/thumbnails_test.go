package thumbnails

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

func makeSampleJPEG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, color.RGBA{
				R: uint8((x * 255) / max(1, w)),
				G: uint8((y * 255) / max(1, h)),
				B: 120,
				A: 255,
			})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeSamplePNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			alpha := uint8(255)
			if x < w/2 {
				alpha = 0
			}
			img.SetNRGBA(x, y, color.NRGBA{R: 40, G: 160, B: 220, A: alpha})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeSampleGIF(t *testing.T, w, h int) []byte {
	t.Helper()
	pal := color.Palette{color.RGBA{R: 20, G: 80, B: 200, A: 255}, color.RGBA{R: 250, G: 220, B: 40, A: 255}}
	img := image.NewPaletted(image.Rect(0, 0, w, h), pal)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetColorIndex(x, y, uint8((x+y)%2))
		}
	}
	var buf bytes.Buffer
	if err := gif.Encode(&buf, img, nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func buildExifJPEGWithThumb(t *testing.T, thumbJPEG []byte, littleEndian bool) []byte {
	t.Helper()
	var order binary.ByteOrder = binary.BigEndian
	endianTag := []byte{'M', 'M'}
	if littleEndian {
		order = binary.LittleEndian
		endianTag = []byte{'I', 'I'}
	}

	// TIFF layout:
	// 0..7: header (endian, 42, ifd0Offset=8)
	// 8..13: IFD0 (0 entries -> 2 bytes count + 4 bytes nextIFD=14)
	// 14..43: IFD1 (2 entries: 0x0201 offset, 0x0202 length -> 2 + 24 + 4 = 30 bytes, ends at 44)
	// 44..: embedded thumbnail JPEG
	const ifd0Offset = 8
	const ifd1Offset = 14
	const thumbOffset = 44

	tiff := make([]byte, thumbOffset+len(thumbJPEG))
	copy(tiff[0:2], endianTag)
	order.PutUint16(tiff[2:4], 42)
	order.PutUint32(tiff[4:8], ifd0Offset)

	// IFD0: 0 entries, next IFD = ifd1Offset
	order.PutUint16(tiff[ifd0Offset:ifd0Offset+2], 0)
	order.PutUint32(tiff[ifd0Offset+2:ifd0Offset+6], ifd1Offset)

	// IFD1: 2 entries
	order.PutUint16(tiff[ifd1Offset:ifd1Offset+2], 2)
	e1 := ifd1Offset + 2
	order.PutUint16(tiff[e1:e1+2], 0x0201) // JPEGInterchangeFormat
	order.PutUint16(tiff[e1+2:e1+4], 4)    // LONG
	order.PutUint32(tiff[e1+4:e1+8], 1)
	order.PutUint32(tiff[e1+8:e1+12], uint32(thumbOffset))

	e2 := e1 + 12
	order.PutUint16(tiff[e2:e2+2], 0x0202) // JPEGInterchangeFormatLength
	order.PutUint16(tiff[e2+2:e2+4], 4)    // LONG
	order.PutUint32(tiff[e2+4:e2+8], 1)
	order.PutUint32(tiff[e2+8:e2+12], uint32(len(thumbJPEG)))

	order.PutUint32(tiff[e2+12:e2+16], 0)
	copy(tiff[thumbOffset:], thumbJPEG)

	// Wrap in JPEG SOI + APP1 ("Exif\0\0" + tiff) + EOI
	app1Payload := append([]byte{'E', 'x', 'i', 'f', 0, 0}, tiff...)
	segLen := len(app1Payload) + 2
	var out bytes.Buffer
	out.Write([]byte{0xff, 0xd8, 0xff, 0xe1})
	var lenBytes [2]byte
	binary.BigEndian.PutUint16(lenBytes[:], uint16(segLen))
	out.Write(lenBytes[:])
	out.Write(app1Payload)
	out.Write([]byte{0xff, 0xd9})
	return out.Bytes()
}

func TestNormalizeWidth(t *testing.T) {
	cases := []struct {
		in   string
		want int
	}{
		{"", DefaultWidth},
		{"abc", DefaultWidth},
		{"0", DefaultWidth},
		{"-10", DefaultWidth},
		{"32", MinWidth},
		{"64", 64},
		{"240", 240},
		{"640", 640},
		{"1200", MaxWidth},
	}
	for _, tc := range cases {
		if got := NormalizeWidth(tc.in); got != tc.want {
			t.Fatalf("NormalizeWidth(%q) = %d, want %d", tc.in, got, tc.want)
		}
	}
}

func TestExtractExifThumbnailEndiannessAndSafety(t *testing.T) {
	thumb := makeSampleJPEG(t, 80, 60)

	for _, le := range []bool{true, false} {
		jpg := buildExifJPEGWithThumb(t, thumb, le)
		got := ExtractExifThumbnail(jpg)
		if !bytes.Equal(got, thumb) {
			t.Fatalf("littleEndian=%v: extracted thumb mismatch (got %d bytes, want %d)", le, len(got), len(thumb))
		}
	}

	// Corrupt / non-JPEG inputs return nil safely.
	if got := ExtractExifThumbnail([]byte("not a jpeg")); got != nil {
		t.Fatalf("expected nil for non-JPEG, got %d bytes", len(got))
	}
	// Circular IFD pointer must not loop infinitely.
	circular := buildExifJPEGWithThumb(t, thumb, true)
	// Point IFD0 nextIFD back to IFD0 (offset 8).
	tiffStart := 2 + 2 + 2 + 6
	binary.LittleEndian.PutUint32(circular[tiffStart+10:tiffStart+14], 8)
	if got := ExtractExifThumbnail(circular); got != nil {
		t.Fatalf("expected nil for circular IFD, got %d bytes", len(got))
	}
}

func TestServiceDecodeDownscaleFormatsAndCache(t *testing.T) {
	dir := t.TempDir()
	svc := New(Options{MaxEntries: 2, MaxBytes: 1024 * 1024, MaxConcurrency: 2})

	fixtures := []struct {
		name  string
		data  []byte
		wantW int
		wantH int
	}{
		{"photo.jpg", makeSampleJPEG(t, 800, 400), 200, 100},
		{"alpha.png", makeSamplePNG(t, 300, 600), 100, 200},
		{"anim.gif", makeSampleGIF(t, 400, 400), 200, 200},
	}

	for _, fx := range fixtures {
		p := filepath.Join(dir, fx.name)
		if err := os.WriteFile(p, fx.data, 0o644); err != nil {
			t.Fatal(err)
		}
		f, err := os.Open(p)
		if err != nil {
			t.Fatal(err)
		}
		info, _ := f.Stat()
		res, ok := svc.Get(fx.name, f, info, 200)
		_ = f.Close()
		if !ok || res.ContentType != "image/jpeg" || res.Source != "decode" {
			t.Fatalf("%s: unexpected result ok=%v ct=%q src=%q", fx.name, ok, res.ContentType, res.Source)
		}
		cfg, format, err := image.DecodeConfig(bytes.NewReader(res.Data))
		if err != nil || format != "jpeg" {
			t.Fatalf("%s: output not valid JPEG: err=%v format=%q", fx.name, err, format)
		}
		if cfg.Width != fx.wantW || cfg.Height != fx.wantH {
			t.Fatalf("%s: got %dx%d, want %dx%d", fx.name, cfg.Width, cfg.Height, fx.wantW, fx.wantH)
		}
	}

	// MaxEntries=2 should have evicted the oldest entry.
	entries, totalBytes := svc.CacheStats()
	if entries != 2 || totalBytes <= 0 {
		t.Fatalf("expected 2 cached entries with positive bytes, got entries=%d bytes=%d", entries, totalBytes)
	}

	// Cache hit works even with a closed file handle (never touches disk).
	p := filepath.Join(dir, "anim.gif")
	info, _ := os.Stat(p)
	f, _ := os.Open(p)
	_ = f.Close()
	res, ok := svc.Get("anim.gif", f, info, 200)
	if !ok || len(res.Data) == 0 {
		t.Fatalf("expected cache hit for anim.gif, got ok=%v len=%d", ok, len(res.Data))
	}

	// Unsupported and corrupt files return ok=false.
	heicPath := filepath.Join(dir, "photo.heic")
	_ = os.WriteFile(heicPath, []byte("fake heic"), 0o644)
	hf, _ := os.Open(heicPath)
	hInfo, _ := hf.Stat()
	if _, ok := svc.Get("photo.heic", hf, hInfo, 300); ok {
		t.Fatal("expected unsupported .heic to return ok=false")
	}
	_ = hf.Close()

	corruptPath := filepath.Join(dir, "corrupt.jpg")
	_ = os.WriteFile(corruptPath, []byte("not valid jpeg bytes"), 0o644)
	cf, _ := os.Open(corruptPath)
	cInfo, _ := cf.Stat()
	if _, ok := svc.Get("corrupt.jpg", cf, cInfo, 300); ok {
		t.Fatal("expected corrupt.jpg to return ok=false")
	}
	_ = cf.Close()
}
