import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import { resolve } from 'node:path';

const workspace = ['@bonnie/browser-core', '@bonnie/platform', '@bonnie/vault'];

export default defineConfig({
  main: {
    build: {
      externalizeDeps: { exclude: workspace },
      rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts') } },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        input: {
          ui: resolve(__dirname, 'src/preload/ui.ts'),
          page: resolve(__dirname, 'src/preload/page.ts'),
          'popup-bar': resolve(__dirname, 'src/preload/popup-bar.ts'),
        },
        output: { format: 'cjs', entryFileNames: '[name].js' },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [
      react(),
      {
        // The development server needs its own address in connect-src; a build does not.
        name: 'bonnie-production-csp',
        apply: 'build',
        transformIndexHtml: (html: string) => html.replace(" ws://localhost:* http://localhost:*", ''),
      },
    ],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          pages: resolve(__dirname, 'src/renderer/pages.html'),
          popup: resolve(__dirname, 'src/renderer/popup.html'),
        },
      },
    },
  },
});