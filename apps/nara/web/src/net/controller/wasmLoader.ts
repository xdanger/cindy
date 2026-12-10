let compiledCorePromise: Promise<WebAssembly.Module> | null = null;

export function getCoreWasmUrl(): string {
  try {
    if (typeof __NARA_CORE_WASM_URL__ === 'string' && __NARA_CORE_WASM_URL__.trim()) {
      return __NARA_CORE_WASM_URL__.trim();
    }
  } catch {
    return '/core.wasm';
  }
  return '/core.wasm';
}

function isHtmlSpaFallbackResponse(response: Response): boolean {
  const contentType = response.headers?.get?.('content-type')?.toLowerCase() ?? '';
  return contentType.includes('text/html');
}

function hasWasmMagicHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d
  );
}

async function compileWasmFromUrl(url: string): Promise<WebAssembly.Module> {
  const response = await fetch(url, { credentials: 'same-origin' });
  if (!response.ok || isHtmlSpaFallbackResponse(response)) {
    throw new Error(`Failed to fetch ${url} (${response.status})`);
  }
  if (typeof WebAssembly.compileStreaming === 'function') {
    try {
      return await WebAssembly.compileStreaming(response.clone());
    } catch {
      const fallbackBytes = new Uint8Array(await response.arrayBuffer());
      if (!hasWasmMagicHeader(fallbackBytes)) {
        throw new Error(`Invalid WASM payload from ${url}`);
      }
      return WebAssembly.compile(fallbackBytes);
    }
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!hasWasmMagicHeader(bytes)) {
    throw new Error(`Invalid WASM payload from ${url}`);
  }
  return WebAssembly.compile(bytes);
}

export async function loadCoreWasmModule(): Promise<WebAssembly.Module> {
  if (!compiledCorePromise) {
    compiledCorePromise = (async () => {
      const primaryUrl = getCoreWasmUrl();
      try {
        return await compileWasmFromUrl(primaryUrl);
      } catch (primaryError) {
        if (primaryUrl === '/core.wasm') {
          throw primaryError;
        }
        return await compileWasmFromUrl('/core.wasm');
      }
    })().catch((error) => {
      compiledCorePromise = null;
      throw error;
    });
  }
  return compiledCorePromise;
}

export function preloadCoreWasmModule(): Promise<void> | null {
  if (typeof fetch !== 'function' || typeof WebAssembly === 'undefined') {
    return null;
  }
  return loadCoreWasmModule().then(
    () => undefined,
    () => undefined,
  );
}
