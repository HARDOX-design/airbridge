package vault

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
)

const (
	// MaxStageInputPaths matches MAX_STAGE_INPUT_PATHS in server/routes/hostStage.js.
	MaxStageInputPaths = 500
	// MaxStageFiles matches MAX_STAGE_FILES in server/routes/hostStage.js.
	MaxStageFiles = 20000
)

var (
	ErrTooManyStageInputs  = errors.New("too many input paths to stage")
	ErrStageLimitExceeded  = errors.New("staging file limit exceeded")
	ErrHiddenPathForbidden = errors.New("hidden dot-prefixed paths are not allowed")
	ErrSymlinkForbidden    = errors.New("symbolic links are not allowed")
	ErrPathTraversal       = errors.New("path traversal detected")
	ErrRelativePath        = errors.New("only absolute host paths are allowed")
	ErrVaultOverlap        = errors.New("source path overlaps the AirBridge vault directory")
	ErrNoTransferableFiles = errors.New("no transferable files found")
	ErrUnsupportedFileType = errors.New("unsupported file type")
)

// StagedFile describes a file staged into the vault from a local host path.
type StagedFile struct {
	Name         string `json:"name"`
	RelativePath string `json:"relativePath"`
	Size         int64  `json:"size"`
}

// SkippedStagedFile describes a file skipped due to collisionPolicy="skip".
type SkippedStagedFile struct {
	Name         string `json:"name"`
	RelativePath string `json:"relativePath"`
}

// StageResult summarizes the outcome of StageLocalPaths.
type StageResult struct {
	Files           []StagedFile
	SkippedFiles    []SkippedStagedFile
	SkippedHidden   []string
	SkippedSymlinks []string
}

type stageCandidate struct {
	sourcePath string
	relPosix   string
	size       int64
}

