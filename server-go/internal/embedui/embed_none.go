//go:build !embed_ui

package embedui

import "io/fs"

// FS returns nil unless built with -tags embed_ui after staging public assets in internal/embedui/web.
func FS() fs.FS {
	return nil
}
