package vault

import (
	"archive/zip"
	"bufio"
	"cmp"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"hash/crc32"
	"io"
	"io/fs"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	streamBufSize      = 1 << 20 // 1 MiB pooled buffer for high-throughput LAN & TLS streaming
	zipUint32Max       = uint64(0xFFFFFFFF)
	zipUint16Max       = uint64(0xFFFF)
	zipVersion20       = uint16(20)
	zipVersion45       = uint16(45)
	zipFlagDataDesc    = uint16(0x8)
	zipFlagUTF8        = uint16(0x800)
	zipExtTimeExtraID  = uint16(0x5455)
	zip64ExtraID       = uint16(0x0001)
	zipLocalSig        = uint32(0x04034b50)
	zipDataDescSig     = uint32(0x08074b50)
	zipDirSig          = uint32(0x02014b50)
	zip64EndSig        = uint32(0x06064b50)
	zip64LocSig        = uint32(0x07064b50)
	zipEndSig          = uint32(0x06054b50)
	zipFileHeaderLen   = 30
	zipDataDescLen     = 16
	zipDataDesc64Len   = 24
	zipDirHeaderLen    = 46
	zipEndLen          = 22
	zip64EndLen        = 56
	zip64LocLen        = 20
	zipExtTimeExtraLen = 9
)

var (
	copyBufPool = sync.Pool{
		New: func() any {
			b := make([]byte, streamBufSize)
			return &b
		},
	}
	zipWriterBufPool = sync.Pool{
		New: func() any {
			return bufio.NewWriterSize(io.Discard, streamBufSize)
		},
	}
)

func copyWithPool(dst io.Writer, src io.Reader) (int64, error) {
	bufPtr := copyBufPool.Get().(*[]byte)
	n, err := io.CopyBuffer(dst, src, *bufPtr)
	copyBufPool.Put(bufPtr)
	return n, err
}

// StoreZipEntry describes one file included in a deterministic store-only ZIP plan.
type StoreZipEntry struct {
	VaultRel    string
	ArchiveName string
	Size        int64
	Mode        fs.FileMode
	ModTime     time.Time
}

// StoreZipPlan holds pre-computed entries and exact archive byte length for Content-Length.
type StoreZipPlan struct {
	Entries   []StoreZipEntry
	TotalSize int64
}

// PlanFolderZip enumerates relDir (or vault root if empty) and computes the exact ZIP size
// matching Go's archive/zip writer for zip.Store without reading file contents.
func (s *Store) PlanFolderZip(relDir string) (StoreZipPlan, error) {
	return s.PlanFolderZipFiltered(relDir, nil)
}

// PlanFolderZipFiltered enumerates permitted files under relDir (or vault root
// if empty) and computes the exact store-only ZIP size in a single walk.
func (s *Store) PlanFolderZipFiltered(relDir string, permit func(relPath string) bool) (StoreZipPlan, error) {
	walkRoot := "."
	prefixStrip := ""

	if strings.TrimSpace(relDir) != "" {
		clean, info, err := s.resolveSafeEntry(relDir)
		if err != nil {
			return StoreZipPlan{}, err
		}
		if !info.IsDir() {
			return StoreZipPlan{}, ErrForbidden
		}
		walkRoot = filepath.ToSlash(clean)
		prefixStrip = walkRoot + "/"
	}

	entries := make([]StoreZipEntry, 0)
	_ = s.walkRegularFiles(walkRoot, func(p string, info fs.FileInfo) error {
		if permit != nil && !permit(p) {
			return nil
		}
		archiveName := strings.TrimPrefix(strings.TrimPrefix(p, prefixStrip), "/")
		entries = append(entries, StoreZipEntry{
			VaultRel:    p,
			ArchiveName: archiveName,
			Size:        info.Size(),
			Mode:        info.Mode(),
			ModTime:     info.ModTime().UTC(),
		})
		return nil
	})
	slices.SortFunc(entries, func(a, b StoreZipEntry) int {
		return cmp.Compare(a.ArchiveName, b.ArchiveName)
	})
	return StoreZipPlan{
		Entries:   entries,
		TotalSize: calcStoreZipSize(entries),
	}, nil
}

