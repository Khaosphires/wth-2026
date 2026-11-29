import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The server allows browser origins on localhost / 127.0.0.1 only, so the dev server stays on localhost.
export default defineConfig({
  plugins: [react()],
  server: { host: 'localhost', port: 5173, strictPort: false },
  preview: { host: 'localhost', port: 4173 },
  build: { target: 'es2022', sourcemap: true },
});
