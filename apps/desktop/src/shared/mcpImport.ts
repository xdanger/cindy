import type { CustomMcpConfig } from './customMcp.js';

export type McpImportServer = Omit<CustomMcpConfig, 'id'> & { id?: string };
