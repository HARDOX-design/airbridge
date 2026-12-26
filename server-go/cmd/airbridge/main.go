package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/httpapi"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func main() {
	cfg := config.Load()
	store, err := vault.Open(cfg.UploadsDir)
	if err != nil {
		log.Fatalf("failed to open vault directory %q: %v", cfg.UploadsDir, err)
	}
	defer store.Close()

	clipStore, err := clipimg.Open(cfg.DataDir)
	if err != nil {
		log.Fatalf("failed to open clipboard image store under %q: %v", cfg.DataDir, err)
	}
	defer clipStore.Close()

	uploadMgr, err := uploads.Open(cfg.DataDir)
	if err != nil {
		log.Fatalf("failed to open chunk upload store under %q: %v", cfg.DataDir, err)
	}
	defer uploadMgr.Close()

	st := state.New()
	sec := security.New()
	sh := share.New()
	if snap, ok, err := persist.Load(cfg.DataDir); err == nil && ok {
		st.Restore(snap.Clipboard, snap.Chat)
		sec.RestoreOffice(snap.OfficeSecurity, snap.ApprovedDevices, snap.TargetedFiles)
		sec.PruneExpiredTargeted(time.Now().UnixMilli())
	}
	hb := hub.New(st, clipStore)
	info := netinfo.Detect()
	api := httpapi.New(cfg, store, info, httpapi.Options{
		State:    st,
		Clips:    clipStore,
		Hub:      hb,
		Uploads:  uploadMgr,
		Security: sec,
		Shares:   sh,
	})

	cleanupCtx, stopCleanup := context.WithCancel(context.Background())
	defer stopCleanup()
	go func() {
		ticker := time.NewTicker(5 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-cleanupCtx.Done():
				return
			case now := <-ticker.C:
				if sec.PruneExpiredTargeted(now.UnixMilli()) > 0 {
					_ = persist.Save(cfg.DataDir, persist.Snapshot{
						OfficeSecurity:  sec.OfficeStatus(),
						ApprovedDevices: sec.ApprovedList(),
						TargetedFiles:   sec.TargetedSnapshot(),
						Clipboard:       st.ClipboardHistory(),
						Chat:            st.ChatHistoryFor(""),
					})
				}
				uploadMgr.ReapExpired(24 * time.Hour)
			}
		}
	}()

	addr := fmt.Sprintf("%s:%d", cfg.Host, cfg.Port)
	srv := &http.Server{
		Addr:              addr,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	fmt.Println("============================================================")
	fmt.Printf("   AirBridge (Go engine v%s) - Phase 4 Side-by-Side\n", cfg.Version)
	fmt.Println("============================================================")
	fmt.Printf("  Default (LAN IP):  http://%s:%d\n", info.PrimaryIP, cfg.Port)
	fmt.Printf("  Localhost:         http://localhost:%d\n", cfg.Port)
	fmt.Printf("  Save Directory:    %s\n", store.Dir())
	fmt.Printf("  Data Directory:    %s\n", cfg.DataDir)
	if cfg.PublicDir != "" {
		fmt.Printf("  Public Dir:        %s\n", cfg.PublicDir)
	}
	fmt.Println("============================================================")

	errCh := make(chan error, 1)
	go func() {
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			errCh <- err
		}
		close(errCh)
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case err := <-errCh:
		if err != nil {
			log.Fatalf("server error: %v", err)
		}
	case sig := <-sigCh:
		log.Printf("received %s, shutting down gracefully", sig)
		stopCleanup()
		_ = persist.Save(cfg.DataDir, persist.Snapshot{
			OfficeSecurity:  sec.OfficeStatus(),
			ApprovedDevices: sec.ApprovedList(),
			TargetedFiles:   sec.TargetedSnapshot(),
			Clipboard:       st.ClipboardHistory(),
			Chat:            st.ChatHistoryFor(""),
		})
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(ctx); err != nil {
			log.Printf("graceful shutdown error: %v", err)
		}
	}
}
