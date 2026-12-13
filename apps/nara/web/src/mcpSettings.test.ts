import { describe, expect, it } from 'vitest';
import { createDemoMcpManagement } from './dev/demoMcpManagement';
import {
  DEVICE_MANAGE_INVALID,
  DEVICE_MANAGE_UNSUPPORTED,
  MCP_CLEAR_CREDENTIALS_FIRST,
  MCP_CONFIRMATION_REQUIRED,
  MCP_ENDPOINT_CHANGE_CONFIRMATION,
  MCP_OPERATION_UNCONFIRMED,
  MCP_SERVER_CHANGED,
  MCP_URL_MAX_LENGTH,
  createMcpSettingsClient,
  isMcpHeaderName,
  isMcpHeaderValue,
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
          actions: [{ id: 'ticket', label: 'management.actions.edit', fields: [{ name: 'url', value: 'https://a.dev/mcp', maxLength: 512 }] }],
        },
      ],
    });
  });

  it('preserves action confirmation tokens and operation codes', () => {
    expect(
      parseDeviceManageReply({
        ok: true,
        management: {
          kind: 'page',
          section: 'mcp',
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
                  confirmation: MCP_ENDPOINT_CHANGE_CONFIRMATION,
                  expiresAt: 1,
                  fields: [{ name: 'url', label: 'x', kind: 'text', required: false, maxLength: 512, value: 'https://a.dev/mcp' }],
                },
              ],
            },
          ],
        },
      }),
    ).toEqual({
      kind: 'page',
      items: [
        {
          id: 'mcp:a',
          label: 'A',
          actions: [
            {
              id: 'ticket',
              label: 'management.actions.edit',
              confirmation: MCP_ENDPOINT_CHANGE_CONFIRMATION,
              fields: [{ name: 'url', value: 'https://a.dev/mcp', maxLength: 512 }],
            },
          ],
        },
      ],
    });

    expect(
      parseDeviceManageReply({
        ok: true,
        management: {
          kind: 'operation',
          operationId: 'op-1',
          phase: 'failed',
          code: MCP_CLEAR_CREDENTIALS_FIRST,
        },
      }),
    ).toEqual({
      kind: 'operation',
      operationId: 'op-1',
      phase: 'failed',
      code: MCP_CLEAR_CREDENTIALS_FIRST,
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

  it('keeps explicit intranet and IPv6 addresses the device can resolve', () => {
    expect(normalizeMcpUrl('http://tools:8080/mcp')).toBe('http://tools:8080/mcp');
    expect(normalizeMcpUrl('http://[::1]:8080/mcp')).toBe('http://[::1]:8080/mcp');
  });

  it('names a server after the meaningful part of its host', () => {
    expect(mcpNameFromUrl('https://mcp.linear.app/mcp')).toBe('Linear');
    expect(mcpNameFromUrl('https://api.githubcopilot.com/mcp/')).toBe('Githubcopilot');
    expect(mcpNameFromUrl('http://localhost:8080/sse')).toBe('localhost');
    expect(mcpNameFromUrl('http://192.168.1.4/mcp')).toBe('192.168.1.4');
  });

  it('accepts only header names and values the device will store', () => {
    expect(isMcpHeaderName(' X-Org-Slug ')).toBe(true);
    expect(isMcpHeaderName('X Team')).toBe(false);
    expect(isMcpHeaderName('')).toBe(false);
    expect(isMcpHeaderName('constructor')).toBe(false);
    expect(isMcpHeaderValue('team-42')).toBe(true);
    expect(isMcpHeaderValue('   ')).toBe(false);
    expect(isMcpHeaderValue('密钥')).toBe(false);
  });

  it('picks SSE only for an /sse endpoint', () => {
    expect(mcpTransportFromUrl('https://mcp.sentry.dev/sse')).toBe('sse');
    expect(mcpTransportFromUrl('https://mcp.linear.app/mcp')).toBe('http');
  });
});

