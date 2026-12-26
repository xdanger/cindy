export interface WranglerConfig {
  vars?: Record<string, string>;
  [key: string]: unknown;
}
export const naraDir: string;
export function parseJsonc(source: string): unknown;
export function resolveWranglerConfigPath(): string;
export function readWranglerConfig(configPath: string): WranglerConfig;
