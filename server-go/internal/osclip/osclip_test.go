package osclip

import (
	"testing"
)

func TestParseMacClipboardImageInfo(t *testing.T) {
	// Real macOS `clipboard info` output with PNGf + JPEG picture + TIFF picture.
	realMac := `«class PNGf», 192172, «class AVIF», 47842, JPEG picture, 158958, TIFF picture, 12044054`
	desc, ok := ParseMacClipboardImageInfo(realMac)
	if !ok || desc.AppleClass != "PNGf" || desc.Size != 192172 || desc.Signature != "PNGf:192172" {
		t.Fatalf("unexpected PNGf parse: ok=%v desc=%+v", ok, desc)
	}

	jpegOnly := `«class utf8», 12, JPEG picture, 4096`
	desc, ok = ParseMacClipboardImageInfo(jpegOnly)
	if !ok || desc.AppleClass != "JPEG" || desc.Size != 4096 || desc.Ext != "jpg" {
		t.Fatalf("unexpected JPEG picture parse: ok=%v desc=%+v", ok, desc)
	}

	tiffOnly := `TIFF picture, 88888`
	desc, ok = ParseMacClipboardImageInfo(tiffOnly)
	if !ok || desc.AppleClass != "TIFF" || desc.Size != 88888 {
		t.Fatalf("unexpected TIFF picture parse: ok=%v desc=%+v", ok, desc)
	}

	if _, ok := ParseMacClipboardImageInfo(`«class utf8», 42, string, 42`); ok {
		t.Fatalf("expected text-only clipboard info to return false")
	}
}

func TestWatcherPrefersImageAndSuppressesEcho(t *testing.T) {
	var gotText []string
	var gotImg [][]byte
	curText := "caption.png"
	curSig := "PNGf:100"
	curImg := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3}

	w := New(Config{
		Platform: "darwin",
		OnText:   func(t string) { gotText = append(gotText, t) },
		OnImage:  func(d []byte, _ string) { gotImg = append(gotImg, d) },
		readText: func() string { return curText },
		readImageSig: func() string {
			return curSig
		},
		readImageData: func(_ string) ([]byte, string, bool) {
			return curImg, "shot.png", true
		},
	})

	// Even when text is also on the pasteboard, a new screenshot triggers OnImage only.
	w.CheckOnce()
	if len(gotImg) != 1 || len(gotText) != 0 {
		t.Fatalf("expected 1 image and 0 text, got img=%d text=%d", len(gotImg), len(gotText))
	}

	// Same image signature again produces zero duplicate events.
	w.CheckOnce()
	if len(gotImg) != 1 {
		t.Fatalf("expected duplicate screenshot suppressed, got %d", len(gotImg))
	}

	// Changing signature with same image bytes suppresses echo via SHA-256.
	curSig = "PNGf:200"
	w.CheckOnce()
	if len(gotImg) != 1 {
		t.Fatalf("expected echo suppressed by sha256, got %d", len(gotImg))
	}

	// New text with no new image syncs text.
	curSig = ""
	curText = "hello phone"
	w.CheckOnce()
	if len(gotText) != 1 || gotText[0] != "hello phone" {
		t.Fatalf("expected text sync, got %v", gotText)
	}

	// Echo suppression via SetLastText.
	w.SetLastText("from phone")
	curText = "from phone"
	w.CheckOnce()
	if len(gotText) != 1 {
		t.Fatalf("expected SetLastText echo suppression, got %v", gotText)
	}
}
