import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const viteCacheDir = process.env.VITE_CACHE_DIR?.trim() || undefined

// https://vite.dev/config/
export default defineConfig({
  ...(viteCacheDir ? { cacheDir: viteCacheDir } : {}),
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:5050',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:5050',
        ws: true,
      },
    },
  },
  build: {
    outDir: '../server/public',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-react', test: /node_modules\/(react|react-dom|scheduler)\// },
            { name: 'vendor-icons', test: /node_modules\/lucide-react/ },
            { name: 'vendor-qr', test: /node_modules\/(qrcode|qrcode\.react)/ },
          ],
        },
      },
    },
  },
})
