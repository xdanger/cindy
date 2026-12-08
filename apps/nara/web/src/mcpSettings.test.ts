import { describe, expect, it } from 'vitest';
import { createDemoMcpManagement } from './dev/demoMcpManagement';
import {
  DEVICE_MANAGE_INVALID,
  DEVICE_MANAGE_UNSUPPORTED,
  MCP_OPERATION_FAILED,
  MCP_SERVER_GONE,
  createMcpSettingsClient,
  mcpNameFromUrl,
  mcpTransportFromUrl,
  normalizeMcpUrl,
  parseDeviceManageReply,
  type DeviceManage,
  type DeviceManageCommand,
} from './mcpSettings';

const instant = { sleep: async () => {} };

function recordingHost(latencyMs = 0) {
  const host = createDemoMcpManagement(latencyMs);
  const commands: DeviceManageCommand[] = [];
  const manage: DeviceManage = (deviceId, command) => {
    commands.push(command);
    return host(deviceId, command);
  };
  return { manage, commands };
}

describe('parseDeviceManageReply', () => {
  it('reads a page of items with their actions', () => {
    const result = parseDeviceManageReply({
      ok: true,
      management: {
        kind: 'page',
        section: 'mcp',
        nextOffset: 8,
        items: [
          {
            id: 'mcp:a',
            label: 'A',
            status: 'available',
            actions: [
              {
                id: 'ticket',
                label: 'management.actions.edit',
                intent: 'edit',
                expiresAt: 1,
                fields: [{ name: 'url', label: 'x', kind: 'text', required: false, maxLength: 512, value: 'https://a.dev/mcp' }],
              },
            ],
          },
        ],
      },
    });
    expect(result).toEqual({
      kind: 'page',
      nextOffset: 8,
      items: [
        {
          id: 'mcp:a',
          label: 'A',
          actions: [{ id: 'ticket', label: 'management.actions.edit', fields: [{ name: 'url', value: 'https://a.dev/mcp' }] }],
        },
      ],
    });
  });

  it('maps a device without management to unsupported and keeps other refusals', () => {
    expect(() => parseDeviceManageReply({ ok: false, code: 'MANAGEMENT_UNAVAILABLE' })).toThrow(DEVICE_MANAGE_UNSUPPORTED);
    expect(() => parseDeviceManageReply({ ok: false, code: 'UNSUPPORTED_CAPABILITY' })).toThrow(DEVICE_MANAGE_UNSUPPORTED);
    expect(() => parseDeviceManageReply({ ok: false, code: 'MANAGEMENT_BUSY' })).toThrow('MANAGEMENT_BUSY');
    expect(() => parseDeviceManageReply({ ok: true, management: { kind: 'page' } })).toThrow(DEVICE_MANAGE_INVALID);
    expect(() => parseDeviceManageReply(null)).toThrow(DEVICE_MANAGE_INVALID);
  });
});

describe('MCP URL helpers', () => {
  it('accepts http(s) addresses and adds a missing scheme', () => {
    expect(normalizeMcpUrl(' mcp.linear.app/mcp ')).toBe('https://mcp.linear.app/mcp');
    expect(normalizeMcpUrl('http://localhost:8080/sse')).toBe('http://localhost:8080/sse');
  });

  it('rejects addresses the device would refuse', () => {
    expect(normalizeMcpUrl('')).toBeNull();
    expect(normalizeMcpUrl('ftp://example.com')).toBeNull();
    expect(normalizeMcpUrl('https://user:pw@example.com/mcp')).toBeNull();
    expect(normalizeMcpUrl('https://example.com/mcp#frag')).toBeNull();
    expect(normalizeMcpUrl('linear')).toBeNull();
  });

  it('names a server after the meaningful part of its host', () => {
    expect(mcpNameFromUrl('https://mcp.linear.app/mcp')).toBe('Linear');
    expect(mcpNameFromUrl('https://api.githubcopilot.com/mcp/')).toBe('Githubcopilot');
    expect(mcpNameFromUrl('http://localhost:8080/sse')).toBe('localhost');
    expect(mcpNameFromUrl('http://192.168.1.4/mcp')).toBe('192.168.1.4');
  });

  it('picks SSE only for an /sse endpoint', () => {
    expect(mcpTransportFromUrl('https://mcp.sentry.dev/sse')).toBe('sse');
    expect(mcpTransportFromUrl('https://mcp.linear.app/mcp')).toBe('http');
  });
});

