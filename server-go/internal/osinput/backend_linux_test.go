//go:build linux

package osinput

import (
	"reflect"
	"testing"
)

func TestFormatXdotoolTextLines(t *testing.T) {
	got := formatXdotoolTextLines("it's a\\b\\'c\nd")
	want := []string{
		"type --delay 1 -- 'it'",
		`type --delay 1 -- "'"`,
		"type --delay 1 -- 's a\\b\\'",
		`type --delay 1 -- "'"`,
		"type --delay 1 -- 'c d'",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("unexpected xdotool text lines:\ngot:  %#v\nwant: %#v", got, want)
	}

	onlyQuote := formatXdotoolTextLines("'")
	wantQuote := []string{`type --delay 1 -- "'"`}
	if !reflect.DeepEqual(onlyQuote, wantQuote) {
		t.Fatalf("unexpected single-quote lines:\ngot:  %#v\nwant: %#v", onlyQuote, wantQuote)
	}
}
