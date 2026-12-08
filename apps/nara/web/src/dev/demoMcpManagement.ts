import {
  DEVICE_MANAGE_UNSUPPORTED,
  deviceManageError,
  type DeviceManage,
  type DeviceManageAction,
  type DeviceManageItem,
  type DeviceManageResult,
  type McpTransport,
} from '../mcpSettings';

interface DemoMcpServer {
  id: string;
  name: string;
  url: string;
  transport: McpTransport;
  hasToken: boolean;
  headers: string[];
}

const UNSUPPORTED_DEVICE_ID = 'runner-linux';
const PAGE_SIZE = 8;
const DEMO_LATENCY_MS = 450;
const MAX_LIVE_TICKETS = 2000;

function seedServers(): DemoMcpServer[] {
  return [
    {
      id: 'mcp-linear',
      name: 'Linear',
      url: 'https://mcp.linear.app/mcp',
      transport: 'http',
      hasToken: true,
      headers: [],
    },
    {
      id: 'mcp-sentry',
      name: 'Sentry',
      url: 'https://mcp.sentry.dev/sse',
      transport: 'sse',
      hasToken: false,
      headers: ['X-Org-Slug'],
    },
  ];
}

function shownUrl(href: string): string {
  const url = new URL(href);
  return url.username || url.password || url.search || url.hash ? '' : href;
}

export function createDemoMcpManagement(latencyMs = DEMO_LATENCY_MS): DeviceManage {
  const serversByDevice = new Map<string, DemoMcpServer[]>();
  const tickets = new Map<string, (values: Record<string, string>) => void>();
  const operations = new Map<string, number>();
  let nextId = 0;

  const serversOf = (deviceId: string): DemoMcpServer[] => {
    let servers = serversByDevice.get(deviceId);
    if (!servers) {
      servers = seedServers();
      serversByDevice.set(deviceId, servers);
    }
    return servers;
  };

  const action = (
    label: string,
    fields: DeviceManageAction['fields'],
    apply: (values: Record<string, string>) => void,
  ): DeviceManageAction => {
    const id = `demo-mcp-action-${++nextId}`;
    tickets.set(id, apply);
    for (const stale of tickets.keys()) {
      if (tickets.size <= MAX_LIVE_TICKETS) break;
      tickets.delete(stale);
    }
    return { id, label, fields };
  };

  const itemsOf = (deviceId: string): DeviceManageItem[] => {
    const servers = serversOf(deviceId);
    const remove = (id: string) => {
      const index = servers.findIndex((server) => server.id === id);
      if (index >= 0) servers.splice(index, 1);
    };
    return [
      {
        id: 'mcp:create',
        label: 'Add MCP',
        actions: [
          action('management.actions.create', [{ name: 'name' }, { name: 'url' }, { name: 'transport' }], (values) => {
            servers.push({
              id: `mcp-demo-${++nextId}`,
              name: values.name ?? '',
              url: values.url ?? '',
              transport: values.transport === 'sse' ? 'sse' : 'http',
              hasToken: false,
              headers: [],
            });
          }),
        ],
      },
      ...servers.map((server): DeviceManageItem => ({
        id: `mcp:${server.id}`,
        label: server.name,
        actions: [
          action(
            'management.actions.edit',
            [
              { name: 'name', value: server.name },
              { name: 'url', value: shownUrl(server.url) },
              { name: 'transport', value: server.transport },
            ],
            (values) => {
              server.name = values.name ?? server.name;
              server.transport = values.transport === 'sse' ? 'sse' : 'http';
            },
          ),
          action('management.setToken', [{ name: 'bearerToken' }], () => {
            server.hasToken = true;
          }),
          action('management.setHeader', [{ name: 'headerName' }, { name: 'headerValue' }], (values) => {
            const name = values.headerName ?? '';
            if (name && !server.headers.includes(name)) server.headers.push(name);
          }),
          ...(server.headers.length
            ? [
                action(
                  'management.removeHeader',
                  [{ name: 'headerName', options: server.headers.map((value) => ({ value })) }],
                  (values) => {
                    server.headers = server.headers.filter((name) => name !== values.headerName);
                  },
                ),
              ]
            : []),
          ...(server.hasToken
            ? [
                action('management.removeToken', [], () => {
                  server.hasToken = false;
                }),
              ]
            : []),
          action('management.actions.delete', [], () => remove(server.id)),
        ],
      })),
    ];
  };

  return async (deviceId, command): Promise<DeviceManageResult> => {
    if (deviceId === UNSUPPORTED_DEVICE_ID) throw deviceManageError(DEVICE_MANAGE_UNSUPPORTED);
    if (command.operation === 'list') {
      const offset = command.offset ?? 0;
      const items = itemsOf(deviceId);
      return {
        kind: 'page',
        items: items.slice(offset, offset + PAGE_SIZE),
        ...(items.length > offset + PAGE_SIZE ? { nextOffset: offset + PAGE_SIZE } : {}),
      };
    }
    if (command.operation === 'run') {
      const apply = tickets.get(command.actionId);
      if (!apply) throw deviceManageError('MANAGEMENT_ACTION_EXPIRED');
      tickets.delete(command.actionId);
      apply(command.values);
      operations.set(command.operationId, Date.now() + latencyMs);
      return { kind: 'operation', operationId: command.operationId, phase: latencyMs > 0 ? 'running' : 'succeeded' };
    }
    const doneAt = operations.get(command.operationId);
    if (doneAt === undefined) return { kind: 'operation', operationId: command.operationId, phase: 'unknown' };
    return {
      kind: 'operation',
      operationId: command.operationId,
      phase: Date.now() >= doneAt ? 'succeeded' : 'running',
    };
  };
}
