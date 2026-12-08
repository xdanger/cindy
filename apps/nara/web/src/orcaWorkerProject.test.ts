import { describe, expect, it } from 'vitest';
import {
  hasOrcaWorkerProjectFields,
  orcaWorkerDirectoryFields,
  orcaWorkerProjectAllowed,
  orcaWorkerProjectUnsupportedError,
  parseOrcaWorkerProjectContext,
  readOrcaWorkerDirectoryRefusal,
  readOrcaWorkerProjectSupport,
} from './orcaWorkerProject';
import type { OrcaWorkerProjectContext } from './types';

const CONTEXT: OrcaWorkerProjectContext = {
  recordedDirectory: '/work/app',
  inherited: { directory: '/work/app', baseRepo: '/work/app', exists: true },
  dialogue: false,
  projects: [{ path: '/work/docs', name: 'docs', missing: false }],
};

describe('orca worker project capability gate', () => {
  it('treats project fields as present only for Workers on the Lead computer', () => {
    expect(hasOrcaWorkerProjectFields({})).toBe(false);
    expect(hasOrcaWorkerProjectFields({ workingDir: '/a' })).toBe(true);
    expect(hasOrcaWorkerProjectFields({ projectPath: '/a' })).toBe(true);
    expect(hasOrcaWorkerProjectFields({ workerDialogue: true })).toBe(true);
    expect(hasOrcaWorkerProjectFields({ executionDeviceId: 'dev-2', workingDir: '/a' })).toBe(false);
  });

  it('requires the project flag, and the dialogue flag for a dialogue Worker', () => {
    expect(readOrcaWorkerProjectSupport(null)).toEqual({ project: false, dialogue: false });
    expect(readOrcaWorkerProjectSupport({ supportsOrcaWorkerDialogue: true })).toEqual({
      project: false,
      dialogue: false,
    });
    const projectOnly = readOrcaWorkerProjectSupport({ supportsOrcaWorkerProject: true });
    const both = readOrcaWorkerProjectSupport({
      supportsOrcaWorkerProject: true,
      supportsOrcaWorkerDialogue: true,
    });
    expect(orcaWorkerProjectAllowed(null, {})).toBe(true);
    expect(orcaWorkerProjectAllowed(null, { workingDir: '/a' })).toBe(false);
    expect(orcaWorkerProjectAllowed(projectOnly, { workingDir: '/a', projectPath: '/a' })).toBe(true);
    expect(orcaWorkerProjectAllowed(projectOnly, { workerDialogue: true })).toBe(false);
    expect(orcaWorkerProjectAllowed(both, { workerDialogue: true })).toBe(true);
    expect(orcaWorkerProjectAllowed(null, { executionDeviceId: 'dev-2', workingDir: '/a' })).toBe(true);
  });
});

describe('orca worker directory request shapes', () => {
  it('sends nothing when the Worker inherits the Lead project', () => {
    expect(orcaWorkerDirectoryFields({ kind: 'lead' }, { context: CONTEXT })).toEqual({});
  });

  it('follows the Lead into the worktree it was inferred to be working in', () => {
    expect(
      orcaWorkerDirectoryFields(
        { kind: 'lead' },
        {
          context: {
            ...CONTEXT,
            recordedDirectory: '/work/app',
            inherited: { directory: '/work/app-wt/fix', baseRepo: '/work/app', exists: true },
          },
        },
      ),
    ).toEqual({ workingDir: '/work/app-wt/fix' });
  });

  it('asks the Lead computer for a dialogue directory', () => {
    expect(orcaWorkerDirectoryFields({ kind: 'dialogue' }, { context: CONTEXT })).toEqual({
      workerDialogue: true,
    });
  });

  it('sends the probed project and directory for another folder on the Lead computer', () => {
    expect(
      orcaWorkerDirectoryFields(
        { kind: 'folder', path: '/work/docs/site' },
        {
          context: CONTEXT,
          probed: { directory: '/work/docs/site', baseRepo: '/work/docs', exists: true },
        },
      ),
    ).toEqual({ projectPath: '/work/docs', workingDir: '/work/docs/site' });
    expect(
      orcaWorkerDirectoryFields(
        { kind: 'folder', path: '/scratch' },
        { context: CONTEXT, probed: { directory: '/scratch', baseRepo: null, exists: true } },
      ),
    ).toEqual({ projectPath: '/scratch', workingDir: '/scratch' });
  });

  it('only moves the working directory when the folder is the Lead project root', () => {
    expect(
      orcaWorkerDirectoryFields(
        { kind: 'folder', path: '/work/app' },
        { context: { ...CONTEXT, recordedDirectory: '/work/app/packages/web' }, probed: CONTEXT.inherited },
      ),
    ).toEqual({ workingDir: '/work/app' });
  });

  it('uses the execution device path semantics for a Worker on another computer', () => {
    expect(
      orcaWorkerDirectoryFields({ kind: 'dialogue' }, { executionDeviceId: 'dev-2', context: CONTEXT }),
    ).toEqual({});
    expect(
      orcaWorkerDirectoryFields({ kind: 'folder', path: 'D:\\repo' }, { executionDeviceId: 'dev-2' }),
    ).toEqual({ workingDir: 'D:\\repo' });
  });
});

