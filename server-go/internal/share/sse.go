package share

// SSEEvent represents a status broadcast pushed to connected /api/share/{token}/events clients.
type SSEEvent struct {
	Payload map[string]any
	Close   bool
}

type sseSub struct {
	linkID string
	ipKey  string
	ch     chan SSEEvent
	closed bool
}

// SubscribeSSE registers a live SSE listener for linkID and returns a channel of events
// plus an idempotent unsubscribe function that cleans up all subscriber tracking.
func (s *Store) SubscribeSSE(linkID, clientIP string) (<-chan SSEEvent, func(), error) {
	ipKey := normalizeIPForGrant(clientIP)
	if ipKey == "" {
		ipKey = "anon"
	}

	s.sseMu.Lock()
	defer s.sseMu.Unlock()

	linkSet := s.sseByLink[linkID]
	if s.sseTotalCount >= MaxSSETotal || len(linkSet) >= MaxSSEPerToken || s.sseCountByIP[ipKey] >= MaxSSEPerIP {
		return nil, nil, ErrTooManySSE
	}

	sub := &sseSub{
		linkID: linkID,
		ipKey:  ipKey,
		ch:     make(chan SSEEvent, 16),
	}
	if linkSet == nil {
		linkSet = make(map[*sseSub]struct{})
		s.sseByLink[linkID] = linkSet
	}
	linkSet[sub] = struct{}{}
	s.sseCountByIP[ipKey]++
	s.sseTotalCount++

	unsubscribe := func() {
		s.removeSSESub(sub)
	}
	return sub.ch, unsubscribe, nil
}

func (s *Store) removeSSESub(sub *sseSub) {
	if sub == nil {
		return
	}
	s.sseMu.Lock()
	defer s.sseMu.Unlock()
	if sub.closed {
		return
	}
	sub.closed = true
	close(sub.ch)

	if set := s.sseByLink[sub.linkID]; set != nil {
		delete(set, sub)
		if len(set) == 0 {
			delete(s.sseByLink, sub.linkID)
		}
	}
	if prev := s.sseCountByIP[sub.ipKey]; prev <= 1 {
		delete(s.sseCountByIP, sub.ipKey)
	} else {
		s.sseCountByIP[sub.ipKey] = prev - 1
	}
	if s.sseTotalCount > 0 {
		s.sseTotalCount--
	}
}

// NotifySSE pushes a status frame to all connected SSE clients for linkID.
// If closeAfter is true, each subscriber channel is closed after enqueueing the terminal frame.
func (s *Store) NotifySSE(linkID string, payload map[string]any, closeAfter bool) {
	s.sseMu.Lock()
	set := s.sseByLink[linkID]
	if len(set) == 0 {
		s.sseMu.Unlock()
		return
	}
	subs := make([]*sseSub, 0, len(set))
	for sub := range set {
		subs = append(subs, sub)
	}
	for _, sub := range subs {
		if sub.closed {
			continue
		}
		ev := SSEEvent{Payload: payload, Close: closeAfter}
		select {
		case sub.ch <- ev:
		default:
			// Drop oldest event if subscriber buffer is full so terminal/latest status is delivered.
			select {
			case <-sub.ch:
			default:
			}
			select {
			case sub.ch <- ev:
			default:
			}
		}
		if closeAfter {
			sub.closed = true
			close(sub.ch)
			delete(set, sub)
			if prev := s.sseCountByIP[sub.ipKey]; prev <= 1 {
				delete(s.sseCountByIP, sub.ipKey)
			} else {
				s.sseCountByIP[sub.ipKey] = prev - 1
			}
			if s.sseTotalCount > 0 {
				s.sseTotalCount--
			}
		}
	}
	if len(set) == 0 {
		delete(s.sseByLink, linkID)
	}
	s.sseMu.Unlock()
}

// CloseAllSSE terminates all active SSE subscriber streams (called on graceful shutdown).
func (s *Store) CloseAllSSE() {
	s.sseMu.Lock()
	defer s.sseMu.Unlock()
	for _, set := range s.sseByLink {
		for sub := range set {
			if !sub.closed {
				sub.closed = true
				close(sub.ch)
			}
		}
	}
	s.sseByLink = make(map[string]map[*sseSub]struct{})
	s.sseCountByIP = make(map[string]int)
	s.sseTotalCount = 0
}

// ActiveSSECount returns the number of currently connected SSE subscribers (useful for tests).
func (s *Store) ActiveSSECount() int {
	s.sseMu.Lock()
	defer s.sseMu.Unlock()
	return s.sseTotalCount
}
