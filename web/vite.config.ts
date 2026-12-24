import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  base: '/app/',
  plugins: [react(), tailwindcss(), {
    name: 'mandateguard-build-commit',
    transformIndexHtml(html) {
      const commit = process.env.RENDER_GIT_COMMIT;
      const value = typeof commit === 'string' && /^[a-f0-9]{40}$/i.test(commit) ? commit : 'unknown';
      return html.replace('</head>', `    <meta name="mandateguard-commit" content="${value}" />\n  </head>`);
    },
  }],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: {
    proxy: {
      '/api': { target: 'http://localhost:3000', changeOrigin: true },
      '/demo-store': { target: 'http://localhost:3000', changeOrigin: true },
      '/attacks': { target: 'http://localhost:3000', changeOrigin: true },
    },
  },
  build: { outDir: '../public/app', emptyOutDir: true },
});
