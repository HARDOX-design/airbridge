import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const cacheDir = process.env.VITE_CACHE_DIR?.trim()

// https://vite.dev/config/
export default defineConfig({
  ...(cacheDir ? { cacheDir } : {}),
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
            {
              name: 'uploadPreflight',
              test: /src\/utils\/(uploadPreflight|uploadMetadata)\.ts$/,
              includeDependenciesRecursively: false,
            },
            {
              name: 'RoomDirectoryCard',
              test: /src\/components\/RoomDirectoryCard\.tsx$/,
              includeDependenciesRecursively: false,
            },
          ],
        },
      },
    },
  },
})
