package share

import "time"

const (
	DefaultMaxCommittedRanges = 1024
	DefaultMaxInFlightRanges  = 64
	ShareDownloadLeaseTTL     = 5 * time.Minute
	MaxActiveDownloadLeases   = 10000
)

// ByteRange represents a validated closed byte interval [Start, End] within a file of size FileSize.
type ByteRange struct {
	Start    int64
	End      int64
	FileSize int64
}

type rangeOpReason string

const (
	rangeReasonNone           rangeOpReason = ""
	rangeReasonInvalid        rangeOpReason = "invalid"
	rangeReasonOverlap        rangeOpReason = "overlap"
	rangeReasonLimitExceeded  rangeOpReason = "limit_exceeded"
	rangeReasonInFlightLimit  rangeOpReason = "inflight_limit"
	rangeReasonCommittedLimit rangeOpReason = "committed_limit"
	rangeReasonNotFound       rangeOpReason = "not_found"
)

type rangeInterval [2]int64

// RangeGrant tracks coalesced committed byte intervals and active in-flight
// stream reservations for a single client download lease.
type RangeGrant struct {
	committedRanges []rangeInterval
	inFlight        map[uint64]rangeInterval
	expiresAt       int64
	fileSize        int64
	completed       bool
}

func newRangeGrant(expiresAt, fileSize int64) *RangeGrant {
	return &RangeGrant{
		inFlight:  make(map[uint64]rangeInterval),
		expiresAt: expiresAt,
		fileSize:  fileSize,
	}
}

func isValidInterval(start, end int64) bool {
	return start >= 0 && start <= end
}

func hasOverlappingInterval(intervals []rangeInterval, start, end int64) bool {
	if len(intervals) == 0 {
		return false
	}
	lo, hi := 0, len(intervals)
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if intervals[mid][1] < start {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	return lo < len(intervals) && intervals[lo][0] <= end
}

func hasOverlappingInFlight(inFlight map[uint64]rangeInterval, start, end int64) bool {
	for _, iv := range inFlight {
		if start <= iv[1] && end >= iv[0] {
			return true
		}
	}
	return false
}

// HasOverlap reports whether [start, end] overlaps committed or in-flight ranges.
func (g *RangeGrant) HasOverlap(start, end int64) bool {
	if g == nil {
		return false
	}
	if hasOverlappingInterval(g.committedRanges, start, end) {
		return true
	}
	return hasOverlappingInFlight(g.inFlight, start, end)
}

func wouldIncreaseIntervalCount(intervals []rangeInterval, start, end int64) bool {
	lo, hi := 0, len(intervals)
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if intervals[mid][1] < start-1 {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo < len(intervals) && intervals[lo][1]+1 == start {
		return false
	}
	if lo < len(intervals) && intervals[lo][0] == end+1 {
		return false
	}
	return true
}

func insertInterval(intervals *[]rangeInterval, start, end int64, maxIntervals int) (bool, rangeOpReason) {
	if !isValidInterval(start, end) {
		return false, rangeReasonInvalid
	}
	if maxIntervals <= 0 {
		maxIntervals = DefaultMaxCommittedRanges
	}
	ivs := *intervals

	lo, hi := 0, len(ivs)
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if ivs[mid][1] < start-1 {
			lo = mid + 1
		} else {
			hi = mid
		}
	}

	leftAdjacent := lo < len(ivs) && ivs[lo][1]+1 == start
	if leftAdjacent {
		nextIdx := lo + 1
		if nextIdx < len(ivs) {
			if ivs[nextIdx][0] <= end {
				return false, rangeReasonOverlap
			}
			if ivs[nextIdx][0] == end+1 {
				ivs[lo][1] = ivs[nextIdx][1]
				ivs = append(ivs[:nextIdx], ivs[nextIdx+1:]...)
				*intervals = ivs
				return true, rangeReasonNone
			}
		}
		ivs[lo][1] = end
		return true, rangeReasonNone
	}

	if lo < len(ivs) {
		if ivs[lo][0] <= end {
			return false, rangeReasonOverlap
		}
		if ivs[lo][0] == end+1 {
			ivs[lo][0] = start
			return true, rangeReasonNone
		}
	}

	if len(ivs) >= maxIntervals {
		return false, rangeReasonLimitExceeded
	}

	ivs = append(ivs, rangeInterval{})
	copy(ivs[lo+1:], ivs[lo:])
	ivs[lo] = rangeInterval{start, end}
	*intervals = ivs
	return true, rangeReasonNone
}

// ReserveInFlight reserves [start, end] under reservationID if non-overlapping and within caps.
func (g *RangeGrant) ReserveInFlight(reservationID uint64, start, end int64, maxCommitted, maxInFlight int) (bool, rangeOpReason) {
	if g == nil || !isValidInterval(start, end) {
		return false, rangeReasonInvalid
	}
	if maxCommitted <= 0 {
		maxCommitted = DefaultMaxCommittedRanges
	}
	if maxInFlight <= 0 {
		maxInFlight = DefaultMaxInFlightRanges
	}
	if g.HasOverlap(start, end) {
		return false, rangeReasonOverlap
	}
	if len(g.inFlight) >= maxInFlight {
		return false, rangeReasonInFlightLimit
	}
	if len(g.committedRanges)+len(g.inFlight) >= maxCommitted &&
		wouldIncreaseIntervalCount(g.committedRanges, start, end) {
		return false, rangeReasonCommittedLimit
	}
	g.inFlight[reservationID] = rangeInterval{start, end}
	return true, rangeReasonNone
}

// CommitInFlight moves a reserved in-flight interval into committedRanges with coalescing.
func (g *RangeGrant) CommitInFlight(reservationID uint64, maxCommitted int) (bool, rangeOpReason) {
	if g == nil {
		return false, rangeReasonNotFound
	}
	iv, ok := g.inFlight[reservationID]
	if !ok {
		return false, rangeReasonNotFound
	}
	delete(g.inFlight, reservationID)
	return insertInterval(&g.committedRanges, iv[0], iv[1], maxCommitted)
}

// ReleaseInFlight removes an in-flight reservation without modifying committedRanges.
func (g *RangeGrant) ReleaseInFlight(reservationID uint64) bool {
	if g == nil {
		return false
	}
	if _, ok := g.inFlight[reservationID]; !ok {
		return false
	}
	delete(g.inFlight, reservationID)
	return true
}

// IsFullFileCovered reports whether committedRanges forms a single contiguous interval [0, fileSize-1]
// with no remaining in-flight reservations.
func (g *RangeGrant) IsFullFileCovered() bool {
	if g == nil || g.fileSize <= 0 || len(g.inFlight) > 0 {
		return false
	}
	return len(g.committedRanges) == 1 &&
		g.committedRanges[0][0] == 0 &&
		g.committedRanges[0][1] == g.fileSize-1
}

// IsEmpty reports whether the grant has neither committed intervals nor in-flight reservations.
func (g *RangeGrant) IsEmpty() bool {
	if g == nil {
		return true
	}
	return len(g.committedRanges) == 0 && len(g.inFlight) == 0
}
