import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  publicDir: false,
  build: {
    outDir: '../extension/assets',
    emptyOutDir: true,
    rolldownOptions: {
      input: 'src/main.tsx',
      output: {
        inlineDynamicImports: true,
        entryFileNames: 'dashboard.js',
        assetFileNames: (asset) =>
          asset.names.some(name => name.endsWith('.css')) ? 'dashboard.css' : '[name]-[hash][extname]',
      },
    },
  },
})