describe('createMcpSettingsClient', () => {
  const setup = (latencyMs = 0) => {
    const { manage, commands } = recordingHost(latencyMs);
    const client = createMcpSettingsClient(manage, instant);
    const servers = async () => (await client.list('device')).servers;
    const add = async (url: string) => client.add('device', (await client.list('device')).createTicket, url);
    return { manage, commands, client, servers, add };
  };

  it('lists servers with their credentials state', async () => {
    const { servers } = setup();
    expect(await servers()).toMatchObject([
      { id: 'mcp:mcp-linear', name: 'Linear', url: 'https://mcp.linear.app/mcp', transport: 'http', hasToken: true, headerNames: [] },
      { id: 'mcp:mcp-sentry', name: 'Sentry', url: 'https://mcp.sentry.dev/sse', transport: 'sse', hasToken: false, headerNames: ['X-Org-Slug'] },
    ]);
  });

  it('adds a server from just its address', async () => {
    const { commands, servers, add } = setup();
    await add('https://mcp.notion.com/sse');
    expect((await servers()).at(-1)).toMatchObject({ name: 'Notion', url: 'https://mcp.notion.com/sse', transport: 'sse' });
    expect(commands.find((command) => command.operation === 'run')).toMatchObject({
      values: { name: 'Notion', url: 'https://mcp.notion.com/sse', transport: 'sse' },
    });
  });

  it('follows every page of a long list', async () => {
    const { servers, add } = setup();
    for (let index = 0; index < 9; index++) await add(`https://s${index}.example.com/mcp`);
    expect(await servers()).toHaveLength(11);
  });

  it('refuses a list whose pages do not advance', async () => {
    const manage: DeviceManage = async () => ({ kind: 'page', items: [], nextOffset: 0 });
    await expect(createMcpSettingsClient(manage, instant).list('device')).rejects.toThrow(DEVICE_MANAGE_INVALID);
  });

  it('polls a running operation until the device finishes it', async () => {
    const { manage, commands } = recordingHost(40);
    const client = createMcpSettingsClient(manage, { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))) });
    await client.update('device', (await client.list('device')).servers[0]!, { name: 'Linear HQ' });
    expect((await client.list('device')).servers[0]!.name).toBe('Linear HQ');
    expect(commands.some((command) => command.operation === 'status')).toBe(true);
  });

  it('manages tokens, headers and removal', async () => {
    const { client, servers } = setup();
    const server = async (index: number) => (await servers())[index]!;
    await client.setToken('device', await server(1), 'secret');
    expect((await server(1)).hasToken).toBe(true);
    await client.removeToken('device', await server(1));
    expect((await server(1)).hasToken).toBe(false);
    await client.setHeader('device', await server(0), ' X-Team ', 'v');
    expect((await server(0)).headerNames).toEqual(['X-Team']);
    await client.removeHeader('device', await server(0), 'X-Team');
    expect((await server(0)).headerNames).toEqual([]);
    await client.remove('device', await server(0));
    expect((await servers()).map((entry) => entry.id)).toEqual(['mcp:mcp-sentry']);
  });

  it('writes with the ticket issued for the server as it was shown, without listing again', async () => {
    const { commands, client, servers } = setup();
    const shown = (await servers())[1]!;
    commands.length = 0;
    await client.setToken('device', shown, 'secret');
    expect(commands.map((command) => command.operation)).toEqual(['run']);
    expect(commands[0]).toMatchObject({ actionId: shown.tickets['management.setToken'] });
  });

  it('asks for a fresh review when the shown ticket is no longer valid', async () => {
    const { client, servers } = setup();
    const shown = (await servers())[1]!;
    await client.setToken('device', shown, 'first');
    await expect(client.setToken('device', shown, 'second')).rejects.toThrow(MCP_SERVER_CHANGED);
    await expect(client.removeToken('device', shown)).rejects.toThrow(MCP_SERVER_CHANGED);
  });

  it('does not advise a blind retry when the device reports a failure that may have saved', async () => {
    const host = createDemoMcpManagement(0);
    const manage: DeviceManage = async (deviceId, command) =>
      command.operation === 'run'
        ? { kind: 'operation', operationId: command.operationId, phase: 'failed' }
        : host(deviceId, command);
    const client = createMcpSettingsClient(manage, instant);
    await expect(client.remove('device', (await client.list('device')).servers[0]!)).rejects.toThrow(MCP_OPERATION_UNCONFIRMED);
  });

  it('confirms a write whose reply was lost instead of failing it', async () => {
    const host = createDemoMcpManagement(0);
    let dropped = false;
    const manage: DeviceManage = async (deviceId, command) => {
      const result = await host(deviceId, command);
      if (command.operation === 'run' && !dropped) {
        dropped = true;
        throw new Error('link reset');
      }
      return result;
    };
    const client = createMcpSettingsClient(manage, instant);
    await client.add('device', (await client.list('device')).createTicket, 'https://mcp.notion.com/mcp');
    expect((await client.list('device')).servers).toHaveLength(3);
  });

  it('reports an unconfirmed write when the device stays silent or no longer knows the operation', async () => {
    const host = createDemoMcpManagement(0);
    const silent: DeviceManage = async (deviceId, command) => {
      if (command.operation !== 'list') throw new Error('link reset');
      return host(deviceId, command);
    };
    const silentClient = createMcpSettingsClient(silent, instant);
    await expect(
      silentClient.add('device', (await silentClient.list('device')).createTicket, 'https://mcp.notion.com/mcp'),
    ).rejects.toThrow(MCP_OPERATION_UNCONFIRMED);

    const forgetful: DeviceManage = async (deviceId, command) => {
      if (command.operation === 'run') throw new Error('link reset');
      if (command.operation === 'status') return { kind: 'operation', operationId: command.operationId, phase: 'unknown' };
      return host(deviceId, command);
    };
    const forgetfulClient = createMcpSettingsClient(forgetful, instant);
    await expect(
      forgetfulClient.add('device', (await forgetfulClient.list('device')).createTicket, 'https://mcp.notion.com/mcp'),
    ).rejects.toThrow(MCP_OPERATION_UNCONFIRMED);
  });

  it('checks the operation when the reply to a write cannot be read', async () => {
    const host = createDemoMcpManagement(0);
    let garbled = false;
    const manage: DeviceManage = async (deviceId, command) => {
      const result = await host(deviceId, command);
      if (command.operation === 'run' && !garbled) {
        garbled = true;
        throw Object.assign(new Error(DEVICE_MANAGE_INVALID), { code: DEVICE_MANAGE_INVALID });
      }
      return result;
    };
    const client = createMcpSettingsClient(manage, instant);
    await client.add('device', (await client.list('device')).createTicket, 'https://mcp.notion.com/mcp');
    expect((await client.list('device')).servers).toHaveLength(3);
  });

  it('checks its own operation when the reply belongs to another one', async () => {
    const host = createDemoMcpManagement(0);
    const { manage, commands } = (() => {
      const seen: DeviceManageCommand[] = [];
      const wrapped: DeviceManage = async (deviceId, command) => {
        seen.push(command);
        const result = await host(deviceId, command);
        return command.operation === 'run' ? { kind: 'operation', operationId: 'someone-else', phase: 'succeeded' } : result;
      };
      return { manage: wrapped, commands: seen };
    })();
    const client = createMcpSettingsClient(manage, instant);
    await client.add('device', (await client.list('device')).createTicket, 'https://mcp.notion.com/mcp');
    expect(commands.some((command) => command.operation === 'status')).toBe(true);
  });

  it('passes a refusal from the device straight through', async () => {
    const host = createDemoMcpManagement(0);
    const manage: DeviceManage = async (deviceId, command) => {
      if (command.operation === 'run') throw Object.assign(new Error('MANAGEMENT_BUSY'), { code: 'MANAGEMENT_BUSY' });
      return host(deviceId, command);
    };
    const client = createMcpSettingsClient(manage, instant);
    await expect(
      client.add('device', (await client.list('device')).createTicket, 'https://mcp.notion.com/mcp'),
    ).rejects.toThrow('MANAGEMENT_BUSY');
  });

  it('surfaces a device that cannot be managed', async () => {
    const { manage } = recordingHost();
    await expect(createMcpSettingsClient(manage, instant).list('runner-linux')).rejects.toThrow(DEVICE_MANAGE_UNSUPPORTED);
  });

  it('enforces validation, credential clearing, and endpoint confirmation when editing a server URL', async () => {
    const { commands, client, servers } = setup();
    const linear = (await servers())[0]!;
    expect(linear.confirmations['management.actions.edit']).toBe(MCP_ENDPOINT_CHANGE_CONFIRMATION);
    commands.length = 0;

    await expect(
      client.update('device', linear, { url: 'ftp://bad.example.com/mcp', confirmation: MCP_ENDPOINT_CHANGE_CONFIRMATION }),
    ).rejects.toThrow('MANAGEMENT_INVALID_INPUT');
    await expect(
      client.update('device', linear, {
        url: `https://mcp.example.com/${'a'.repeat(MCP_URL_MAX_LENGTH)}`,
        confirmation: MCP_ENDPOINT_CHANGE_CONFIRMATION,
      }),
    ).rejects.toThrow('MANAGEMENT_INVALID_INPUT');
    await expect(
      client.update('device', linear, { url: '', confirmation: MCP_ENDPOINT_CHANGE_CONFIRMATION }),
    ).rejects.toThrow('MANAGEMENT_INVALID_INPUT');
    await expect(
      client.update('device', linear, {
        url: 'https://mcp.new-linear.app/mcp',
        confirmation: MCP_ENDPOINT_CHANGE_CONFIRMATION,
      }),
    ).rejects.toThrow(MCP_CLEAR_CREDENTIALS_FIRST);
    expect(commands).toHaveLength(0);

    const sentry = (await servers())[1]!;
    commands.length = 0;
    await expect(
      client.update('device', sentry, {
        url: 'https://mcp.new-sentry.dev/sse',
        confirmation: MCP_ENDPOINT_CHANGE_CONFIRMATION,
      }),
    ).rejects.toThrow(MCP_CLEAR_CREDENTIALS_FIRST);
    expect(commands).toHaveLength(0);

    await client.removeToken('device', linear);
    const linearNoCreds = (await servers())[0]!;
    expect(linearNoCreds.hasToken).toBe(false);
    commands.length = 0;

    await expect(
      client.update('device', linearNoCreds, { url: 'https://mcp.new-linear.app/mcp' }),
    ).rejects.toThrow(MCP_CONFIRMATION_REQUIRED);
    expect(commands).toHaveLength(0);

    await client.update('device', linearNoCreds, {
      url: 'mcp.new-linear.app/mcp',
      confirmation: MCP_ENDPOINT_CHANGE_CONFIRMATION,
    });
    expect(commands).toEqual([
      expect.objectContaining({
        operation: 'run',
        values: {
          name: 'Linear',
          transport: 'http',
          url: 'https://mcp.new-linear.app/mcp',
        },
      }),
    ]);
    expect((await servers())[0]!.url).toBe('https://mcp.new-linear.app/mcp');
  });

  it('omits url when editing name or transport on servers with credentials or hidden URLs, and guards hidden URL replacement', async () => {
    const { manage, commands, client, servers } = setup();
    const linear = (await servers())[0]!;
    commands.length = 0;
    await client.update('device', linear, { name: 'Linear Prod', url: linear.url! });
    expect(commands[0]).toMatchObject({
      operation: 'run',
      values: { name: 'Linear Prod', transport: 'http' },
    });
    expect('url' in (commands[0] as { values: Record<string, string> }).values).toBe(false);

    const hiddenHost = createDemoMcpManagement(0);
    const hiddenClient = createMcpSettingsClient(hiddenHost, instant);
    await hiddenClient.add(
      'device',
      (await hiddenClient.list('device')).createTicket,
      'https://mcp.private.example.com/mcp?secret=1',
    );
    const hiddenServer = (await hiddenClient.list('device')).servers.at(-1)!;
    expect(hiddenServer.url).toBeNull();
    await hiddenClient.setToken('device', hiddenServer, 'tok');
    const hiddenWithToken = (await hiddenClient.list('device')).servers.at(-1)!;
    await expect(
      hiddenClient.update('device', hiddenWithToken, {
        url: 'https://mcp.public.example.com/mcp',
        confirmation: MCP_ENDPOINT_CHANGE_CONFIRMATION,
      }),
    ).rejects.toThrow(MCP_CLEAR_CREDENTIALS_FIRST);
    await hiddenClient.update('device', hiddenWithToken, { name: 'Private MCP' });
    expect((await hiddenClient.list('device')).servers.at(-1)).toMatchObject({
      name: 'Private MCP',
      url: null,
      hasToken: true,
    });

    await hiddenClient.removeToken('device', (await hiddenClient.list('device')).servers.at(-1)!);
    const hiddenNoToken = (await hiddenClient.list('device')).servers.at(-1)!;
    await expect(
      hiddenClient.update('device', hiddenNoToken, { url: 'https://mcp.public.example.com/mcp' }),
    ).rejects.toThrow(MCP_CONFIRMATION_REQUIRED);
    await hiddenClient.update('device', hiddenNoToken, {
      url: 'https://mcp.public.example.com/mcp',
      confirmation: MCP_ENDPOINT_CHANGE_CONFIRMATION,
    });
    expect((await hiddenClient.list('device')).servers.at(-1)!.url).toBe('https://mcp.public.example.com/mcp');
    expect(manage).toBeTypeOf('function');
  });

  it('enforces demo host credential-clear guard and preserves unconfirmed phase failed handling', async () => {
    const demo = createDemoMcpManagement(0);
    const listed = await demo('device', { operation: 'list', section: 'mcp', offset: 0 });
    expect(listed.kind).toBe('page');
    const linearEditId = (listed as Extract<typeof listed, { kind: 'page' }>).items
      .find((item) => item.id === 'mcp:mcp-linear')!
      .actions.find((action) => action.label === 'management.actions.edit')!.id;
    await expect(
      demo('device', {
        operation: 'run',
        actionId: linearEditId,
        operationId: 'op-demo-cred',
        values: { name: 'Linear', transport: 'http', url: 'https://mcp.other.dev/mcp' },
      }),
    ).rejects.toThrow(MCP_CLEAR_CREDENTIALS_FIRST);

    const baseHost = createDemoMcpManagement(0);
    const failedWithGenericCode: DeviceManage = async (deviceId, command) =>
      command.operation === 'run'
        ? {
            kind: 'operation',
            operationId: command.operationId,
            phase: 'failed',
            code: 'MANAGEMENT_OPERATION_FAILED',
          }
        : baseHost(deviceId, command);
    const genericClient = createMcpSettingsClient(failedWithGenericCode, instant);
    await expect(
      genericClient.update('device', (await genericClient.list('device')).servers[0]!, { name: 'X' }),
    ).rejects.toThrow(MCP_OPERATION_UNCONFIRMED);

    const failedWithClearCode: DeviceManage = async (deviceId, command) =>
      command.operation === 'run'
        ? {
            kind: 'operation',
            operationId: command.operationId,
            phase: 'failed',
            code: MCP_CLEAR_CREDENTIALS_FIRST,
          }
        : baseHost(deviceId, command);
    const clearClient = createMcpSettingsClient(failedWithClearCode, instant);
    await expect(
      clearClient.update('device', (await clearClient.list('device')).servers[0]!, { name: 'X' }),
    ).rejects.toThrow(MCP_CLEAR_CREDENTIALS_FIRST);
  });
});
