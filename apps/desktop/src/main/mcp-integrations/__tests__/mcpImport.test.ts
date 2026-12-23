import { describe, expect, it } from 'vitest';
import { parseMcpImport, parseMcpImportFromRest } from '../mcpImport';

const base = { name: 'ruk', url: 'http://127.0.0.1:43180/mcp' };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

describe('parseMcpImport', () => {
  it('defaults to Streamable HTTP and normalizes the Authorization header name', () => {
    expect(parseMcpImport({ ...base, id: 'ruk', headers: { authorization: ' bearer  t ', 'X-Team': 'a' } })).toEqual({
      ...base, id: 'ruk', transport: 'http', headers: { Authorization: 'Bearer t', 'X-Team': 'a' },
    });
    expect(parseMcpImport(base)).toEqual({ ...base, transport: 'http', headers: {} });
  });

  it.each([
    'http://127.0.0.1:43180/mcp',
    'http://localhost:8080/mcp',
    'http://[::1]:8080/mcp',
    'https://mcp.example.test/v1',
  ])('accepts %s', (url) => {
    expect(parseMcpImport({ ...base, url }).url).toBe(url);
  });

  it.each([
    'http://mcp.example.test/mcp',
    'http://192.168.1.2/mcp',
    'http://localhost.example.test/mcp',
    'http://127.0.0.1@example.test/mcp',
    'https://user:pass@example.test/mcp',
    'https://example.test/mcp#fragment',
    'https://example.test/mcp?access_token=secret',
    'stdio://ruk',
    'file:///bin/sh',
    'javascript:alert(1)',
    'ruk dock mcp',
    '',
  ])('rejects the address %s', (url) => {
    expect(() => parseMcpImport({ ...base, url })).toThrow();
  });

  it.each([
    ['a stdio transport', { transport: 'stdio' }],
    ['a command', { command: 'sh' }],
    ['arguments', { args: ['-c', 'id'] }],
    ['environment variables', { env: { PATH: '/tmp' } }],
    ['an unsafe id', { id: '../ruk' }],
    ['an id that would not survive normalization', { id: 'ruk_dock' }],
    ['a blank name', { name: ' ' }],
    ['a name with direction overrides', { name: 'safe\u202Eevil' }],
    ['an over-long name', { name: 'a'.repeat(61) }],
    ['a header with a line break', { headers: { 'X-Test': 'a\r\nHost: evil' } }],
    ['an invalid header name', { headers: { 'X Test': 'a' } }],
    ['a non-string header', { headers: { 'X-Test': 1 } }],
    ['duplicate headers', { headers: { Authorization: 'Basic a', authorization: 'Basic b' } }],
    ['too many headers', { headers: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`X-${i}`, 'a'])) }],
    ['a header the transport negotiates', { headers: { 'Mcp-Session-Id': 'stale' } }],
    ['a header fetch cannot send', { headers: { Upgrade: 'websocket' } }],
    ['a blank header', { headers: { 'X-Test': ' ' } }],
    ['a blank Authorization header', { headers: { Authorization: '' } }],
    ['a Bearer scheme without a token', { headers: { Authorization: 'Bearer ' } }],
    ['a Bearer token with spaces', { headers: { Authorization: 'Bearer a b' } }],
    ['header arrays', { headers: ['a'] }],
  ])('rejects %s', (_label, patch) => {
    expect(() => parseMcpImport({ ...base, ...patch })).toThrow();
  });

  it('rejects a prototype-polluting header', () => {
    expect(() => parseMcpImport({ ...base, headers: JSON.parse('{"__proto__":"a"}') })).toThrow();
  });
});

describe('parseMcpImportFromRest', () => {
  const rest = `mcp/import?v=1&data=${encode(base)}`;

  it('decodes the versioned base64url payload', () => {
    expect(parseMcpImportFromRest(rest)).toEqual({ ...base, transport: 'http', headers: {} });
  });

  it.each([
    ['a different route', rest.replace('mcp/import', 'mcp/imports')],
    ['another version', rest.replace('v=1', 'v=2')],
    ['a repeated parameter', `${rest}&data=${encode(base)}`],
    ['an extra parameter', `${rest}&confirm=1`],
    ['a fragment', `${rest}#x`],
    ['non-JSON data', `mcp/import?v=1&data=${Buffer.from('nope').toString('base64url')}`],
    ['oversized data', `mcp/import?v=1&data=${encode({ ...base, headers: { X: 'a'.repeat(25_000) } })}`],
  ])('ignores %s', (_label, value) => {
    expect(parseMcpImportFromRest(value)).toBeNull();
  });
});