// PlanBatchPaths validates rawPaths, expands directories, deduplicates entries,
// and computes the exact store-only ZIP plan in a single pass.
func (s *Store) PlanBatchPaths(rawPaths []string) (StoreZipPlan, error) {
	return s.PlanBatchPathsFiltered(rawPaths, nil)
}

// PlanBatchPathsFiltered validates rawPaths, expands directories filtering
// descendants through permit when non-nil, deduplicates entries, and computes
// the exact store-only ZIP plan in a single pass.
func (s *Store) PlanBatchPathsFiltered(rawPaths []string, permit func(relPath string) bool) (StoreZipPlan, error) {
	entries := make([]StoreZipEntry, 0, len(rawPaths))
	seen := make(map[string]struct{}, len(rawPaths))
	for _, raw := range rawPaths {
		clean, info, err := s.resolveSafeEntry(strings.TrimSpace(raw))
		if err != nil {
			return StoreZipPlan{}, err
		}
		slash := filepath.ToSlash(clean)
		if info.IsDir() {
			var dirEntries []StoreZipEntry
			_ = s.walkRegularFiles(slash, func(p string, fi fs.FileInfo) error {
				if permit != nil && !permit(p) {
					return nil
				}
				if _, dup := seen[p]; dup {
					return nil
				}
				seen[p] = struct{}{}
				dirEntries = append(dirEntries, StoreZipEntry{
					VaultRel:    p,
					ArchiveName: strings.TrimPrefix(p, "/"),
					Size:        fi.Size(),
					Mode:        fi.Mode(),
					ModTime:     fi.ModTime().UTC(),
				})
				return nil
			})
			slices.SortFunc(dirEntries, func(a, b StoreZipEntry) int {
				return cmp.Compare(a.ArchiveName, b.ArchiveName)
			})
			entries = append(entries, dirEntries...)
			continue
		}
		if !info.Mode().IsRegular() {
			return StoreZipPlan{}, ErrForbidden
		}
		if permit != nil && !permit(slash) {
			continue
		}
		if _, dup := seen[slash]; dup {
			continue
		}
		seen[slash] = struct{}{}
		entries = append(entries, StoreZipEntry{
			VaultRel:    slash,
			ArchiveName: strings.TrimPrefix(slash, "/"),
			Size:        info.Size(),
			Mode:        info.Mode(),
			ModTime:     info.ModTime().UTC(),
		})
	}
	return StoreZipPlan{
		Entries:   entries,
		TotalSize: calcStoreZipSize(entries),
	}, nil
}

// ETag returns a strong validator derived from the sorted ZIP entry metadata so
// HTTP If-Range checks prevent splicing bytes across a mutated folder.
func (p StoreZipPlan) ETag() string {
	h := sha256.New()
	for _, e := range p.Entries {
		h.Write([]byte(e.ArchiveName))
		h.Write([]byte{0})
		h.Write([]byte(strconv.FormatInt(e.Size, 10)))
		h.Write([]byte{0})
		h.Write([]byte(strconv.FormatInt(e.ModTime.UnixNano(), 10)))
		h.Write([]byte{0})
		h.Write([]byte(strconv.FormatUint(uint64(e.Mode), 10)))
		h.Write([]byte{'\n'})
	}
	return `"` + "abzip-" + hex.EncodeToString(h.Sum(nil)[:16]) + `"`
}

type plannedZipLayout struct {
	entry         StoreZipEntry
	offset        uint64
	dataStart     uint64
	dataEnd       uint64
	endOffset     uint64
	flags         uint16
	modDate       uint16
	modTime       uint16
	creatorVer    uint16
	externalAttrs uint32
	extTime       []byte
	localLen      uint64
	ddLen         uint64
}

