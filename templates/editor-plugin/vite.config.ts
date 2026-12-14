import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const page = (name: string): string => fileURLToPath(new URL(name, import.meta.url));

// The panel pages are served from the plugin root through `pi-plugin://`, so
// every asset URL must stay relative.
export default defineConfig({
  base: './',
  build: {
    outDir: 'ui',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      // One page per contributed panel: the editor and the 改动 review surface.
      input: { main: page('index.html'), changes: page('changes.html') },
    },
  },
});
