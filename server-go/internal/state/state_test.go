package state

import (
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
