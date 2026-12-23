const MAX_URL_LENGTH = 32 * 1024;
const MAX_JSON_LENGTH = 24 * 1024;

function decodeBase64Url(value: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('data is not valid base64url');
  const bytes = Buffer.from(value, 'base64url');
  const canonical = bytes.toString('base64url');
  if (canonical !== value.replace(/=+$/, '')) throw new Error('data is not canonical base64url');
  const decoded = bytes.toString('utf8');
  if (Buffer.from(decoded, 'utf8').compare(bytes) !== 0) throw new Error('data is not valid UTF-8');
  if (bytes.length === 0 || bytes.length > MAX_JSON_LENGTH)
    throw new Error('decoded data exceeds the size limit');
  return decoded;
}

export function parseImportDeepLink<T>(
  rest: string,
  route: 'provider/import' | 'mcp/import',
  parse: (payload: unknown) => T,
): T | null {
  if (rest.length > MAX_URL_LENGTH || rest.includes('#')) return null;
  const queryIndex = rest.indexOf('?');
  if (queryIndex < 0 || rest.slice(0, queryIndex) !== route) return null;
  const params = new URLSearchParams(rest.slice(queryIndex + 1));
  if ([...params.keys()].some((key) => key !== 'v' && key !== 'data')) return null;
  if (
    params.getAll('v').length !== 1 ||
    params.getAll('data').length !== 1 ||
    params.get('v') !== '1'
  )
    return null;
  const encoded = params.get('data');
  if (!encoded) return null;
  try {
    return parse(JSON.parse(decodeBase64Url(encoded)));
  } catch {
    return null;
  }
}