func detectZipUTF8(s string) (valid, require bool) {
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		i += size
		if r < 0x20 || r > 0x7d || r == 0x5c {
			if !utf8.ValidRune(r) || (r == utf8.RuneError && size == 1) {
				return false, false
			}
			require = true
		}
	}
	return true, require
}

func timeToMsDos(t time.Time) (fdate, ftime uint16) {
	y, m, d := t.Date()
	if y < 1980 {
		y, m, d = 1980, 1, 1
	} else if y > 2107 {
		y, m, d = 2107, 12, 31
	}
	fdate = uint16(d + int(m)<<5 + (y-1980)<<9)
	hh, mm, ss := t.Clock()
	ftime = uint16(ss/2 + mm<<5 + hh<<11)
	return fdate, ftime
}

func buildPlannedZipLayouts(entries []StoreZipEntry) (layouts []plannedZipLayout, cdOffset, cdSize uint64, usedZip64 bool) {
	layouts = make([]plannedZipLayout, len(entries))
	var offset uint64
	for i, e := range entries {
		var flags uint16 = zipFlagDataDesc
		if valid, require := detectZipUTF8(e.ArchiveName); valid && require {
			flags |= zipFlagUTF8
		}
		var modDate, modTime uint16
		var extTime []byte
		if !e.ModTime.IsZero() {
			modDate, modTime = timeToMsDos(e.ModTime)
			extTime = make([]byte, zipExtTimeExtraLen)
			binary.LittleEndian.PutUint16(extTime[0:2], zipExtTimeExtraID)
			binary.LittleEndian.PutUint16(extTime[2:4], 5)
			extTime[4] = 1
			binary.LittleEndian.PutUint32(extTime[5:9], uint32(e.ModTime.Unix()))
		}
		fh := &zip.FileHeader{Name: e.ArchiveName, Method: zip.Store}
		fh.SetMode(e.Mode)
		creatorVer := fh.CreatorVersion&0xff00 | zipVersion20

		sz := uint64(0)
		if e.Size > 0 {
			sz = uint64(e.Size)
		}
		localLen := zipFileHeaderLen + uint64(len(e.ArchiveName)) + uint64(len(extTime))
		ddLen := uint64(zipDataDescLen)
		if sz > zipUint32Max {
			ddLen = zipDataDesc64Len
		}
		dataStart := offset + localLen
		dataEnd := dataStart + sz
		endOffset := dataEnd + ddLen

		cdExtraLen := uint64(len(extTime))
		if sz >= zipUint32Max || offset >= zipUint32Max {
			usedZip64 = true
			z64Fields := uint64(0)
			if sz >= zipUint32Max {
				z64Fields += 16
			}
			if offset >= zipUint32Max {
				z64Fields += 8
			}
			cdExtraLen += 4 + z64Fields
		}
		cdSize += zipDirHeaderLen + uint64(len(e.ArchiveName)) + cdExtraLen

		layouts[i] = plannedZipLayout{
			entry:         e,
			offset:        offset,
			dataStart:     dataStart,
			dataEnd:       dataEnd,
			endOffset:     endOffset,
			flags:         flags,
			modDate:       modDate,
			modTime:       modTime,
			creatorVer:    creatorVer,
			externalAttrs: fh.ExternalAttrs,
			extTime:       extTime,
			localLen:      localLen,
			ddLen:         ddLen,
		}
		offset = endOffset
	}
	return layouts, offset, cdSize, usedZip64
}

func writeRangeSlice(w io.Writer, data []byte, dataOffset, rStart, rEnd uint64) error {
	if len(data) == 0 {
		return nil
	}
	dataEnd := dataOffset + uint64(len(data)) - 1
	if dataEnd < rStart || dataOffset > rEnd {
		return nil
	}
	lo := uint64(0)
	if dataOffset < rStart {
		lo = rStart - dataOffset
	}
	hi := uint64(len(data))
	if dataEnd > rEnd {
		hi = rEnd - dataOffset + 1
	}
	_, err := w.Write(data[lo:hi])
	return err
}

