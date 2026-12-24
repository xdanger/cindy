import { describe, expect, it } from 'vitest';
import {
  isAgentNotRegisteredError,
  isDeviceMissingChannelError,
  isExplicitUnsupportedChannelError,
  isUnsupportedChannelError,
} from './channelErrors';

describe('channel error classifiers', () => {
  it('matches strict missing-channel errors across Error, plain objects, strings, and transport wrappers', () => {
    const strictCases: unknown[] = [
      Object.assign(new Error('blocked'), { code: 'CHANNEL_NOT_ALLOWED' }),
      Object.assign(new Error('blocked'), { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' }),
      { code: 'CHANNEL_NOT_ALLOWED' },
      { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED', message: 'denied' },
      { code: 'NOT_FOUND', message: "no local IPC handler for channel 'foo'" },
      new Error('[CHANNEL_NOT_ALLOWED] maker:worker:archive'),
      new Error('CHANNEL_NOT_ALLOWED'),
      new Error('[IPC_ERROR] CHANNEL_NOT_ALLOWED'),
      new Error('CHANNEL_NOT_ALLOWED: file-browser:remote-op'),
      new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] maker:agent-task:stop'),
      new Error('[IPC_ERROR] [CHANNEL_NOT_ALLOWED] maker:goal:get-status'),
      new Error("Error invoking remote method 'invoke': Error: [CHANNEL_NOT_ALLOWED] nope"),
      new Error("[IPC_ERROR] Error invoking remote method 'invoke': Error: [CHANNEL_NOT_ALLOWED] nope"),
      new Error("[IPC_ERROR] Error invoking remote method 'invoke': Error: [IPC_ERROR] [NOT_FOUND] no local IPC handler for channel 'x'"),
      new Error("[NOT_FOUND] no local IPC handler for channel 'x'"),
      new Error("[IPC_ERROR] [NOT_FOUND] no local IPC handler for channel 'x'"),
      "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'x' not allowed remotely",
      { code: 'IPC_ERROR', message: "[IPC_ERROR] [NOT_FOUND] no local IPC handler for channel 'x'" },
    ];
    for (const err of strictCases) {
      expect(isDeviceMissingChannelError(err)).toBe(true);
      expect(isUnsupportedChannelError(err)).toBe(true);
      expect(isExplicitUnsupportedChannelError(err)).toBe(true);
    }
  });

  it('keeps strict missing-channel separate from loose unsupported and permission refusals', () => {
    const nonStrictCases: unknown[] = [
      new Error('unsupported operation'),
      new Error('not allowed by policy'),
      new Error('Operation not supported'),
      Object.assign(new Error('forbidden'), { code: 'PERMISSION_DENIED' }),
      Object.assign(new Error('forbidden'), { code: 'FORBIDDEN' }),
      Object.assign(new Error('old capability'), { code: 'UNSUPPORTED_CAPABILITY' }),
      new Error('[NOT_FOUND] session not found'),
      new Error('[DEVICE_LINK_TIMEOUT] slow'),
      new Error('User wrote [CHANNEL_NOT_ALLOWED] inside text'),
      Object.assign(new Error('Untrusted transport mode'), { code: 'CHANNEL_NOT_ALLOWED' }),
      Object.assign(new Error('Transport disabled by current host policy'), { code: 'CHANNEL_NOT_ALLOWED' }),
      { code: 'CHANNEL_NOT_ALLOWED', message: 'Encrypted transport required' },
      new Error('[CHANNEL_NOT_ALLOWED] Untrusted transport mode'),
    ];
    for (const err of nonStrictCases) {
      expect(isDeviceMissingChannelError(err)).toBe(false);
    }
    for (const refusalErr of [
      Object.assign(new Error('Untrusted transport mode'), { code: 'CHANNEL_NOT_ALLOWED' }),
      Object.assign(new Error('Transport disabled by current host policy'), { code: 'CHANNEL_NOT_ALLOWED' }),
      { code: 'CHANNEL_NOT_ALLOWED', message: 'Encrypted transport required' },
      Object.assign(new Error('Caller is not allowed'), { code: 'audience_denied' }),
      new Error('[IPC_ERROR] [audience_denied] Caller is not allowed'),
      new Error('Caller is not allowed'),
      { code: 'audience_denied', message: 'Forbidden' },
      { error: 'audience_denied', message: 'Forbidden' },
    ]) {
      expect(isDeviceMissingChannelError(refusalErr)).toBe(false);
      expect(isUnsupportedChannelError(refusalErr)).toBe(false);
      expect(isExplicitUnsupportedChannelError(refusalErr)).toBe(false);
    }
    expect(isUnsupportedChannelError(new Error('unsupported operation'))).toBe(true);
    expect(isUnsupportedChannelError(new Error('not allowed by policy'))).toBe(true);
    expect(isUnsupportedChannelError(Object.assign(new Error('no op'), { code: 'UNSUPPORTED_CAPABILITY' }))).toBe(true);
    expect(isExplicitUnsupportedChannelError(new Error('Channel is not registered'))).toBe(true);
    expect(isExplicitUnsupportedChannelError(new Error("No handler registered for 'foo:bar'"))).toBe(true);
    expect(isExplicitUnsupportedChannelError(new Error('wrapped [DEVICE_LINK_CHANNEL_NOT_ALLOWED] foo'))).toBe(true);
    expect(isUnsupportedChannelError(Object.assign(new Error('forbidden'), { code: 'PERMISSION_DENIED' }))).toBe(false);
    expect(isExplicitUnsupportedChannelError(Object.assign(new Error('forbidden'), { code: 'PERMISSION_DENIED' }))).toBe(true);
  });

  it('matches unregistered agents across quotes, error codes, and non-Error payloads without matching channels', () => {
    const matching: unknown[] = [
      new Error("[MAKER_NOT_FOUND] Agent 'claude-code' is not registered"),
      new Error('Agent "codex" is not registered'),
      { code: 'agent_not_registered' },
      { error: 'AGENT_NOT_REGISTERED', message: 'missing' },
      { message: "Agent 'pi' is not registered" },
      'agent_not_registered',
    ];
    for (const err of matching) {
      expect(isAgentNotRegisteredError(err)).toBe(true);
    }

    const nonMatching: unknown[] = [
      new Error('Channel is not registered'),
      new Error('[CHANNEL_NOT_ALLOWED] maker:get-capabilities'),
      new Error('[DEVICE_OFFLINE] Device is offline'),
      null,
    ];
    for (const err of nonMatching) {
      expect(isAgentNotRegisteredError(err)).toBe(false);
    }
  });
});
