import { createRequire } from 'node:module';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);
const reactDir = path.dirname(require.resolve('react/package.json'));
const reactDomDir = path.dirname(require.resolve('react-dom/package.json'));

export default defineConfig({
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      react: reactDir,
      'react-dom': reactDomDir,
    },
  },
  test: {
    deps: {
      optimizer: {
        web: {
          enabled: true,
          include: [
            '@tiptap/react',
            'use-sync-external-store/shim/index.js',
            'use-sync-external-store/shim/with-selector.js',
          ],
        },
      },
    },
    include: ['server/**/*.test.ts', 'worker/**/*.test.ts', 'scripts/**/*.test.ts', 'web/src/**/*.test.ts', 'web/src/**/*.test.tsx'],
    exclude: ['dist/**', 'node_modules/**'],
  },
});