describe('orca worker directory refusals', () => {
  it('maps the capability refusal and host directory rejections to codes', () => {
    expect(readOrcaWorkerDirectoryRefusal(orcaWorkerProjectUnsupportedError(), { workingDir: '/a' })).toBe(
      'unsupported',
    );
    expect(
      readOrcaWorkerDirectoryRefusal(
        new Error(
          '[INVALID_PARAMS] working_dir is unavailable or collaboration is disabled for that directory; no Worker was started',
        ),
        { workingDir: '/a', projectPath: '/a' },
      ),
    ).toBe('directory');
    expect(
      readOrcaWorkerDirectoryRefusal(new Error('[INVALID_PARAMS] role required'), { workingDir: '/a' }),
    ).toBeNull();
    expect(
      readOrcaWorkerDirectoryRefusal(Object.assign(new Error('gone'), { code: 'REMOTE_WORKDIR_NOT_FOUND' }), {
        executionDeviceId: 'dev-2',
        workingDir: '/a',
      }),
    ).toBe('directory');
    expect(
      readOrcaWorkerDirectoryRefusal(new Error('[DEVICE_LINK_REMOTE_AGENT_DEVICE_UNREACHABLE] offline'), {
        executionDeviceId: 'dev-2',
      }),
    ).toBe('deviceUnreachable');
    expect(
      readOrcaWorkerDirectoryRefusal(
        new Error('[INVALID_PARAMS] Linux box 上找不到这个目录或不允许使用：/srv/x。Worker 没有创建。'),
        { executionDeviceId: 'dev-2', workingDir: '/srv/x' },
      ),
    ).toBe('directory');
    expect(readOrcaWorkerDirectoryRefusal(new Error('boom'), {})).toBeNull();
  });
});

describe('orca worker project context parsing', () => {
  it('keeps the inherited project and the recent projects the host reported', () => {
    expect(
      parseOrcaWorkerProjectContext({
        recordedDirectory: '/work/app',
        inherited: { directory: '/work/app', baseRepo: '/work/app', exists: true, dirty: false },
        selected: { directory: '/work/app' },
        dialogue: false,
        projects: [{ path: '/work/docs', name: 'docs', missing: true }, { name: 'nameless' }],
      }),
    ).toEqual({
      recordedDirectory: '/work/app',
      inherited: { directory: '/work/app', baseRepo: '/work/app', exists: true },
      dialogue: false,
      projects: [{ path: '/work/docs', name: 'docs', missing: true }],
    });
    expect(
      parseOrcaWorkerProjectContext({
        recordedDirectory: '',
        inherited: { directory: '', baseRepo: null, exists: false },
        dialogue: true,
        projects: [],
      }).inherited,
    ).toEqual({ directory: '', baseRepo: null, exists: false });
    expect(() => parseOrcaWorkerProjectContext({ inherited: {} })).toThrow();
  });
});
