import { describe, expect, it } from 'vitest';
import {
  buildControllerIssueDiagnostic,
  sanitizeControllerIssueDetail,
} from './controllerIssueDiagnostic';
import { DiagnosticsReporter } from './diagnosticsReporter';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('controllerIssueDiagnostic', () => {
  it('returns null when no issue is active', () => {
    expect(buildControllerIssueDiagnostic(null, { status: 'online' })).toBeNull();
    expect(buildControllerIssueDiagnostic(undefined, { status: 'online' })).toBeNull();
  });

  it('includes allowlisted device-removed detail and transport flags in meta, message, and signature', () => {
    const missingSelf = buildControllerIssueDiagnostic(
      { kind: 'device-removed', detail: 'missing-from-device-list' },
      { status: 'online', agentNetActive: true, primaryEncrypted: true },
    );
    expect(missingSelf).toEqual({
      signature: 'device-removed:missing-from-device-list',
      code: 'device-removed',
      message: 'Controller issue: device-removed (missing-from-device-list)',
      meta: {
        controllerStatus: 'online',
        agentNetActive: true,
        primaryEncrypted: true,
        issueDetail: 'missing-from-device-list',
      },
    });

    const legacy4410 = buildControllerIssueDiagnostic(
      { kind: 'device-removed', detail: 'legacy-4410' },
      { status: 'online' },
    );
    expect(legacy4410).toEqual({
      signature: 'device-removed:legacy-4410',
      code: 'device-removed',
      message: 'Controller issue: device-removed (legacy-4410)',
      meta: {
        controllerStatus: 'online',
        issueDetail: 'legacy-4410',
      },
    });
    expect(legacy4410?.signature).not.toBe(missingSelf?.signature);
  });

  it('drops non-allowlisted arbitrary issue details so raw close reasons never leak to diagnostics', () => {
    expect(sanitizeControllerIssueDetail('server v2, client v1 (secret token=abc)')).toBeUndefined();
    const diag = buildControllerIssueDiagnostic(
      { kind: 'version-mismatch', detail: 'server v2, client v1' },
      { status: null },
    );
    expect(diag).toEqual({
      signature: 'version-mismatch',
      code: 'version-mismatch',
      message: 'Controller issue: version-mismatch',
      meta: {
        controllerStatus: 'unknown',
      },
    });
  });

  it('preserves consecutive device-removed detail transitions in the DiagnosticsReporter queue', () => {
    const storage = createMemoryStorage();
    const reporter = new DiagnosticsReporter({
      storage,
      now: () => 1_700_000_000_000,
      getOnline: () => false,
    });
    reporter.setEnabled(true);
    const first = buildControllerIssueDiagnostic(
      { kind: 'device-removed', detail: 'missing-from-device-list' },
      { status: 'online' },
    )!;
    const second = buildControllerIssueDiagnostic(
      { kind: 'device-removed', detail: 'legacy-4410' },
      { status: 'online' },
    )!;
    reporter.record({
      ts: 1_000,
      level: 'warn',
      category: 'transport-issue',
      code: first.code,
      message: first.message,
      meta: first.meta,
    });
    reporter.record({
      ts: 2_000,
      level: 'warn',
      category: 'transport-issue',
      code: second.code,
      message: second.message,
      meta: second.meta,
    });
    expect(reporter.getStatus().pendingCount).toBe(2);
    reporter.dispose();
  });
});
