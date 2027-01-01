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

func TestFormatXdotoolKeyLinesChords(t *testing.T) {
	cases := []struct {
		name string
		ev   KeyEvent
		want []string
	}{
		{
			name: "ctrl+z normalized key",
			ev:   KeyEvent{Key: "z", Modifiers: []string{"ctrl"}},
			want: []string{"key --clearmodifiers ctrl+z"},
		},
		{
			name: "meta+c from text",
			ev:   KeyEvent{Text: "c", Modifiers: []string{"meta"}},
			want: []string{"key --clearmodifiers super+c"},
		},
		{
			name: "ctrl+shift+t from text",
			ev:   KeyEvent{Text: "t", Modifiers: []string{"ctrl", "shift"}},
			want: []string{"key --clearmodifiers ctrl+shift+t"},
		},
		{
			name: "ctrl+plus punctuation chord",
			ev:   KeyEvent{Text: "+", Modifiers: []string{"ctrl"}},
			want: []string{"key --clearmodifiers ctrl+shift+equal"},
		},
		{
			name: "ctrl+slash punctuation chord",
			ev:   KeyEvent{Key: "/", Modifiers: []string{"ctrl"}},
			want: []string{"key --clearmodifiers ctrl+slash"},
		},
		{
			name: "shift-only multi-char text",
			ev:   KeyEvent{Text: "Hello", Modifiers: []string{"shift"}},
			want: []string{"type --delay 1 -- 'Hello'"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := formatXdotoolKeyLines(tc.ev)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("unexpected xdotool lines:\ngot:  %#v\nwant: %#v", got, tc.want)
			}
		})
	}

	if _, err := formatXdotoolKeyLines(KeyEvent{Text: "hello", Modifiers: []string{"ctrl"}}); err == nil {
		t.Fatal("expected error for multi-character text with ctrl modifier")
	}
}
