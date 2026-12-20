import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  base: './',
  plugins: [react()],
  publicDir: false,
  build: {
    outDir: '../extension/assets',
    assetsDir: '',
    emptyOutDir: true,
    rolldownOptions: {
      input: 'src/main.tsx',
      output: {
        codeSplitting: false,
        entryFileNames: 'dashboard.js',
        assetFileNames: (asset) =>
          asset.names.some(name => name.endsWith('.css')) ? 'dashboard.css' : '[name]-[hash][extname]',
      },
    },
  },
})
