import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  build: {
    outDir: 'dist/ui', emptyOutDir: true, cssCodeSplit: false,
    lib: { entry: 'ui/main.tsx', formats: ['es'], fileName: () => 'dashboard.js' },
    rollupOptions: { output: { codeSplitting: false, assetFileNames: asset => asset.names?.some(name => name.endsWith('.css')) ? 'dashboard.css' : '[name][extname]' } },
  },
});
