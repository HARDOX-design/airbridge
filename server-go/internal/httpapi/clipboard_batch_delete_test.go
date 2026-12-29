package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/state"
)

func TestClipboardDeleteBatchAuthValidationAndSingleBroadcast(t *testing.T) {
	srv := newPhase2TestServer(t)
	hostTok := fetchHostToken(t, srv.URL)

	// Connect an observer WS client to verify clipboard_delete_batch broadcast.
	obsWS := dialTestWS(t, srv.URL, "id=obs_batch&name=Observer&simulatePeer=1")
	defer obsWS.conn.Close()
	obsWS.waitForType(t, "init")

	// Register two distinct verified peer device tokens.
	_, aliceTok, _ := bootstrapPeerIdentity(t, srv.URL)
	_, bobTok, _ := bootstrapPeerIdentity(t, srv.URL)

	addPeerClip := func(text, tok string) state.ClipboardItem {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard", strings.NewReader(fmt.Sprintf(`{"text":%q,"from":"Peer"}`, text)))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-AirBridge-Simulated-Peer", "1")
		req.Header.Set("X-AirBridge-Device-Token", tok)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusCreated {
			t.Fatalf("expected 201 adding clip, got %d", res.StatusCode)
		}
		var out struct {
			Item state.ClipboardItem `json:"item"`
		}
		_ = json.NewDecoder(res.Body).Decode(&out)
		return out.Item
	}

	a1 := addPeerClip("alice clip 1", aliceTok)
	a2 := addPeerClip("alice clip 2", aliceTok)
	b1 := addPeerClip("bob clip 1", bobTok)
	bKeep := addPeerClip("bob clip keep", bobTok)

	// Also add an image clip owned by host to verify image cleanup on batch delete.
	pngBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 'I', 'H', 'D', 'R'}
	imgReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard/image", bytes.NewReader(pngBytes))
	imgReq.Header.Set("Content-Type", "image/png")
	imgReq.Header.Set("X-Clipboard-Filename", "batch.png")
	imgRes, err := http.DefaultClient.Do(imgReq)
	if err != nil {
		t.Fatal(err)
	}
	var imgOut struct {
		Item state.ClipboardItem `json:"item"`
	}
	_ = json.NewDecoder(imgRes.Body).Decode(&imgOut)
	imgRes.Body.Close()
	if imgRes.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 adding image clip, got %d", imgRes.StatusCode)
	}

	// 1. Validation: empty array returns 400.
	emptyRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/clipboard/delete-batch", hostTok, `{"ids":[]}`)
	emptyRes.Body.Close()
	if emptyRes.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty ids, got %d", emptyRes.StatusCode)
	}

	// 2. Content-Type check: non-JSON rejected with 415.
	badCTReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard/delete-batch", strings.NewReader(`{"ids":["x"]}`))
	badCTReq.Header.Set("Content-Type", "text/plain")
	badCTReq.Header.Set("X-AirBridge-Host-Token", hostTok)
	badCTRes, _ := http.DefaultClient.Do(badCTReq)
	badCTRes.Body.Close()
	if badCTRes.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for text/plain, got %d", badCTRes.StatusCode)
	}

	// 3. Fail-closed 403 when peer includes another peer's item.
	mixedReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard/delete-batch", strings.NewReader(fmt.Sprintf(`{"ids":[%q,%q]}`, a1.ID, b1.ID)))
	mixedReq.Header.Set("Content-Type", "application/json")
	mixedReq.Header.Set("X-AirBridge-Simulated-Peer", "1")
	mixedReq.Header.Set("X-AirBridge-Device-Token", aliceTok)
	mixedRes, err := http.DefaultClient.Do(mixedReq)
	if err != nil {
		t.Fatal(err)
	}
	var mixedOut struct {
		ForbiddenIDs []string `json:"forbiddenIds"`
	}
	_ = json.NewDecoder(mixedRes.Body).Decode(&mixedOut)
	mixedRes.Body.Close()
	if mixedRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for mixed unauthorized batch, got %d", mixedRes.StatusCode)
	}
	if len(mixedOut.ForbiddenIDs) != 1 || mixedOut.ForbiddenIDs[0] != b1.ID {
		t.Fatalf("unexpected forbiddenIds: %+v", mixedOut.ForbiddenIDs)
	}

	// 4. Loopback request WITHOUT host token cannot delete another peer's item (403).
	noTokReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard/delete-batch", strings.NewReader(fmt.Sprintf(`{"ids":[%q]}`, b1.ID)))
	noTokReq.Header.Set("Content-Type", "application/json")
	noTokRes, _ := http.DefaultClient.Do(noTokReq)
	noTokRes.Body.Close()
	if noTokRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without host token, got %d", noTokRes.StatusCode)
	}

	// 5. Original sender can batch-delete their own clips (with dedup and partial notFound).
	peerBatchReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard/delete-batch", strings.NewReader(fmt.Sprintf(`{"ids":[%q,%q,%q,"clip_missing"]}`, a1.ID, a2.ID, a1.ID)))
	peerBatchReq.Header.Set("Content-Type", "application/json")
	peerBatchReq.Header.Set("X-AirBridge-Simulated-Peer", "1")
	peerBatchReq.Header.Set("X-AirBridge-Device-Token", aliceTok)
	peerBatchRes, err := http.DefaultClient.Do(peerBatchReq)
	if err != nil {
		t.Fatal(err)
	}
	var peerBatchOut struct {
		Success     bool     `json:"success"`
		DeletedIDs  []string `json:"deletedIds"`
		NotFoundIDs []string `json:"notFoundIds"`
	}
	_ = json.NewDecoder(peerBatchRes.Body).Decode(&peerBatchOut)
	peerBatchRes.Body.Close()
	if peerBatchRes.StatusCode != http.StatusOK || !peerBatchOut.Success {
		t.Fatalf("expected 200 for owner batch delete, got %d %+v", peerBatchRes.StatusCode, peerBatchOut)
	}
	if len(peerBatchOut.DeletedIDs) != 2 || len(peerBatchOut.NotFoundIDs) != 1 || peerBatchOut.NotFoundIDs[0] != "clip_missing" {
		t.Fatalf("unexpected peer batch result: %+v", peerBatchOut)
	}

	// Observer receives a single clipboard_delete_batch event containing both IDs.
	wsEvt := obsWS.waitForType(t, "clipboard_delete_batch")
	rawIDs, ok := wsEvt["ids"].([]any)
	if !ok || len(rawIDs) != 2 {
		t.Fatalf("unexpected clipboard_delete_batch WS event: %+v", wsEvt)
	}

	// 6. Host with host token can batch-delete Bob's clip and image clip in one request.
	hostBatchRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/clipboard/delete-batch", hostTok, fmt.Sprintf(`{"ids":[%q,%q]}`, b1.ID, imgOut.Item.ID))
	var hostBatchOut struct {
		Success    bool     `json:"success"`
		DeletedIDs []string `json:"deletedIds"`
	}
	_ = json.NewDecoder(hostBatchRes.Body).Decode(&hostBatchOut)
	hostBatchRes.Body.Close()
	if hostBatchRes.StatusCode != http.StatusOK || len(hostBatchOut.DeletedIDs) != 2 {
		t.Fatalf("expected 200 host batch delete, got %d %+v", hostBatchRes.StatusCode, hostBatchOut)
	}

	hostEvt := obsWS.waitForType(t, "clipboard_delete_batch")
	hostRawIDs, ok := hostEvt["ids"].([]any)
	if !ok || len(hostRawIDs) != 2 {
		t.Fatalf("unexpected host clipboard_delete_batch WS event: %+v", hostEvt)
	}

	// Verify image file was pruned.
	afterImg, _ := http.Get(srv.URL + imgOut.Item.ImageURL)
	afterImg.Body.Close()
	if afterImg.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after batch deleting image clip, got %d", afterImg.StatusCode)
	}

	// 7. All-missing batch returns 404.
	missingRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/clipboard/delete-batch", hostTok, fmt.Sprintf(`{"ids":[%q,%q]}`, a1.ID, b1.ID))
	missingRes.Body.Close()
	if missingRes.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 when all ids are missing, got %d", missingRes.StatusCode)
	}

	// 8. Verify only bKeep remains in clipboard history.
	listRes, err := http.Get(srv.URL + "/api/clipboard")
	if err != nil {
		t.Fatal(err)
	}
	var listOut struct {
		Items []state.ClipboardItem `json:"items"`
	}
	_ = json.NewDecoder(listRes.Body).Decode(&listOut)
	listRes.Body.Close()
	if len(listOut.Items) != 1 || listOut.Items[0].ID != bKeep.ID {
		t.Fatalf("expected only %s to remain, got %+v", bKeep.ID, listOut.Items)
	}
}