func buildLocalHeaderBytes(l plannedZipLayout) []byte {
	nameLen := len(l.entry.ArchiveName)
	buf := make([]byte, zipFileHeaderLen+nameLen+len(l.extTime))
	binary.LittleEndian.PutUint32(buf[0:4], zipLocalSig)
	binary.LittleEndian.PutUint16(buf[4:6], zipVersion20)
	binary.LittleEndian.PutUint16(buf[6:8], l.flags)
	binary.LittleEndian.PutUint16(buf[8:10], zip.Store)
	binary.LittleEndian.PutUint16(buf[10:12], l.modTime)
	binary.LittleEndian.PutUint16(buf[12:14], l.modDate)
	// CRC, compressed, and uncompressed sizes are zero when FLAG_DATA_DESCRIPTOR is set.
	binary.LittleEndian.PutUint16(buf[26:28], uint16(nameLen))
	binary.LittleEndian.PutUint16(buf[28:30], uint16(len(l.extTime)))
	copy(buf[30:], l.entry.ArchiveName)
	copy(buf[30+nameLen:], l.extTime)
	return buf
}

func buildDataDescriptorBytes(crc uint32, sz uint64) []byte {
	if sz > zipUint32Max {
		buf := make([]byte, zipDataDesc64Len)
		binary.LittleEndian.PutUint32(buf[0:4], zipDataDescSig)
		binary.LittleEndian.PutUint32(buf[4:8], crc)
		binary.LittleEndian.PutUint64(buf[8:16], sz)
		binary.LittleEndian.PutUint64(buf[16:24], sz)
		return buf
	}
	buf := make([]byte, zipDataDescLen)
	binary.LittleEndian.PutUint32(buf[0:4], zipDataDescSig)
	binary.LittleEndian.PutUint32(buf[4:8], crc)
	binary.LittleEndian.PutUint32(buf[8:12], uint32(sz))
	binary.LittleEndian.PutUint32(buf[12:16], uint32(sz))
	return buf
}

func buildCentralDirEntryBytes(l plannedZipLayout, crc uint32) []byte {
	sz := uint64(0)
	if l.entry.Size > 0 {
		sz = uint64(l.entry.Size)
	}
	readerVer := zipVersion20
	var z64 []byte
	if sz >= zipUint32Max || l.offset >= zipUint32Max {
		readerVer = zipVersion45
		var tmp [28]byte
		pos := 4
		if sz >= zipUint32Max {
			binary.LittleEndian.PutUint64(tmp[pos:pos+8], sz)
			pos += 8
			binary.LittleEndian.PutUint64(tmp[pos:pos+8], sz)
			pos += 8
		}
		if l.offset >= zipUint32Max {
			binary.LittleEndian.PutUint64(tmp[pos:pos+8], l.offset)
			pos += 8
		}
		binary.LittleEndian.PutUint16(tmp[0:2], zip64ExtraID)
		binary.LittleEndian.PutUint16(tmp[2:4], uint16(pos-4))
		z64 = tmp[:pos]
	}
	nameLen := len(l.entry.ArchiveName)
	extraLen := len(l.extTime) + len(z64)
	buf := make([]byte, zipDirHeaderLen+nameLen+extraLen)
	binary.LittleEndian.PutUint32(buf[0:4], zipDirSig)
	binary.LittleEndian.PutUint16(buf[4:6], l.creatorVer)
	binary.LittleEndian.PutUint16(buf[6:8], readerVer)
	binary.LittleEndian.PutUint16(buf[8:10], l.flags)
	binary.LittleEndian.PutUint16(buf[10:12], zip.Store)
	binary.LittleEndian.PutUint16(buf[12:14], l.modTime)
	binary.LittleEndian.PutUint16(buf[14:16], l.modDate)
	binary.LittleEndian.PutUint32(buf[16:20], crc)
	binary.LittleEndian.PutUint32(buf[20:24], uint32(min(sz, zipUint32Max)))
	binary.LittleEndian.PutUint32(buf[24:28], uint32(min(sz, zipUint32Max)))
	binary.LittleEndian.PutUint16(buf[28:30], uint16(nameLen))
	binary.LittleEndian.PutUint16(buf[30:32], uint16(extraLen))
	binary.LittleEndian.PutUint32(buf[38:42], l.externalAttrs)
	binary.LittleEndian.PutUint32(buf[42:46], uint32(min(l.offset, zipUint32Max)))
	copy(buf[46:], l.entry.ArchiveName)
	copy(buf[46+nameLen:], l.extTime)
	copy(buf[46+nameLen+len(l.extTime):], z64)
	return buf
}

