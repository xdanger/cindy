export type Katex = (typeof import('katex'))['default'];

let katexLoaded: Katex | null = null;
let katexLoading: Promise<Katex> | null = null;

export const loadKatex = (): Promise<Katex> =>
  (katexLoading ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(
    ([mod]) => (katexLoaded = mod.default),
    (error: unknown) => {
      katexLoading = null;
      throw error;
    },
  ));

export const loadedKatex = (): Katex | null => katexLoaded;
