package state

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestClipboardImageIDs(t *testing.T) {
	tests := []struct {
		name  string
		items []ClipboardItem
		want  map[string]struct{}
	}{
		{
			name:  "nil slice returns empty non-nil map",
			items: nil,
			want:  map[string]struct{}{},
		},
		{
			name:  "empty slice returns empty non-nil map",
			items: []ClipboardItem{},
			want:  map[string]struct{}{},
		},
		{
			name: "filters empty ImageIDs",
			items: []ClipboardItem{
				{ID: "clip_1", Kind: "text", Text: "hello"},
				{ID: "clip_2", Kind: "image", ImageID: ""},
			},
			want: map[string]struct{}{},
		},
		{
			name: "collects unique non-empty ImageIDs and deduplicates duplicates",
			items: []ClipboardItem{
				{ID: "clip_1", Kind: "text", Text: "note"},
				{ID: "clip_2", Kind: "image", ImageID: "clipimg_100_aa"},
				{ID: "clip_3", Kind: "image", ImageID: "clipimg_200_bb"},
				{ID: "clip_4", Kind: "image", ImageID: "clipimg_100_aa"},
				{ID: "clip_5", Kind: "text", Text: "another", ImageID: ""},
			},
			want: map[string]struct{}{
				"clipimg_100_aa": {},
				"clipimg_200_bb": {},
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := ClipboardImageIDs(tc.items)
			if got == nil {
				t.Fatalf("ClipboardImageIDs returned nil map, want non-nil")
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("ClipboardImageIDs() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestCloneClipsNonNilEmptyJSON(t *testing.T) {
	for _, tc := range []struct {
		name string
		in   []ClipboardItem
	}{
		{name: "nil input", in: nil},
		{name: "empty non-nil input", in: []ClipboardItem{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := cloneClips(tc.in)
			if got == nil {
				t.Fatalf("cloneClips(%v) returned nil, want non-nil empty slice", tc.in)
			}
			raw, err := json.Marshal(got)
			if err != nil {
				t.Fatalf("json.Marshal failed: %v", err)
			}
			if string(raw) != "[]" {
				t.Fatalf("json.Marshal(cloneClips(%v)) = %s, want []", tc.in, string(raw))
			}
		})
	}

	orig := []ClipboardItem{{ID: "c1", Kind: "text", Text: "hello"}}
	cloned := cloneClips(orig)
	cloned[0].Text = "mutated"
	if orig[0].Text != "hello" {
		t.Fatalf("expected cloneClips to return an independent copy")
	}
}
