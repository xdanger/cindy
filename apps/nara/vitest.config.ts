import { createRequire } from 'node:module';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);
const reactDir = path.dirname(require.resolve('react/package.json'));
const reactDomDir = path.dirname(require.resolve('react-dom/package.json'));
const nodeMajor = Number.parseInt(process.versions.node, 10);
const defaultPool =
  (Number.isFinite(nodeMajor) && nodeMajor >= 24) ||
  process.platform === 'win32' ||
  'localStorage' in globalThis
    ? 'forks'
    : 'threads';

export default defineConfig({
  resolve: {
    dedupe: ['react', 'react-dom', 'prosemirror-model', 'prosemirror-state', 'prosemirror-view'],
    alias: {
      react: reactDir,
      'react-dom': reactDomDir,
    },
  },
  test: {
    pool: defaultPool,
    deps: {
      optimizer: {
        web: {
          enabled: true,
          include: [
            '@tiptap/react',
            'lucide-react',
            'use-sync-external-store/shim/index.js',
            'use-sync-external-store/shim/with-selector.js',
          ],
          exclude: [
            '@tiptap/core',
            '@tiptap/pm',
            'prosemirror-model',
            'prosemirror-state',
            'prosemirror-transform',
            'prosemirror-view',
          ],
        },
      },
    },
    include: ['worker/**/*.test.ts', 'scripts/**/*.test.ts', 'web/src/**/*.test.ts', 'web/src/**/*.test.tsx'],
    exclude: ['dist/**', 'node_modules/**'],
  },
});
