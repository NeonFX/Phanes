import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Módulos legados do editor (ES modules servidos em /editor/js/*) NÃO são empacotados:
// `import ... from 'legacy:store'` vira `import ... from '/editor/js/store.js'` no bundle final,
// garantindo uma única instância de estado compartilhada entre o editor legado e o React.
function legacyModules(): Plugin {
  return {
    name: 'creative-studio-legacy-modules',
    enforce: 'pre',
    resolveId(id) {
      if (id.startsWith('legacy:')) return { id: `/editor/js/${id.slice('legacy:'.length)}.js`, external: true };
      return null;
    }
  };
}

// Grava o carimbo fonte ↔ bundle (ver scripts/build/ui-source-hash.js) depois de escrever o bundle.
function buildStamp(): Plugin {
  const { sourceHash, bundleHash } = createRequire(import.meta.url)('../scripts/build/ui-source-hash.js');
  const outDir = path.resolve(__dirname, '../web/editor/app');
  return {
    name: 'creative-studio-build-stamp',
    apply: 'build',
    closeBundle() {
      fs.writeFileSync(path.join(outDir, 'build-stamp.json'), JSON.stringify({ source: sourceHash(__dirname), bundle: bundleHash(outDir) }, null, 2) + '\n');
    }
  };
}

export default defineConfig({
  root: path.resolve(__dirname),
  base: '/editor/app/',
  plugins: [legacyModules(), react(), buildStamp()],
  // WebView2 (Chromium evergreen) — sem polyfills.
  build: {
    target: 'es2022',
    outDir: path.resolve(__dirname, '../web/editor/app'),
    emptyOutDir: true,
    sourcemap: false,
    cssCodeSplit: false,
    reportCompressedSize: false,
    rollupOptions: {
      input: path.resolve(__dirname, 'editor/main.tsx'),
      preserveEntrySignatures: 'exports-only',
      output: {
        format: 'es',
        entryFileNames: 'editor-app.js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: 'editor-app[extname]'
      }
    }
  }
});
