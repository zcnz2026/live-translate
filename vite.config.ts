import { defineConfig } from 'vite';

export default defineConfig({
  // Relative base ensures seamless deployment on both GitHub Pages (/live-translate/)
  // and Cloudflare Pages / custom domains (/) without rebuilding.
  base: './',
  build: {
    target: 'esnext',
    outDir: 'dist',
    rollupOptions: {
      output: {
        manualChunks: {
          genai: ['@google/genai'],
          peerjs: ['peerjs'],
        },
      },
    },
  },
});
