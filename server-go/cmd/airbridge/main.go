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

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/httpapi"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func main() {
	cfg := config.Load()
	store, err := vault.Open(cfg.UploadsDir)
	if err != nil {
		log.Fatalf("failed to open vault directory %q: %v", cfg.UploadsDir, err)
	}
	defer store.Close()

	info := netinfo.Detect()
	api := httpapi.New(cfg, store, info)

	addr := fmt.Sprintf("%s:%d", cfg.Host, cfg.Port)
	srv := &http.Server{
		Addr:              addr,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	fmt.Println("============================================================")
	fmt.Printf("   AirBridge (Go engine v%s) - Phase 1 Side-by-Side\n", cfg.Version)
	fmt.Println("============================================================")
	fmt.Printf("  Default (LAN IP):  http://%s:%d\n", info.PrimaryIP, cfg.Port)
	fmt.Printf("  Localhost:         http://localhost:%d\n", cfg.Port)
	fmt.Printf("  Save Directory:    %s\n", store.Dir())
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
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(ctx); err != nil {
			log.Printf("graceful shutdown error: %v", err)
		}
	}
}