describe('createMcpSettingsClient', () => {
  it('lists servers with their credentials state', async () => {
    const { manage } = recordingHost();
    const servers = await createMcpSettingsClient(manage, instant).list('device');
    expect(servers).toEqual([
      { id: 'mcp:mcp-linear', name: 'Linear', url: 'https://mcp.linear.app/mcp', transport: 'http', hasToken: true, headerNames: [] },
      { id: 'mcp:mcp-sentry', name: 'Sentry', url: 'https://mcp.sentry.dev/sse', transport: 'sse', hasToken: false, headerNames: ['X-Org-Slug'] },
    ]);
  });

  it('adds a server from just its address', async () => {
    const { manage, commands } = recordingHost();
    const servers = await createMcpSettingsClient(manage, instant).add('device', 'https://mcp.notion.com/sse');
    expect(servers.at(-1)).toMatchObject({ name: 'Notion', url: 'https://mcp.notion.com/sse', transport: 'sse' });
    expect(commands.find((command) => command.operation === 'run')).toMatchObject({
      values: { name: 'Notion', url: 'https://mcp.notion.com/sse', transport: 'sse' },
    });
  });

  it('follows every page of a long list', async () => {
    const { manage } = recordingHost();
    const client = createMcpSettingsClient(manage, instant);
    for (let index = 0; index < 9; index++) await client.add('device', `https://s${index}.example.com/mcp`);
    expect(await client.list('device')).toHaveLength(11);
  });

  it('polls a running operation until the device finishes it', async () => {
    const { manage, commands } = recordingHost(40);
    const client = createMcpSettingsClient(manage, { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))) });
    const servers = await client.update('device', (await client.list('device'))[0]!, { name: 'Linear HQ' });
    expect(servers[0]!.name).toBe('Linear HQ');
    expect(commands.some((command) => command.operation === 'status')).toBe(true);
  });

  it('manages tokens, headers and removal', async () => {
    const { manage } = recordingHost();
    const client = createMcpSettingsClient(manage, instant);
    expect((await client.setToken('device', 'mcp:mcp-sentry', 'secret'))[1]!.hasToken).toBe(true);
    expect((await client.removeToken('device', 'mcp:mcp-sentry'))[1]!.hasToken).toBe(false);
    expect((await client.setHeader('device', 'mcp:mcp-linear', ' X-Team ', 'v'))[0]!.headerNames).toEqual(['X-Team']);
    expect((await client.removeHeader('device', 'mcp:mcp-linear', 'X-Team'))[0]!.headerNames).toEqual([]);
    expect((await client.remove('device', 'mcp:mcp-linear')).map((server) => server.id)).toEqual(['mcp:mcp-sentry']);
  });

  it('reports a server that disappeared before the change', async () => {
    const { manage } = recordingHost();
    const client = createMcpSettingsClient(manage, instant);
    await expect(client.remove('device', 'mcp:missing')).rejects.toThrow(MCP_SERVER_GONE);
  });

  it('fails when the device does not finish the operation', async () => {
    const host = createDemoMcpManagement(0);
    const manage: DeviceManage = async (deviceId, command) =>
      command.operation === 'run'
        ? { kind: 'operation', operationId: command.operationId, phase: 'failed' }
        : host(deviceId, command);
    await expect(createMcpSettingsClient(manage, instant).remove('device', 'mcp:mcp-linear')).rejects.toThrow(MCP_OPERATION_FAILED);
  });

  it('surfaces a device that cannot be managed', async () => {
    const { manage } = recordingHost();
    await expect(createMcpSettingsClient(manage, instant).list('runner-linux')).rejects.toThrow(DEVICE_MANAGE_UNSUPPORTED);
  });
});
