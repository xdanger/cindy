/**
 * Syntax colours for a file shown as source.
 *
 * The grammars are the ones VS Code uses (Shiki). Nothing here is loaded until a file is opened,
 * and each language arrives on its own the first time a file in it is. Colours are not baked in:
 * every token points at a `--nara-syn-*` variable, so the palette and light/dark follow the app.
 */
import type { HighlighterCore } from 'shiki/core';
import { extractFileExt } from './attachments';

/** Lines coloured in one step; the page is free to paint and scroll between steps. */
export const SOURCE_CHUNK_LINES = 200;
/** Past either limit the rest of the file stays plain: colouring it would cost more than it gives. */
const HIGHLIGHT_MAX_LINES = 12_000;
const HIGHLIGHT_MAX_CHARS = 600_000;
/** A longer line is machine-written (minified or data) and is left plain. */
const HIGHLIGHT_MAX_LINE_LENGTH = 2_000;

const THEME_NAME = 'nara';
const VARIABLE_PREFIX = '--nara-syn-';
const FOREGROUND = `var(${VARIABLE_PREFIX}foreground)`;

type GrammarLoader = () => Promise<unknown>;

/** One entry per language offered. Each import is its own file in the build. */
const GRAMMARS: Readonly<Record<string, GrammarLoader>> = {
  astro: () => import('shiki/langs/astro.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  bat: () => import('shiki/langs/bat.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  clojure: () => import('shiki/langs/clojure.mjs'),
  cmake: () => import('shiki/langs/cmake.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  dart: () => import('shiki/langs/dart.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  docker: () => import('shiki/langs/docker.mjs'),
  dotenv: () => import('shiki/langs/dotenv.mjs'),
  elixir: () => import('shiki/langs/elixir.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  groovy: () => import('shiki/langs/groovy.mjs'),
  haskell: () => import('shiki/langs/haskell.mjs'),
  hcl: () => import('shiki/langs/hcl.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  json5: () => import('shiki/langs/json5.mjs'),
  jsonc: () => import('shiki/langs/jsonc.mjs'),
  jsonl: () => import('shiki/langs/jsonl.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  latex: () => import('shiki/langs/latex.mjs'),
  less: () => import('shiki/langs/less.mjs'),
  log: () => import('shiki/langs/log.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
  make: () => import('shiki/langs/make.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  mdx: () => import('shiki/langs/mdx.mjs'),
  nginx: () => import('shiki/langs/nginx.mjs'),
  'objective-c': () => import('shiki/langs/objective-c.mjs'),
  perl: () => import('shiki/langs/perl.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  proto: () => import('shiki/langs/proto.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  r: () => import('shiki/langs/r.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  scala: () => import('shiki/langs/scala.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  svelte: () => import('shiki/langs/svelte.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  vue: () => import('shiki/langs/vue.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  zig: () => import('shiki/langs/zig.mjs'),
};

const LANGUAGE_BY_EXT: Readonly<Record<string, string>> = {
  '.astro': 'astro',
  '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash', '.fish': 'bash', '.ksh': 'bash',
  '.bat': 'bat', '.cmd': 'bat',
  '.c': 'c', '.h': 'c',
  '.clj': 'clojure', '.cljs': 'clojure', '.cljc': 'clojure', '.edn': 'clojure',
  '.cmake': 'cmake',
  '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp', '.hxx': 'cpp',
  '.cs': 'csharp',
  '.css': 'css',
  '.dart': 'dart',
  '.diff': 'diff', '.patch': 'diff',
  '.dockerfile': 'docker',
  '.env': 'dotenv', '.env.example': 'dotenv', '.env.local': 'dotenv', '.env.development': 'dotenv',
  '.env.production': 'dotenv',
  '.ex': 'elixir', '.exs': 'elixir',
  '.go': 'go',
  '.graphql': 'graphql', '.gql': 'graphql',
  '.groovy': 'groovy', '.gradle': 'groovy',
  '.hs': 'haskell',
  '.tf': 'hcl', '.tfvars': 'hcl', '.hcl': 'hcl',
  '.html': 'html', '.htm': 'html', '.xhtml': 'html',
  '.ini': 'ini', '.cfg': 'ini', '.conf': 'ini', '.properties': 'ini', '.editorconfig': 'ini',
  '.java': 'java',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.json': 'json', '.webmanifest': 'json', '.ipynb': 'json', '.map': 'json',
  '.json5': 'json5',
  '.jsonc': 'jsonc',
  '.jsonl': 'jsonl', '.ndjson': 'jsonl',
  '.jsx': 'jsx',
  '.kt': 'kotlin', '.kts': 'kotlin',
  '.tex': 'latex', '.sty': 'latex', '.cls': 'latex',
  '.less': 'less',
  '.log': 'log',
  '.lua': 'lua',
  '.mk': 'make',
  '.md': 'markdown', '.markdown': 'markdown',
  '.mdx': 'mdx',
  '.m': 'objective-c', '.mm': 'objective-c',
  '.pl': 'perl', '.pm': 'perl',
  '.php': 'php',
  '.ps1': 'powershell', '.psm1': 'powershell',
  '.proto': 'proto',
  '.py': 'python', '.pyi': 'python', '.pyw': 'python',
  '.r': 'r',
  '.rb': 'ruby', '.rake': 'ruby', '.gemspec': 'ruby',
  '.rs': 'rust',
  '.scala': 'scala', '.sc': 'scala',
  '.scss': 'scss',
  '.sql': 'sql',
  '.svelte': 'svelte',
  '.swift': 'swift',
  '.toml': 'toml',
  '.tsx': 'tsx',
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.vue': 'vue',
  '.xml': 'xml', '.svg': 'xml', '.plist': 'xml', '.xsd': 'xml', '.xsl': 'xml', '.csproj': 'xml',
  '.yaml': 'yaml', '.yml': 'yaml',
  '.zig': 'zig',
};

/** Files known by their whole name rather than an extension. */
const LANGUAGE_BY_NAME: Readonly<Record<string, string>> = {
  dockerfile: 'docker', containerfile: 'docker',
  makefile: 'make', gnumakefile: 'make',
  'cmakelists.txt': 'cmake',
  gemfile: 'ruby', rakefile: 'ruby', vagrantfile: 'ruby', podfile: 'ruby', brewfile: 'ruby',
  jenkinsfile: 'groovy',
  '.bashrc': 'bash', '.zshrc': 'bash', '.profile': 'bash', '.bash_profile': 'bash', '.zprofile': 'bash',
  '.gitconfig': 'ini', '.npmrc': 'ini',
  'tsconfig.json': 'jsonc', 'jsconfig.json': 'jsonc',
  'nginx.conf': 'nginx',
};

const LANGUAGE_BY_INTERPRETER: ReadonlyArray<[RegExp, string]> = [
  [/^(?:ba|z|k|da)?sh$/, 'bash'],
  [/^python[\d.]*$/, 'python'],
  [/^(?:node|deno|bun)$/, 'javascript'],
  [/^ruby$/, 'ruby'],
  [/^perl$/, 'perl'],
  [/^php$/, 'php'],
  [/^lua$/, 'lua'],
];

/** A table's own entry: a name such as `constructor` is not one. */
const own = <T,>(table: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;

/**
 * The language a file is coloured as: by its name, then its extension, then the interpreter its
 * first line names. Null when none is known, and the file is shown plain.
 */
export function languageForFile(fileName: string, text = ''): string | null {
  const lower = fileName.toLowerCase();
  const byName = own(LANGUAGE_BY_NAME, lower) ?? (lower.startsWith('dockerfile.') ? 'docker' : undefined);
  if (byName) return byName;
  const byExt = own(LANGUAGE_BY_EXT, extractFileExt(lower));
  if (byExt) return byExt;
  if (!text.startsWith('#!')) return null;
  const firstLine = text.slice(2, text.indexOf('\n') < 0 ? 200 : Math.min(text.indexOf('\n'), 200));
  const words = firstLine.trim().split(/\s+/);
  const command = words[0]?.split('/').pop() ?? '';
  // `#!/usr/bin/env -S node --flag` names the interpreter after `env` and its options.
  const interpreter = command === 'env' ? (words.slice(1).find((word) => !word.startsWith('-')) ?? '') : command;
  return LANGUAGE_BY_INTERPRETER.find(([pattern]) => pattern.test(interpreter))?.[1] ?? null;
}

/** Names people give a code block that are neither a grammar's name nor a file extension. */
const LANGUAGE_BY_FENCE_NAME: Readonly<Record<string, string>> = {
  shell: 'bash', shellscript: 'bash', console: 'bash',
  'c++': 'cpp', 'c#': 'csharp', objc: 'objective-c', objectivec: 'objective-c',
  golang: 'go', node: 'javascript', py3: 'python', python3: 'python',
  terraform: 'hcl', pwsh: 'powershell', ps: 'powershell', protobuf: 'proto',
  yml: 'yaml', htm: 'html', plist: 'xml',
};

/**
 * The language a Markdown code block is coloured as, from the name after its opening fence: a
 * grammar's own name, a common nickname, a file name or an extension. Null when none is known.
 */
export function languageForFence(name: string): string | null {
  const lower = /^[a-z0-9+#._-]+/.exec(name.trim().toLowerCase())?.[0];
  if (!lower) return null;
  if (own(GRAMMARS, lower)) return lower;
  // `index.ts` and `Dockerfile` read as file names; a bare `ts` or `.ts` as an extension.
  return (
    own(LANGUAGE_BY_FENCE_NAME, lower) ??
    languageForFile(lower) ??
    own(LANGUAGE_BY_EXT, lower.startsWith('.') ? lower : `.${lower}`) ??
    null
  );
}

/** A run of text in one colour. No colour means the text colour. */
export interface SourceToken {
  content: string;
  color?: string;
  italic?: boolean;
  bold?: boolean;
  underline?: boolean;
}

export type SourceLine = readonly SourceToken[];

let highlighterPromise: Promise<HighlighterCore> | null = null;

function loadHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    const created = Promise.all([import('shiki/core'), import('shiki/engine/javascript')]).then(
      ([core, engine]) =>
        core.createHighlighterCore({
          themes: [core.createCssVariablesTheme({ name: THEME_NAME, variablePrefix: VARIABLE_PREFIX, fontStyle: true })],
          langs: [],
          // The browser's own regular expressions: no WebAssembly to fetch, and a pattern they
          // cannot express colours less instead of failing the file.
          engine: engine.createJavaScriptRegexEngine({ forgiving: true }),
        }),
    );
    highlighterPromise = created;
    // A failed download is tried again by the next file opened.
    created.catch(() => {
      if (highlighterPromise === created) highlighterPromise = null;
    });
  }
  return highlighterPromise;
}

const loadedGrammars = new Map<string, Promise<void>>();

function loadGrammar(highlighter: HighlighterCore, lang: string): Promise<void> {
  let loaded = loadedGrammars.get(lang);
  if (!loaded) {
    const loader = GRAMMARS[lang];
    if (!loader) return Promise.reject(new Error(`No grammar for ${lang}`));
    loaded = highlighter.loadLanguage(loader() as Parameters<HighlighterCore['loadLanguage']>[0]);
    loadedGrammars.set(lang, loaded);
    loaded.catch(() => loadedGrammars.delete(lang));
  }
  return loaded;
}

function yieldToPage(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Colours `lines` a chunk at a time, in order, handing each finished chunk to `onChunk` and
 * letting the page paint in between. Stops quietly when aborted, when the file passes the size
 * limits, or when the language cannot be loaded: whatever was not reported stays plain.
 */
export async function highlightSource(opts: {
  lang: string;
  lines: readonly string[];
  signal: AbortSignal;
  onChunk: (chunkIndex: number, lines: SourceLine[]) => void;
}): Promise<void> {
  const { lang, lines, signal, onChunk } = opts;
  let highlighter: HighlighterCore;
  try {
    highlighter = await loadHighlighter();
    await loadGrammar(highlighter, lang);
  } catch {
    return;
  }
  let grammarState: ReturnType<HighlighterCore['getLastGrammarState']> | undefined;
  let chars = 0;
  const lineLimit = Math.min(lines.length, HIGHLIGHT_MAX_LINES);
  for (let start = 0; start < lineLimit; start += SOURCE_CHUNK_LINES) {
    if (signal.aborted) return;
    const chunk = lines.slice(start, start + SOURCE_CHUNK_LINES);
    const code = chunk.join('\n');
    chars += code.length;
    if (chars > HIGHLIGHT_MAX_CHARS) return;
    let result: ReturnType<HighlighterCore['codeToTokens']>;
    try {
      result = highlighter.codeToTokens(code, {
        lang,
        theme: THEME_NAME,
        grammarState,
        tokenizeMaxLineLength: HIGHLIGHT_MAX_LINE_LENGTH,
      });
    } catch {
      return;
    }
    grammarState = result.grammarState;
    // A chunk that did not come back line for line would shift every colour after it.
    if (result.tokens.length !== chunk.length) return;
    onChunk(
      start / SOURCE_CHUNK_LINES,
      result.tokens.map((line) =>
        line.map((token) => {
          const out: SourceToken = { content: token.content };
          if (token.color && token.color !== FOREGROUND) out.color = token.color;
          const style = token.fontStyle ?? 0;
          if (style & 1) out.italic = true;
          if (style & 2) out.bold = true;
          if (style & 4) out.underline = true;
          return out;
        }),
      ),
    );
    await yieldToPage();
  }
}
