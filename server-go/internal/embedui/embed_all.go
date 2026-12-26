//go:build embed_ui

package embedui

import (
	"embed"
	"io/fs"
)

//go:embed all:web
var embedded embed.FS

// FS returns the embedded React frontend rooted at web/.
func FS() fs.FS {
	sub, err := fs.Sub(embedded, "web")
	if err != nil {
		return nil
	}
	return sub
}