func hasRawTraversalSegment(inputPath string) bool {
	if inputPath == "" || strings.ContainsRune(inputPath, '\x00') {
		return true
	}
	for _, seg := range strings.FieldsFunc(inputPath, func(r rune) bool {
		return r == '/' || r == '\\'
	}) {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isSameOrSubpath(parentReal, childReal string) bool {
	if parentReal == "" || childReal == "" {
		return false
	}
	p := filepath.Clean(parentReal)
	c := filepath.Clean(childReal)
	if p == c {
		return true
	}
	prefix := p
	if !strings.HasSuffix(prefix, string(filepath.Separator)) {
		prefix += string(filepath.Separator)
	}
	return strings.HasPrefix(c, prefix)
}

func hasHiddenSegment(relPosix string) bool {
	for _, seg := range strings.Split(relPosix, "/") {
		if strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}

func isSafePathBase(name string) bool {
	return name != "" && name != "." && name != ".." && filepath.IsLocal(name) && !strings.ContainsAny(name, `/\`)
}

func openHostRoot(absPath string) (*os.Root, string, error) {
	clean := filepath.Clean(absPath)
	if !filepath.IsAbs(clean) || hasRawTraversalSegment(clean) {
		return nil, "", ErrPathTraversal
	}
	base := filepath.Base(clean)
	if !isSafePathBase(base) {
		return nil, "", ErrInvalidName
	}
	root, err := os.OpenRoot(filepath.Dir(clean))
	if err != nil {
		return nil, "", err
	}
	return root, base, nil
}

func lstatHostPath(absPath string) (os.FileInfo, error) {
	root, base, err := openHostRoot(absPath)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	return root.Lstat(base)
}

func openHostPath(absPath string) (*os.File, error) {
	root, base, err := openHostRoot(absPath)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	return root.Open(base)
}

// StageLocalPaths validates and copies local host files and folders into the vault,
// enforcing hidden-segment checks, symlink rejection, path traversal checks, vault
// overlap checks, and staging limits matching server/routes/hostStage.js.
func (s *Store) StageLocalPaths(rawPaths []string, policy string) (StageResult, error) {
	var res StageResult
	if len(rawPaths) == 0 {
		return res, ErrNoTransferableFiles
	}
	if len(rawPaths) > MaxStageInputPaths {
		return res, fmt.Errorf("%w (maximum %d)", ErrTooManyStageInputs, MaxStageInputPaths)
	}

	realVaultDir := s.dir
	if resolved, err := filepath.EvalSymlinks(s.dir); err == nil && resolved != "" {
		realVaultDir = resolved
	}

	type validatedInput struct {
		resolvedSource string
		baseName       string
	}
	inputs := make([]validatedInput, 0, len(rawPaths))
	for _, rawInput := range rawPaths {
		if strings.TrimSpace(rawInput) == "" {
			return res, ErrInvalidName
		}
		if hasRawTraversalSegment(rawInput) {
			return res, ErrPathTraversal
		}
		if !filepath.IsAbs(rawInput) {
			return res, ErrRelativePath
		}
		resolved := filepath.Clean(rawInput)
		baseName := filepath.Base(resolved)
		if baseName == "" || baseName == "." || baseName == ".." || baseName == string(filepath.Separator) {
			return res, ErrInvalidName
		}
		if strings.HasPrefix(baseName, ".") {
			return res, ErrHiddenPathForbidden
		}
		inputs = append(inputs, validatedInput{
			resolvedSource: resolved,
			baseName:       baseName,
		})
	}

	var candidates []stageCandidate
	fileCount := 0

	var walkDir func(dirRoot *os.Root, prefixPosix string) error
	walkDir = func(dirRoot *os.Root, prefixPosix string) error {
		entries, err := fs.ReadDir(dirRoot.FS(), ".")
		if err != nil {
			return err
		}
		sort.Slice(entries, func(i, j int) bool {
			return entries[i].Name() < entries[j].Name()
		})
		for _, entry := range entries {
			name := entry.Name()
			if !isSafePathBase(name) {
				return ErrPathTraversal
			}
			relPosix := prefixPosix + "/" + name
			if strings.HasPrefix(name, ".") {
				res.SkippedHidden = append(res.SkippedHidden, relPosix)
				continue
			}
			if entry.Type()&os.ModeSymlink != 0 {
				res.SkippedSymlinks = append(res.SkippedSymlinks, relPosix)
				continue
			}
			fullPath := filepath.Join(dirRoot.Name(), name)
			if entry.IsDir() {
				realEntry, evalErr := filepath.EvalSymlinks(fullPath)
				if evalErr != nil {
					return evalErr
				}
				if isSameOrSubpath(realEntry, realVaultDir) || isSameOrSubpath(realVaultDir, realEntry) {
					return ErrVaultOverlap
				}
				childRoot, openErr := dirRoot.OpenRoot(name)
				if openErr != nil {
					return openErr
				}
				walkErr := walkDir(childRoot, relPosix)
				_ = childRoot.Close()
				if walkErr != nil {
					return walkErr
				}
				continue
			}
			if entry.Type().IsRegular() {
				st, lstatErr := dirRoot.Lstat(name)
				if lstatErr != nil {
					return lstatErr
				}
				if st.Mode()&os.ModeSymlink != 0 {
					res.SkippedSymlinks = append(res.SkippedSymlinks, relPosix)
					continue
				}
				if !st.Mode().IsRegular() {
					continue
				}
				fileCount++
				if fileCount > MaxStageFiles {
					return fmt.Errorf("%w (maximum %d)", ErrStageLimitExceeded, MaxStageFiles)
				}
				candidates = append(candidates, stageCandidate{
					sourcePath: fullPath,
					relPosix:   relPosix,
					size:       st.Size(),
				})
			}
		}
		return nil
	}

	for _, in := range inputs {
		st, err := lstatHostPath(in.resolvedSource)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return res, fmt.Errorf("%w: %s", ErrNotFound, in.baseName)
			}
			return res, err
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return res, ErrSymlinkForbidden
		}
		realSource, err := filepath.EvalSymlinks(in.resolvedSource)
		if err != nil {
			return res, err
		}
		if isSameOrSubpath(realSource, realVaultDir) || isSameOrSubpath(realVaultDir, realSource) {
			return res, ErrVaultOverlap
		}
		if st.IsDir() {
			parentRoot, base, openErr := openHostRoot(in.resolvedSource)
			if openErr != nil {
				return res, openErr
			}
			dirRoot, openErr := parentRoot.OpenRoot(base)
			_ = parentRoot.Close()
			if openErr != nil {
				return res, openErr
			}
			walkErr := walkDir(dirRoot, in.baseName)
			_ = dirRoot.Close()
			if walkErr != nil {
				return res, walkErr
			}
			continue
		}
		if st.Mode().IsRegular() {
			fileCount++
			if fileCount > MaxStageFiles {
				return res, fmt.Errorf("%w (maximum %d)", ErrStageLimitExceeded, MaxStageFiles)
			}
			candidates = append(candidates, stageCandidate{
				sourcePath: in.resolvedSource,
				relPosix:   in.baseName,
				size:       st.Size(),
			})
			continue
		}
		return res, fmt.Errorf("%w: %s", ErrUnsupportedFileType, in.baseName)
	}

	if len(candidates) == 0 {
		return res, ErrNoTransferableFiles
	}

	for _, c := range candidates {
		normRel, err := NormalizeRelPath(c.relPosix)
		if err != nil || hasHiddenSegment(normRel) {
			return res, ErrForbidden
		}
		f, err := openHostPath(c.sourcePath)
		if err != nil {
			return res, err
		}
		savedRel, written, skipped, saveErr := s.SaveStreamRel(normRel, policy, f)
		_ = f.Close()
		if saveErr != nil {
			return res, saveErr
		}
		if skipped {
			res.SkippedFiles = append(res.SkippedFiles, SkippedStagedFile{
				Name:         path.Base(savedRel),
				RelativePath: savedRel,
			})
			continue
		}
		res.Files = append(res.Files, StagedFile{
			Name:         path.Base(savedRel),
			RelativePath: savedRel,
			Size:         written,
		})
	}

	return res, nil
}
