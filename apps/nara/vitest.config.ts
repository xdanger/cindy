import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);
const naraDir = path.dirname(fileURLToPath(import.meta.url));
const reactDir = path.dirname(require.resolve('react/package.json'));
const reactDomDir = path.dirname(require.resolve('react-dom/package.json'));

function skipUnusedDemoRuntimeInTestsPlugin(): Plugin {
  const apiFile = path.resolve(naraDir, 'web/src/api.ts');
  const shellFile = path.resolve(naraDir, 'web/src/shell.ts');
  const demoRuntimeFile = path.resolve(naraDir, 'web/src/dev/demoRuntime.ts');
  const VIRTUAL_DEMO_STUB = '\0nara-test-demo-stub';

  return {
    name: 'nara-test-skip-unused-demo-runtime',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || !source.includes('demoRuntime')) return null;
      const cleanImporter = path.resolve(importer.split('?')[0] ?? importer);
      if (cleanImporter !== apiFile && cleanImporter !== shellFile) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      const cleanId = path.resolve(resolved.id.split('?')[0] ?? resolved.id);
      if (cleanId === demoRuntimeFile) {
        return VIRTUAL_DEMO_STUB;
      }
      return null;
    },
    load(id) {
      if (id !== VIRTUAL_DEMO_STUB) return null;
      return [
        'export const parseDemoScenario = (search) => {',
        '  const raw = new URLSearchParams(search).get("demo")?.trim().toLowerCase();',
        '  if (!raw || raw === "0" || raw === "false" || raw === "off") return null;',
        '  throw new Error("api.ts/shell.ts demoRuntime stub active in Vitest; import ./dev/demoRuntime directly");',
        '};',
        'export const createDemoRuntime = () => {',
        '  throw new Error("api.ts/shell.ts demoRuntime stub active in Vitest; import ./dev/demoRuntime directly");',
        '};',
      ].join('\n');
    },
  };
}

export default defineConfig({
  plugins: [skipUnusedDemoRuntimeInTestsPlugin()],
  resolve: {
    dedupe: ['react', 'react-dom', 'prosemirror-model', 'prosemirror-state', 'prosemirror-view'],
    alias: {
      react: reactDir,
      'react-dom': reactDomDir,
    },
  },
  test: {
    setupFiles: ['./vitest.setup.ts'],
    poolOptions: {
      forks: { execArgv: ['--no-experimental-webstorage'] },
    },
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
