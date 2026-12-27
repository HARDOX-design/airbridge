package main

import (
	"context"
	"crypto/tls"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/embedui"
	"github.com/ursishant/airbridge/server-go/internal/httpapi"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/tlscert"
	"github.com/ursishant/airbridge/server-go/internal/updater"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func main() {
	updater.CleanupOldBinary()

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
	embedded := embedui.FS()
	upd := updater.New(cfg.Version, embedded != nil)

	var tlsBundle *tlscert.Bundle
	var httpsListener net.Listener
	httpsPort := 0
	if !cfg.DisableTLS {
		bundle, tlsErr := tlscert.LoadOrCreate(cfg.DataDir, info.Hostname, info.AllIPs)
		if tlsErr != nil {
			log.Printf("warning: failed to prepare TLS certificate: %v (HTTPS disabled)", tlsErr)
		} else {
			httpsAddr := fmt.Sprintf("%s:%d", cfg.Host, cfg.HTTPSPort)
			ln, lnErr := tls.Listen("tcp", httpsAddr, &tls.Config{
				Certificates: []tls.Certificate{bundle.Cert},
				MinVersion:   tls.VersionTLS12,
			})
			if lnErr != nil {
				log.Printf("warning: failed to listen on HTTPS %s: %v (HTTPS disabled)", httpsAddr, lnErr)
			} else {
				tlsBundle = bundle
				httpsListener = ln
				if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
					httpsPort = tcpAddr.Port
				} else {
					httpsPort = cfg.HTTPSPort
				}
			}
		}
	}

	opts := httpapi.Options{
		State:     st,
		Clips:     clipStore,
		Hub:       hb,
		Uploads:   uploadMgr,
		Security:  sec,
		Shares:    sh,
		Updater:   upd,
		EmbedFS:   embedded,
		HTTPSPort: httpsPort,
	}
	if tlsBundle != nil {
		opts.TLSCertPEM = tlsBundle.CertPEM
		opts.TLSFingerprint = tlsBundle.Fingerprint
	}
	api := httpapi.New(cfg, store, info, opts)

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
						Chat:            st.AllChatHistory(),
					})
				}
				sec.PruneExpired()
				uploadMgr.ReapExpired(24 * time.Hour)
			}
		}
	}()

	if upd.Status().Enabled {
		go func() {
			timer := time.NewTimer(3 * time.Second)
			defer timer.Stop()
			select {
			case <-cleanupCtx.Done():
				return
			case <-timer.C:
				res := upd.CheckAndUpdate()
				if res.Status == "ready" {
					log.Printf("update downloaded: v%s (restart to apply)", res.DownloadedVersion)
				} else if res.Status == "error" && res.Error != "" {
					log.Printf("update check failed: %s", res.Error)
				}
			}
		}()
	}

	addr := fmt.Sprintf("%s:%d", cfg.Host, cfg.Port)
	srv := &http.Server{
		Addr:              addr,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	var httpsSrv *http.Server
	if httpsListener != nil {
		httpsSrv = &http.Server{
			Handler:           api.Handler(),
			ReadHeaderTimeout: 10 * time.Second,
			ErrorLog:          log.New(tlsNoiseFilter{out: os.Stderr}, "", log.LstdFlags),
		}
	}

	fmt.Println("============================================================")
	fmt.Printf("   AirBridge (Go engine v%s) - Phase 5 Side-by-Side\n", cfg.Version)
	fmt.Println("============================================================")
	fmt.Printf("  Default (LAN IP):  http://%s:%d\n", info.PrimaryIP, cfg.Port)
	fmt.Printf("  Localhost:         http://localhost:%d\n", cfg.Port)
	if httpsPort > 0 && tlsBundle != nil {
		fmt.Printf("  HTTPS (LAN IP):    https://%s:%d\n", info.PrimaryIP, httpsPort)
		fmt.Printf("  TLS Fingerprint:   %s\n", tlsBundle.Fingerprint)
	}
	fmt.Printf("  Save Directory:    %s\n", store.Dir())
	fmt.Printf("  Data Directory:    %s\n", cfg.DataDir)
	if cfg.PublicDir != "" {
		fmt.Printf("  Public Dir:        %s\n", cfg.PublicDir)
	} else if embedded != nil {
		fmt.Printf("  UI Bundle:         embedded\n")
	}
	fmt.Println("============================================================")

	errCh := make(chan error, 2)
	go func() {
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			errCh <- err
		}
	}()
	if httpsSrv != nil {
		go func() {
			if err := httpsSrv.Serve(httpsListener); err != nil && err != http.ErrServerClosed {
				log.Printf("HTTPS server error: %v", err)
			}
		}()
	}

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
			Chat:            st.AllChatHistory(),
		})
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if httpsSrv != nil {
			if err := httpsSrv.Shutdown(ctx); err != nil {
				log.Printf("HTTPS graceful shutdown error: %v", err)
			}
		}
		if err := srv.Shutdown(ctx); err != nil {
			log.Printf("graceful shutdown error: %v", err)
		}
	}
}

type tlsNoiseFilter struct {
	out *os.File
}

func (f tlsNoiseFilter) Write(p []byte) (int, error) {
	msg := string(p)
	// Suppress expected self-signed cert probe rejections from unpinned browsers.
	if strings.Contains(msg, "TLS handshake error") &&
		(strings.Contains(msg, "tls: unknown certificate") ||
			strings.Contains(msg, "tls: bad certificate") ||
			strings.Contains(msg, "tls: client offered only unsupported versions") ||
			strings.HasSuffix(strings.TrimSpace(msg), ": EOF")) {
		return len(p), nil
	}
	return f.out.Write(p)
}