// StreamPlannedZip writes a deterministic store-only ZIP matching plan.TotalSize byte-for-byte.
func (s *Store) StreamPlannedZip(w io.Writer, plan StoreZipPlan) error {
	if plan.TotalSize <= 0 {
		return nil
	}
	return s.StreamPlannedZipRange(w, plan, 0, plan.TotalSize-1)
}

// StreamPlannedZipRange writes the inclusive byte range [start, end] of a deterministic
// store-only ZIP matching StreamPlannedZip byte-for-byte, seeking past entries before start
// whenever the requested range does not touch the central directory.
func (s *Store) StreamPlannedZipRange(w io.Writer, plan StoreZipPlan, start, end int64) error {
	if plan.TotalSize <= 0 || start < 0 || end < start || end >= plan.TotalSize {
		return nil
	}
	bw := zipWriterBufPool.Get().(*bufio.Writer)
	bw.Reset(w)
	defer func() {
		bw.Reset(io.Discard)
		zipWriterBufPool.Put(bw)
	}()

	layouts, cdOffset, cdSize, usedZip64 := buildPlannedZipLayouts(plan.Entries)
	rStart := uint64(start)
	rEnd := uint64(end)
	needCentralDir := rEnd >= cdOffset
	crcs := make([]uint32, len(layouts))

	bufPtr := copyBufPool.Get().(*[]byte)
	defer copyBufPool.Put(bufPtr)
	copyBuf := *bufPtr

	for i, l := range layouts {
		if l.offset > rEnd && !needCentralDir {
			break
		}
		sz := uint64(0)
		if l.entry.Size > 0 {
			sz = uint64(l.entry.Size)
		}
		overlapLocal := rStart < l.dataStart && rEnd >= l.offset
		overlapData := sz > 0 && rStart < l.dataEnd && rEnd >= l.dataStart
		overlapDD := rStart < l.endOffset && rEnd >= l.dataEnd
		needCRC := needCentralDir || overlapDD

		if overlapLocal {
			if err := writeRangeSlice(bw, buildLocalHeaderBytes(l), l.offset, rStart, rEnd); err != nil {
				return err
			}
		}

		if overlapData || (needCRC && sz > 0) {
			f, err := s.openPlannedFile(l.entry.VaultRel)
			if err != nil {
				return err
			}
			hasher := crc32.NewIEEE()
			fileStart := uint64(0)
			fileEnd := sz // exclusive
			if overlapData {
				if rStart > l.dataStart {
					fileStart = rStart - l.dataStart
				}
				if rEnd+1 < l.dataEnd {
					fileEnd = rEnd + 1 - l.dataStart
				}
			}

			var readErr error
			if needCRC && fileStart > 0 && overlapData {
				// Need CRC of prefix bytes before fileStart when emitting data descriptor or central dir.
				if _, readErr = io.CopyBuffer(hasher, io.LimitReader(f, int64(fileStart)), copyBuf); readErr != nil {
					_ = f.Close()
					return readErr
				}
			} else if overlapData && fileStart > 0 {
				if _, readErr = f.Seek(int64(fileStart), io.SeekStart); readErr != nil {
					_ = f.Close()
					return readErr
				}
			}

			if overlapData {
				toSend := int64(fileEnd - fileStart)
				var dst io.Writer = bw
				if needCRC {
					dst = io.MultiWriter(bw, hasher)
				}
				if _, readErr = io.CopyBuffer(dst, io.LimitReader(f, toSend), copyBuf); readErr != nil {
					_ = f.Close()
					return readErr
				}
			}

			if needCRC {
				if !overlapData {
					if _, readErr = io.CopyBuffer(hasher, io.LimitReader(f, int64(sz)), copyBuf); readErr != nil {
						_ = f.Close()
						return readErr
					}
				} else if fileEnd < sz {
					if _, readErr = io.CopyBuffer(hasher, io.LimitReader(f, int64(sz-fileEnd)), copyBuf); readErr != nil {
						_ = f.Close()
						return readErr
					}
				}
				crcs[i] = hasher.Sum32()
			}
			_ = f.Close()
		}

		if overlapDD {
			if err := writeRangeSlice(bw, buildDataDescriptorBytes(crcs[i], sz), l.dataEnd, rStart, rEnd); err != nil {
				return err
			}
		}
	}

	if needCentralDir {
		curOff := cdOffset
		for i, l := range layouts {
			cdEntry := buildCentralDirEntryBytes(l, crcs[i])
			if err := writeRangeSlice(bw, cdEntry, curOff, rStart, rEnd); err != nil {
				return err
			}
			curOff += uint64(len(cdEntry))
		}
		records := uint64(len(layouts))
		if usedZip64 || records >= zipUint16Max || cdSize >= zipUint32Max || cdOffset >= zipUint32Max {
			var z64eocd [zip64EndLen + zip64LocLen]byte
			binary.LittleEndian.PutUint32(z64eocd[0:4], zip64EndSig)
			binary.LittleEndian.PutUint64(z64eocd[4:12], zip64EndLen-12)
			binary.LittleEndian.PutUint16(z64eocd[12:14], zipVersion45)
			binary.LittleEndian.PutUint16(z64eocd[14:16], zipVersion45)
			binary.LittleEndian.PutUint64(z64eocd[24:32], records)
			binary.LittleEndian.PutUint64(z64eocd[32:40], records)
			binary.LittleEndian.PutUint64(z64eocd[40:48], cdSize)
			binary.LittleEndian.PutUint64(z64eocd[48:56], cdOffset)
			binary.LittleEndian.PutUint32(z64eocd[56:60], zip64LocSig)
			binary.LittleEndian.PutUint64(z64eocd[64:72], curOff)
			binary.LittleEndian.PutUint32(z64eocd[72:76], 1)
			if err := writeRangeSlice(bw, z64eocd[:], curOff, rStart, rEnd); err != nil {
				return err
			}
			curOff += uint64(len(z64eocd))
		}
		var eocd [zipEndLen]byte
		binary.LittleEndian.PutUint32(eocd[0:4], zipEndSig)
		binary.LittleEndian.PutUint16(eocd[8:10], uint16(min(zipUint16Max, records)))
		binary.LittleEndian.PutUint16(eocd[10:12], uint16(min(zipUint16Max, records)))
		binary.LittleEndian.PutUint32(eocd[12:16], uint32(min(zipUint32Max, cdSize)))
		binary.LittleEndian.PutUint32(eocd[16:20], uint32(min(zipUint32Max, cdOffset)))
		if err := writeRangeSlice(bw, eocd[:], curOff, rStart, rEnd); err != nil {
			return err
		}
	}
	return bw.Flush()
}

// calcStoreZipSize mirrors archive/zip/writer.go framing for non-raw zip.Store entries.
func calcStoreZipSize(entries []StoreZipEntry) int64 {
	_, cdOffset, cdSize, usedZip64 := buildPlannedZipLayouts(entries)
	records := uint64(len(entries))
	total := cdOffset + cdSize
	if usedZip64 || records >= zipUint16Max || cdSize >= zipUint32Max || cdOffset >= zipUint32Max {
		total += zip64EndLen + zip64LocLen
	}
	total += zipEndLen
	return int64(total)
}
