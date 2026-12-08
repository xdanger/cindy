export type Katex = (typeof import('katex'))['default'];

let katexLoaded: Katex | null = null;
let katexLoading: Promise<Katex> | null = null;
const loadedListeners = new Set<(katex: Katex) => void>();

export const loadKatex = (): Promise<Katex> =>
  (katexLoading ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(
    ([mod]) => {
      const katex = mod.default;
      katexLoaded = katex;
      for (const listener of [...loadedListeners]) listener(katex);
      loadedListeners.clear();
      return katex;
    },
    (error: unknown) => {
      katexLoading = null;
      throw error;
    },
  ));

export const loadedKatex = (): Katex | null => katexLoaded;

export function onKatexLoaded(listener: (katex: Katex) => void): () => void {
  if (katexLoaded) {
    listener(katexLoaded);
    return () => {};
  }
  loadedListeners.add(listener);
  return () => {
    loadedListeners.delete(listener);
  };
}
