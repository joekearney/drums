import { copyFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

function copyIndexTo404(): Plugin {
  let outDir = 'dist';
  return {
    name: 'copy-index-to-404',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      const src = resolve(outDir, 'index.html');
      const dest = resolve(outDir, '404.html');
      if (existsSync(src)) {
        copyFileSync(src, dest);
      }
    },
  };
}

export default defineConfig({
  base: '/',
  plugins: [react(), copyIndexTo404()],
});
