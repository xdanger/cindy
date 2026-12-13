import {
  PLUGIN_COLLECTION,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  type PluginModelSelection,
  type PluginPageConfirm,
  type PluginPagePoll,
  type RemoteActionInvokeRequest,
  type RemoteActionInvokeResponse,
  type RemoteCollectionListRequest,
  type RemoteCollectionListResponse,
  type RemoteResource,
  type RemoteResourceGetRequest,
} from '@cindy/device-link';
import { prStatusKey, type PrStatusResult } from '@cindy/maker-shared';
import type { RawMessage } from '../types';
import { DEMO_MAIL_BANNER_URL } from './demoFiles';

export const DEMO_GHOST_CARDS_SESSION_ID = 'sess-ghost-cards';

const DEMO_MAIL_KEY = '11111111-2222-4333-8444-555555555555';

const GITHUB_ICON_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAiklEQVR4nO3TQQqAMAxE0R7Gjave/3S6ldCGTDKhQTLgrvQ/EcfoAbvu+VieY2E6xBumQFhxF4IdhxBZcTPie1ibvNh6Fnr7DICKQC5FZgKsvlcWYIkoCYhCoL+hAQ1owHEAGwHHSwA0BAugxksAdggGwBTfIaIAKL5CRACuuIR4AOGwnDVOD/96L2mOrt9AQdbXAAAAAElFTkSuQmCC';

const MAIL_ICON_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHgAAAAkCAYAAABCKP5eAAAAgElEQVR42u3asQnAMBAEwe/VoPINUgNSCc4Ef55gw09uDEpc79pbuZURAAuwAIf2jPkZYMCAAQNuBXzrwyiDAwYMGDDg0DcRMGDAgBsDp7+JgAEDBvxDYHeAAQMGXKAAGxwwKMDuALsDDBgwYMCADQ7Y4IDdAXbnlx0BFmDAiuwAw8mEsyVPAjAAAAAASUVORK5CYII=';

const toolPair = (
  id: string,
  createdAt: number,
  toolName: string,
  input: Record<string, unknown>,
  result: unknown,
): RawMessage[] => [
  {
    id: `${id}-use`,
    clientId: `${id}-use`,
    toolUseId: id,
    role: 'tool_use',
    content: { toolName, input },
    createdAt,
  },
  {
    id: `${id}-result`,
    clientId: `${id}-result`,
    toolUseId: id,
    role: 'tool_result',
    content: typeof result === 'string' ? result : JSON.stringify(result),
    createdAt: createdAt + 1_500,
  },
];

export function buildDemoGhostCardsMessages(now: number): RawMessage[] {
  const t0 = now - 6 * 60 * 1000;
  return [
    {
      id: 'm-gc-u1',
      clientId: 'm-gc-u1',
      role: 'user',
      content:
        'Track the Deploy Staging workflow, check the failed Release Check run, and show PR #482.',
      createdAt: t0,
    },
    ...toolPair(
      'gc-info-gh',
      t0 + 2_000,
      'mcp__cindy__ghost_info',
      { ghost_id: 'github' },
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              ghost: { id: 'github', name: 'GitHub', tools: ['watch_run', 'pr_card'] },
            }),
          },
        ],
      },
    ),
    ...toolPair(
      'gc-call-deploy',
      t0 + 5_000,
      'mcp__cindy__ghost_call',
      {
        ghost_id: 'github',
        tool: 'watch_run',
        args: { repo: 'makecindy/cindy', workflow: 'deploy-staging.yml', runId: 912 },
      },
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              xdt_card_id: 'gh-deploy-staging',
              summary: 'Deploy Staging (#912) is running.',
            }),
          },
        ],
      },
    ),
    ...toolPair(
      'gc-call-failed',
      t0 + 9_000,
      'mcp__cindy__ghost_call',
      {
        ghost_id: 'github',
        tool: 'watch_run',
        args: { repo: 'makecindy/cindy', workflow: 'release-check.yml', runId: 908 },
      },
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              xdt_card_id: 'gh-release-check',
              summary: 'Release Check (#908) failed in e2e-smoke.',
            }),
          },
        ],
      },
    ),
    ...toolPair(
      'gc-call-pr',
      t0 + 13_000,
      'mcp__cindy__ghost_call',
      {
        ghost_id: 'github',
        tool: 'pr_card',
        args: { repo: 'makecindy/cindy', number: 482 },
      },
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              xdt_card_id: 'gh-pr-482',
              xdt_card_turn_end: true,
            }),
          },
        ],
      },
    ),
    {
      id: 'm-gc-a1',
      clientId: 'm-gc-a1',
      role: 'assistant',
      content:
        'Deploy Staging is on job 3 of 4, Release Check hit an E2E failure on checkout, and PR #482 is ready below with its spawned review checklist.',
      createdAt: t0 + 18_000,
      agentMeta: { turnCompleted: true },
    },
    {
      id: 'm-gc-u2',
      clientId: 'm-gc-u2',
      role: 'user',
      content:
        'Prepare the v0.21 release metadata form and draft the announcement email for the engineering team.',
      createdAt: t0 + 45_000,
    },
    ...toolPair(
      'gc-call-form',
      t0 + 48_000,
      'mcp__cindy__ghost_call',
      {
        ghost_id: 'github',
        tool: 'release_form',
        args: { repo: 'makecindy/cindy', tag: 'v0.21.0' },
      },
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              xdt_card_id: 'form-release-notes',
              summary: 'Release form ready for v0.21.0.',
            }),
          },
        ],
      },
    ),
    ...toolPair(
      'gc-call-mail',
      t0 + 52_000,
      'mcp__cindy__ghost_call',
      {
        ghost_id: 'mail',
        tool: 'draft_mail',
        args: { to: ['eng@cindy.app'], subject: 'Cindy v0.21 release notes' },
      },
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              xdt_card_id: 'mail-draft-1',
              xdt_card_turn_end: true,
            }),
          },
        ],
      },
    ),
    {
      id: 'm-gc-a2',
      clientId: 'm-gc-a2',
      role: 'assistant',
      content:
        'Both the interactive release checklist form and the rich HTML announcement draft are ready below — edit fields live, insert attachments inline, or click Send to preview the 10-second undo countdown.',
      createdAt: t0 + 56_000,
      agentMeta: { turnCompleted: true },
    },
  ];
}

interface DemoCardState {
  deploy: {
    rev: number;
    jobsExpanded: boolean;
    deployJobExpanded: boolean;
    settingsOpen: boolean;
    notificationsEnabled: boolean;
    autoNotifyFailures: boolean;
    scope: 'run' | 'workflow';
    summaryModel: string | null;
    cancelled: boolean;
    refreshCount: number;
  };
  failed: {
    rev: number;
    detailsOpen: boolean;
    retriggered: boolean;
  };
  pr: {
    rev: number;
    settingsOpen: boolean;
    autoArchive: boolean;
    reviewers: string[];
    status: PrStatusResult;
  };
  releaseForm: {
    rev: number;
    published: boolean;
    values: Record<string, string>;
  };
  mail: {
    rev: number;
    state: 'draft' | 'sending' | 'sent' | 'deleted';
    sendDeadline: number | null;
    values: Record<string, string>;
  };
}

interface DemoLeaseState {
  pageId: string;
  pluginId: string;
  notifications: Array<{ id: string; text: string }>;
  confirms: PluginPageConfirm[];
  pendingConfirmAction: Map<string, () => void>;
}

const INITIAL_FORM_VALUES: Record<string, string> = {
  version: 'v0.21.0',
  channel: 'Stable',
  notify: 'Alice Lin <alice@cindy.app>, dev-leads@cindy.app',
  notes:
    'Adds Ghost Card interactive forms, rich HTML mail drafts with inline image preview, and multi-file HTML site preview.',
  rollback: 'Revert the release merge commit or disable nara.ghostForms in config.',
};

const INITIAL_MAIL_ATTACHMENTS = [
  {
    key: 'att-checklist',
    filename: 'release-checklist.pdf',
    bytes: 48_200,
    mimeType: 'application/pdf',
  },
  {
    key: 'att-banner',
    filename: 'latency-chart.png',
    bytes: 18_400,
    mimeType: 'image/png',
    previewUrl: DEMO_MAIL_BANNER_URL,
  },
];

const INITIAL_MAIL_VALUES: Record<string, string> = {
  to: 'Engineering <eng@cindy.app>, Alice Lin <alice@cindy.app>, Bob Chen <bob@cindy.app>',
  cc: 'release@cindy.app',
  bcc: '',
  subject: 'Cindy v0.21 — Ghost Forms, Mail Drafts & HTML Site Preview',
  bodyHtml:
    '<p>Hi team,</p><p><strong>Cindy v0.21</strong> is ready for rollout. Key additions:</p><ul><li>Interactive Ghost Card forms with live sync and recipient chips</li><li>Sandboxed rich HTML mail drafts with undo countdown</li><li>Multi-file local HTML site preview</li></ul><p><img src="cid:release-banner" alt="Relay latency chart" style="max-width:100%;height:auto;border-radius:6px"></p><p>Preview live at <a href="https://runcindy.com">runcindy.com</a>.</p>',
  body: 'Hi team, Cindy v0.21 is ready for rollout.',
  attachmentItems: JSON.stringify(INITIAL_MAIL_ATTACHMENTS),
};

export function createDemoGhostCardController(
  pushRemote: (deviceId: string, channel: string, payload: unknown) => void,
) {
  let mailSendTimer: ReturnType<typeof setTimeout> | null = null;
  let nextAttachSeq = 1;
  const state: DemoCardState = {
    deploy: {
      rev: 1,
      jobsExpanded: true,
      deployJobExpanded: true,
      settingsOpen: false,
      notificationsEnabled: false,
      autoNotifyFailures: true,
      scope: 'run',
      summaryModel: 'Claude Sonnet 4.5',
      cancelled: false,
      refreshCount: 0,
    },
    failed: {
      rev: 1,
      detailsOpen: true,
      retriggered: false,
    },
    pr: {
      rev: 1,
      settingsOpen: false,
      autoArchive: false,
      reviewers: ['xdanger'],
      status: {
        ok: true,
        owner: 'makecindy',
        repo: 'cindy',
        prNumber: 482,
        title: '#482 Native structured ghost tool cards',
        htmlUrl: 'https://github.com/makecindy/cindy/pull/482',
        branch: 'feat/nara-ghost-cards-core',
        status: 'open',
        unresolvedCount: 1,
        checks: { total: 4, passed: 4, failed: 0, pending: 0, skipped: 0 },
        mergeState: 'CLEAN',
        reviewDecision: 'APPROVED',
      },
    },
    releaseForm: {
      rev: 1,
      published: false,
      values: { ...INITIAL_FORM_VALUES },
    },
    mail: {
      rev: 1,
      state: 'draft',
      sendDeadline: null,
      values: { ...INITIAL_MAIL_VALUES },
    },
  };

  let nextLeaseSeq = 1;
  let nextNoticeSeq = 1;
  const leases = new Map<string, DemoLeaseState>();

  const pushCardChanged = (
    deviceId: string,
    sessionId: string,
    callId: string,
    revision: string,
  ) => {
    pushRemote(deviceId, REMOTE_RESOURCE_CHANGED_CHANNEL, {
      sessionId,
      collectionId: 'plugin-results',
      revision,
      resourceRefs: [
        {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify([sessionId, callId]),
        },
      ],
    });
  };

  const buildDeployCard = (sessionId: string): RemoteResource => {
    const d = state.deploy;
    const rev = `deploy-r${d.rev}`;
    const details: Array<Record<string, unknown>> = [];

    if (d.settingsOpen) {
      details.push({ action: 'actions:autoFail' });
      details.push({ text: 'Notification scope' });
      details.push({ action: 'actions:scope:run' });
      details.push({ action: 'actions:scope:workflow' });
      details.push({ text: 'Summary model' });
      details.push({ action: 'actions:model' });
      details.push({ action: 'actions:cancel' });
    } else if (d.jobsExpanded) {
      details.push({
        row: {
          status: 'success',
          lines: ['build-web'],
          end: '42s',
          level: 1,
        },
      });
      details.push({
        row: {
          status: 'success',
          lines: ['unit-tests'],
          end: '31s',
          level: 1,
        },
      });
      details.push({
        row: {
          status: d.cancelled ? 'cancelled' : 'running',
          lines: [
            'deploy-preview',
            d.cancelled ? 'Cancelled' : 'Running · Upload staging assets',
          ],
          end: d.cancelled ? 'cancelled' : `${18 + d.refreshCount * 4}s`,
          level: 1,
          action: 'actions:detailsteps:deploy',
          open: d.deployJobExpanded,
        },
      });
      if (d.deployJobExpanded) {
        details.push({
          row: { status: 'success', lines: ['Checkout repository'], end: '3s', level: 2 },
        });
        details.push({
          row: { status: 'success', lines: ['Build production bundle'], end: '11s', level: 2 },
        });
        details.push({
          row: {
            status: d.cancelled ? 'cancelled' : 'running',
            lines: ['Upload staging assets'],
            end: d.cancelled ? 'stopped' : `${4 + d.refreshCount * 4}s`,
            level: 2,
          },
        });
      }
      details.push({
        row: {
          status: d.cancelled ? 'skipped' : 'queued',
          lines: ['smoke-verify'],
          end: d.cancelled ? 'skipped' : 'queued',
          level: 1,
        },
      });
      details.push({
        text: `#912 · c8f41a2${d.refreshCount > 0 ? ` · synced ${d.refreshCount}×` : ''}`,
      });
      details.push({ action: 'actions:refresh' });
    }

    return {
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify([sessionId, 'gh-deploy-staging']),
      },
      display: { title: 'Deploy Staging' },
      links: [],
      revision: rev,
      blocks: [
        {
          id: 'text',
          primitive: 'markdown',
          fallbackMarkdown: `Deploy Staging\nmakecindy/cindy · main · #912`,
        },
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: rev,
            mail: null,
            legacyMail: false,
            mailUpload: false,
            form: null,
            ...(d.cancelled ? {} : { live: 'Live' }),
            items: [
              {
                id: 'link:0',
                label: 'Deploy Staging',
                url: 'https://github.com/makecindy/cindy/actions/runs/912',
                disabled: false,
              },
              {
                id: 'actions:settings',
                label: 'Actions settings',
                disabled: false,
                icon: 'settings',
                iconOnly: true,
                disclosure: d.settingsOpen ? 'open' : 'closed',
              },
              {
                id: 'actions:more',
                label: 'Details',
                disabled: false,
                disclosure: d.jobsExpanded ? 'open' : 'closed',
              },
              ...(!d.settingsOpen && d.jobsExpanded
                ? [
                    {
                      id: 'actions:detailsteps:deploy',
                      label: 'deploy-preview',
                      disabled: false,
                      disclosure: d.deployJobExpanded ? 'open' : 'closed',
                      zone: 'details',
                    },
                    {
                      id: 'actions:refresh',
                      label: 'Refresh',
                      disabled: false,
                      icon: 'refresh-cw',
                      zone: 'details',
                    },
                  ]
                : !d.settingsOpen
                  ? [
                      {
                        id: 'actions:refresh',
                        label: 'Refresh',
                        disabled: false,
                        icon: 'refresh-cw',
                        iconOnly: true,
                      },
                    ]
                  : [
                      {
                        id: 'actions:autoFail',
                        label: 'Notify on failure',
                        disabled: false,
                        zone: 'details',
                        toggle: {
                          on: d.autoNotifyFailures,
                          title: 'Notify on failure',
                          hint: 'Alert immediately if any step fails',
                        },
                      },
                      {
                        id: 'actions:scope:run',
                        label: 'Current run',
                        disabled: false,
                        selected: d.scope === 'run',
                        zone: 'details',
                      },
                      {
                        id: 'actions:scope:workflow',
                        label: 'All runs',
                        disabled: false,
                        selected: d.scope === 'workflow',
                        zone: 'details',
                      },
                      {
                        id: 'actions:model',
                        label: 'Summary model',
                        disabled: false,
                        modelSelect: true,
                        displayParts: d.summaryModel ? [d.summaryModel] : ['Default model'],
                        ...(d.summaryModel
                          ? {
                              clearAction: {
                                id: 'actions:model:clear',
                                label: 'Reset model',
                                selected: false,
                              },
                            }
                          : {}),
                        zone: 'details',
                      },
                      {
                        id: 'actions:cancel',
                        label: d.cancelled ? 'Cancelled' : 'Cancel run',
                        disabled: d.cancelled,
                        danger: true,
                        zone: 'details',
                      },
                    ]),
              {
                id: 'actions:follow',
                label: d.notificationsEnabled ? 'Notifications on' : 'Enable notifications',
                disabled: false,
                primary: !d.notificationsEnabled,
                selected: d.notificationsEnabled,
                icon: 'bell',
              },
            ],
            structured: {
              status: d.cancelled ? 'cancelled' : 'running',
              progress: {
                segments: d.cancelled
                  ? ['success', 'success', 'cancelled', 'skipped']
                  : ['success', 'success', 'running', 'queued'],
                lines: [
                  d.cancelled
                    ? '2 passed · 1 cancelled · 1 skipped'
                    : '2 / 4 jobs done · 1 running',
                  d.cancelled ? 'Run stopped by user' : 'deploy-preview · Upload staging assets',
                ],
                end: `1m ${24 + d.refreshCount * 4}s`,
              },
              ...(details.length > 0 ? { details } : {}),
            },
          },
        },
      ],
    };
  };

  const buildFailedCard = (sessionId: string): RemoteResource => {
    const f = state.failed;
    const rev = `failed-r${f.rev}`;
    return {
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify([sessionId, 'gh-release-check']),
      },
      display: { title: 'Release Check' },
      links: [],
      revision: rev,
      blocks: [
        {
          id: 'text',
          primitive: 'markdown',
          fallbackMarkdown: 'Release Check\nmakecindy/cindy · release/0.20',
        },
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: rev,
            mail: null,
            legacyMail: false,
            mailUpload: false,
            form: null,
            items: [
              {
                id: 'link:0',
                label: 'Release Check',
                url: 'https://github.com/makecindy/cindy/actions/runs/908',
                disabled: false,
              },
              {
                id: 'actions:more',
                label: 'Details',
                disabled: false,
                disclosure: f.detailsOpen ? 'open' : 'closed',
              },
              {
                id: 'actions:copy',
                label: 'Copy command',
                disabled: false,
                icon: 'copy',
                iconOnly: true,
                copy: 'pnpm --filter @cindy/nara test -- checkout.spec.ts',
              },
              {
                id: 'actions:rerun',
                label: f.retriggered ? 'Re-run queued' : 'Re-run failed',
                disabled: f.retriggered,
                icon: 'rotate-ccw',
              },
              {
                id: 'link:logs',
                label: 'View failure logs',
                url: 'https://github.com/makecindy/cindy/actions/runs/908/job/2',
                disabled: false,
                icon: 'file-text',
                primary: true,
              },
            ],
            structured: {
              status: f.retriggered ? 'queued' : 'failure',
              progress: {
                segments: f.retriggered
                  ? ['success', 'success', 'success', 'queued']
                  : ['success', 'success', 'success', 'failure'],
                lines: [f.retriggered ? '3 passed · 1 queued' : 'e2e-smoke · failed'],
                end: '3m 12s',
              },
              callout: f.retriggered
                ? ['Re-run queued', 'Waiting for an available Linux runner.']
                : ['Failed step: e2e-smoke', 'Timeout waiting for checkout confirmation banner.'],
              ...(f.detailsOpen
                ? {
                    details: [
                      { row: { status: 'success', lines: ['typecheck & lint'], end: '54s', level: 1 } },
                      {
                        row: {
                          status: f.retriggered ? 'queued' : 'failure',
                          lines: ['e2e-smoke'],
                          end: f.retriggered ? 'queued' : '2m 18s',
                          level: 1,
                        },
                      },
                    ],
                  }
                : {}),
            },
          },
        },
      ],
    };
  };

  const buildPrCard = (sessionId: string): RemoteResource => {
    const p = state.pr;
    const rev = `pr-r${p.rev}`;
    return {
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify([sessionId, 'gh-pr-482']),
      },
      display: { title: '#482 Native structured ghost tool cards' },
      links: [],
      revision: rev,
      blocks: [
        {
          id: 'text',
          primitive: 'markdown',
          fallbackMarkdown: `#482 Native structured ghost tool cards\nmakecindy/cindy · feat/nara-ghost-cards-core → nara · Reviewers: ${p.reviewers.join(', ')}`,
        },
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: rev,
            mail: null,
            legacyMail: false,
            mailUpload: false,
            form: null,
            live: 'Tracking',
            prStatus: [
              {
                key: 'makecindy/cindy#482',
                fallback: ['Checks passed', 'Approved'],
                status: p.status,
              },
            ],
            ...(p.settingsOpen
              ? {
                  prSettings: {
                    title: 'PR settings',
                    lines: ['Configure follow-up behavior for this pull request.'],
                  },
                }
              : {}),
            taskArchive: { auto: p.autoArchive },
            items: [
              {
                id: 'link:0',
                label: '#482 Native structured ghost tool cards',
                url: 'https://github.com/makecindy/cindy/pull/482',
                disabled: false,
                ...(p.status.ok ? { prState: p.status.status } : {}),
              },
              {
                id: 'prui:settings',
                label: 'PR settings',
                disabled: false,
              },
              ...(p.settingsOpen
                ? [
                    {
                      id: 'prset:archive',
                      label: 'Auto-archive on merge',
                      disabled: false,
                      toggle: {
                        on: p.autoArchive,
                        title: 'Auto-archive on merge',
                        hint: 'Archive this thread once all PRs merge',
                      },
                    },
                  ]
                : []),
              {
                id: 'link:session',
                label: 'Related thread',
                url: 'cindy://session/sess-stream',
                disabled: false,
              },
              {
                id: 'pr:copy',
                label: 'Copy URL',
                disabled: false,
                icon: 'copy',
                iconOnly: true,
                copy: 'https://github.com/makecindy/cindy/pull/482',
              },
              {
                id: 'pr:reviewer',
                label: 'Request review',
                prompt: 'GitHub handle',
                disabled: false,
                primary: true,
              },
            ],
          },
        },
      ],
    };
  };

  const buildPrSpawnCard = (sessionId: string): RemoteResource => ({
    ref: {
      collectionId: 'plugin-results',
      kind: 'card',
      id: JSON.stringify([sessionId, 'gh-pr-482::sp1']),
    },
    display: { title: 'Automated review checks' },
    links: [],
    revision: 'sp-r1',
    blocks: [
      {
        id: 'text',
        primitive: 'markdown',
        fallbackMarkdown: 'Automated review checks\nSpawned summary · 2 passed · 1 waiting',
      },
      {
        id: 'actions',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          pluginId: 'github',
          revision: 'sp-r1',
          mail: null,
          legacyMail: false,
          mailUpload: false,
          form: null,
          items: [
            {
              id: 'link:remote-session',
              label: 'Linux release digest',
              url: 'cindy://session/sess-sched?device=runner-linux',
              disabled: false,
              zone: 'details',
            },
          ],
          structured: {
            status: 'success',
            details: [
              { row: { status: 'success', lines: ['DCO sign-off'], end: 'passed', level: 1 } },
              {
                row: {
                  status: 'success',
                  lines: ['i18n glossary parity (12 locales)'],
                  end: 'passed',
                  level: 1,
                },
              },
              {
                row: {
                  status: 'waiting',
                  lines: ['1 review comment open'],
                  end: 'review',
                  level: 1,
                },
              },
              {
                row: {
                  lines: ['Linux release digest'],
                  end: 'Linux Build Box',
                  level: 1,
                  action: 'link:remote-session',
                },
              },
            ],
          },
        },
      },
    ],
  });

  const buildReleaseFormCard = (sessionId: string): RemoteResource => {
    const f = state.releaseForm;
    const rev = `form-r${f.rev}`;
    return {
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify([sessionId, 'form-release-notes']),
      },
      display: { title: 'Release checklist · v0.21' },
      links: [],
      revision: rev,
      blocks: [
        {
          id: 'text',
          primitive: 'markdown',
          fallbackMarkdown: f.published
            ? `Release checklist · ${f.values.version}\nPublished to ${f.values.channel}`
            : `Release checklist · ${f.values.version}\nEdits sync live before publishing`,
        },
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: rev,
            mail: null,
            legacyMail: false,
            mailUpload: false,
            changeAction: 'form:change',
            form: [
              { name: 'version', label: 'Version', value: f.values.version ?? '', row: 'meta' },
              { name: 'channel', label: 'Channel', value: f.values.channel ?? '', row: 'meta' },
              {
                name: 'notify',
                label: 'Notify',
                value: f.values.notify ?? '',
                kind: 'recipients',
              },
              {
                name: 'notes',
                label: 'Release notes',
                value: f.values.notes ?? '',
                multiline: true,
              },
              {
                name: 'rollback',
                label: 'Rollback plan',
                value: f.values.rollback ?? '',
                multiline: true,
                collapsed: true,
              },
            ],
            items: [
              {
                id: 'form:reset',
                label: 'Reset',
                disabled: false,
              },
              {
                id: 'form:submit',
                label: f.published ? 'Published' : 'Publish release',
                disabled: f.published,
                primary: true,
                submit: true,
              },
            ],
          },
        },
      ],
    };
  };

  const buildMailDraftCard = (sessionId: string): RemoteResource => {
    const m = state.mail;
    const rev = `mail-r${m.rev}`;
    const fields = [
      { name: 'to', label: 'To', value: m.values.to ?? '', kind: 'recipients' as const },
      { name: 'cc', label: 'Cc', value: m.values.cc ?? '', kind: 'recipients' as const },
      {
        name: 'bcc',
        label: 'Bcc',
        value: m.values.bcc ?? '',
        kind: 'recipients' as const,
        collapsed: true,
      },
      { name: 'subject', label: 'Subject', value: m.values.subject ?? '' },
      { name: 'bodyHtml', label: 'Body', value: m.values.bodyHtml ?? '', kind: 'mail-html' as const },
      { name: 'body', label: 'Body', value: m.values.body ?? '', kind: 'hidden' as const },
      {
        name: 'attachmentItems',
        label: 'Attachments',
        value: m.values.attachmentItems ?? '[]',
        kind: 'mail-attachments' as const,
      },
    ];
    let attachmentNames: string[] = [];
    try {
      const parsed = JSON.parse(m.values.attachmentItems ?? '[]') as Array<{ filename?: string }>;
      attachmentNames = parsed.map((entry) => entry.filename ?? '').filter(Boolean);
    } catch {
    }
    const items =
      m.state === 'draft'
        ? [
            {
              id: `mail:delete:${DEMO_MAIL_KEY}`,
              label: 'Discard',
              disabled: false,
              danger: true,
            },
            {
              id: `mail:send:${DEMO_MAIL_KEY}`,
              label: 'Send',
              disabled: false,
              primary: true,
              submit: true,
            },
          ]
        : m.state === 'sending'
          ? [
              {
                id: `mail:cancel:${DEMO_MAIL_KEY}`,
                label: 'Cancel',
                disabled: false,
              },
              {
                id: `mail:now:${DEMO_MAIL_KEY}`,
                label: 'Send now',
                disabled: false,
                primary: true,
              },
            ]
          : m.state === 'sent'
            ? [
                {
                  id: `mail:continue:${DEMO_MAIL_KEY}`,
                  label: 'Edit copy',
                  disabled: false,
                },
              ]
            : [];

    return {
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify([sessionId, 'mail-draft-1']),
      },
      display: { title: m.values.subject || 'Email draft' },
      links: [],
      revision: rev,
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'mail',
            revision: rev,
            legacyMail: false,
            mailUpload: m.state === 'draft',
            changeAction: `mail:change:${DEMO_MAIL_KEY}`,
            form: fields,
            mail: {
              accountId: 'work',
              draftId: 'draft-42',
              key: DEMO_MAIL_KEY,
              from: 'Alex <alex@cindy.app>',
              fromLabel: 'From',
              fields,
              attachments: attachmentNames,
              images: [{ cid: 'release-banner', url: DEMO_MAIL_BANNER_URL }],
              state: m.state,
              status:
                m.state === 'sent'
                  ? 'Sent'
                  : m.state === 'deleted'
                    ? 'Draft discarded'
                    : m.state === 'sending'
                      ? 'Sending…'
                      : 'Draft',
              sendLabel: 'Send',
              sendingLabel: 'Sending…',
              continueLabel: 'Edit copy',
              deleteLabel: 'Discard',
              ...(m.state === 'sending' && m.sendDeadline
                ? {
                    pendingSend: {
                      deadline: m.sendDeadline,
                      label: 'Sending in {seconds}s',
                      cancelLabel: 'Cancel',
                      sendNowLabel: 'Send now',
                    },
                  }
                : {}),
            },
            items,
          },
        },
      ],
    };
  };

  const handleGet = (
    _deviceId: string,
    request: RemoteResourceGetRequest,
  ): RemoteResource | null | undefined => {
    const { collectionId, kind, id } = request.ref;
    if (collectionId === 'plugin-identities' && kind === 'plugin') {
      try {
        const pair = JSON.parse(id) as [string, string];
        if (pair[1] === 'github' || pair[1].includes('github')) {
          return {
            ref: request.ref,
            display: { title: 'GitHub' },
            links: [],
            revision: 'id-gh-1',
            blocks: [
              {
                id: 'icon',
                primitive: 'image',
                fallbackMarkdown: '',
                data: { url: GITHUB_ICON_PNG },
              },
            ],
          };
        }
        if (pair[1] === 'mail' || pair[1].includes('mail')) {
          return {
            ref: request.ref,
            display: { title: 'Mail' },
            links: [],
            revision: 'id-mail-1',
            blocks: [
              {
                id: 'icon',
                primitive: 'image',
                fallbackMarkdown: '',
                data: { url: MAIL_ICON_PNG },
              },
            ],
          };
        }
      } catch {
      }
      return null;
    }
    if (collectionId !== 'plugin-results' || kind !== 'card') return undefined;
    try {
      const pair = JSON.parse(id) as [string, string];
      const [sessionId, callId] = pair;
      if (callId === 'gh-deploy-staging') return buildDeployCard(sessionId);
      if (callId === 'gh-release-check') return buildFailedCard(sessionId);
      if (callId === 'gh-pr-482') return buildPrCard(sessionId);
      if (callId === 'gh-pr-482::sp1') return buildPrSpawnCard(sessionId);
      if (callId === 'form-release-notes') return buildReleaseFormCard(sessionId);
      if (callId === 'mail-draft-1') return buildMailDraftCard(sessionId);
    } catch {
    }
    return null;
  };

  const handleList = (
    _deviceId: string,
    request: RemoteCollectionListRequest,
  ): RemoteCollectionListResponse | undefined => {
    if (request.collectionId !== 'plugin-results') return undefined;
    if (typeof request.query === 'string') {
      try {
        const pair = JSON.parse(request.query) as [string, string];
        if (pair[1] === 'gh-pr-482') {
          return {
            collectionId: 'plugin-results',
            revision: '1',
            items: [
              {
                ref: {
                  collectionId: 'plugin-results',
                  kind: 'card',
                  id: JSON.stringify([pair[0], 'gh-pr-482::sp1']),
                },
                display: { title: 'Automated review checks' },
                links: [],
                revision: 'sp-r1',
              },
            ],
          };
        }
      } catch {
      }
    }
    return { collectionId: 'plugin-results', revision: '1', items: [] };
  };

  const handleInvoke = (
    deviceId: string,
    request: RemoteActionInvokeRequest,
  ): RemoteActionInvokeResponse | undefined => {
    const collectionId = request.resourceRef?.collectionId ?? request.collectionId;
    const id = request.resourceRef?.id ?? '';
    const input = (request.input ?? {}) as Record<string, unknown>;

    if (collectionId === PLUGIN_COLLECTION) {
      if (request.actionId === 'open-interaction') {
        const pageId = `demo-page-${nextLeaseSeq++}`;
        leases.set(pageId, {
          pageId,
          pluginId: id,
          notifications: [],
          confirms: [],
          pendingConfirmAction: new Map(),
        });
        return { effects: [], result: { pageId } };
      }
      const pageId = typeof input.pageId === 'string' ? input.pageId : '';
      const lease = leases.get(pageId);
      if (request.actionId === 'poll') {
        if (!lease) {
          throw Object.assign(new Error('NOT_FOUND: Plugin page closed'), { code: 'NOT_FOUND' });
        }
        const poll: PluginPagePoll = {
          events: [],
          notifications: [...lease.notifications],
          confirms: [...lease.confirms],
        };
        lease.notifications = [];
        return { effects: [], result: poll };
      }
      if (request.actionId === 'answer') {
        const confirmId =
          typeof input.confirmId === 'string'
            ? input.confirmId
            : typeof input.id === 'string'
              ? input.id
              : '';
        const confirmed = input.confirmed === true;
        if (lease) {
          lease.confirms = lease.confirms.filter((c) => c.id !== confirmId);
          const fn = lease.pendingConfirmAction.get(confirmId);
          lease.pendingConfirmAction.delete(confirmId);
          if (confirmed && fn) fn();
        }
        return { effects: [] };
      }
      if (request.actionId === 'answer-model-picker') {
        const accepted =
          'route' in input &&
          (input.route === null || (typeof input.route === 'object' && input.route !== null));
        return { effects: [], result: { handled: true, accepted } };
      }
      if (request.actionId === 'suspend') {
        if (lease) {
          lease.confirms = [];
          lease.notifications = [];
          lease.pendingConfirmAction.clear();
        }
        return { effects: [] };
      }
      if (request.actionId === 'close') {
        leases.delete(pageId);
        return { effects: [] };
      }
      return { effects: [] };
    }

    if (collectionId !== 'plugin-results') return undefined;
    const pair = JSON.parse(id) as [string, string];
    const [sessionId, callId] = pair;
    const pageId = typeof input.pageId === 'string' ? input.pageId : '';
    const lease = leases.get(pageId);
    const notify = (text: string) => {
      if (lease) {
        lease.notifications.push({ id: `n-${nextNoticeSeq++}`, text });
      }
    };

    if (callId === 'gh-deploy-staging') {
      switch (request.actionId) {
        case 'actions:settings':
          state.deploy.settingsOpen = !state.deploy.settingsOpen;
          break;
        case 'actions:more':
          state.deploy.jobsExpanded = !state.deploy.jobsExpanded;
          break;
        case 'actions:detailsteps:deploy':
          state.deploy.deployJobExpanded = !state.deploy.deployJobExpanded;
          break;
        case 'actions:follow':
          state.deploy.notificationsEnabled = !state.deploy.notificationsEnabled;
          notify(
            state.deploy.notificationsEnabled
              ? 'Workflow notifications enabled'
              : 'Workflow notifications paused',
          );
          break;
        case 'actions:autoFail':
          state.deploy.autoNotifyFailures = !state.deploy.autoNotifyFailures;
          break;
        case 'actions:scope:run':
          state.deploy.scope = 'run';
          break;
        case 'actions:scope:workflow':
          state.deploy.scope = 'workflow';
          break;
        case 'actions:model': {
          const sel = input.modelSelection as PluginModelSelection | undefined;
          if (sel?.model) {
            state.deploy.summaryModel = sel.model;
            notify(`Summary model set to ${sel.model}`);
          }
          break;
        }
        case 'actions:model:clear':
          state.deploy.summaryModel = null;
          notify('Summary model reset');
          break;
        case 'actions:refresh':
          state.deploy.refreshCount += 1;
          notify('Workflow status refreshed');
          break;
        case 'actions:cancel': {
          if (lease) {
            const confirmId = `confirm-${nextNoticeSeq++}`;
            lease.confirms.push({
              id: confirmId,
              pluginId: 'github',
              title: 'Cancel Deploy Staging?',
              body: 'This cancels run #912 and skips smoke-verify.',
              confirmText: 'Cancel run',
              cancelText: 'Keep running',
              danger: true,
              expiresAt: Date.now() + 60_000,
            });
            lease.pendingConfirmAction.set(confirmId, () => {
              state.deploy.cancelled = true;
              state.deploy.settingsOpen = false;
              state.deploy.rev += 1;
              notify('Run #912 cancelled');
              pushCardChanged(deviceId, sessionId, callId, `deploy-r${state.deploy.rev}`);
            });
          }
          return { effects: [] };
        }
      }
      state.deploy.rev += 1;
      pushCardChanged(deviceId, sessionId, callId, `deploy-r${state.deploy.rev}`);
      return { effects: [] };
    }

    if (callId === 'gh-release-check') {
      if (request.actionId === 'actions:more') {
        state.failed.detailsOpen = !state.failed.detailsOpen;
      } else if (request.actionId === 'actions:rerun') {
        state.failed.retriggered = true;
        notify('Re-run queued for failed jobs');
      }
      state.failed.rev += 1;
      pushCardChanged(deviceId, sessionId, callId, `failed-r${state.failed.rev}`);
      return { effects: [] };
    }

    if (callId === 'gh-pr-482') {
      if (request.actionId === 'prui:settings') {
        state.pr.settingsOpen = !state.pr.settingsOpen;
      } else if (request.actionId === 'prset:archive') {
        state.pr.autoArchive = !state.pr.autoArchive;
        notify(state.pr.autoArchive ? 'Auto-archive enabled' : 'Auto-archive disabled');
      } else if (request.actionId === 'pr:reviewer' && typeof input.prompt === 'string') {
        const reviewer = input.prompt.trim().replace(/^@/, '');
        if (reviewer && !state.pr.reviewers.includes(reviewer)) {
          state.pr.reviewers.push(reviewer);
        }
        notify(`Requested review from @${reviewer}`);
      }
      state.pr.rev += 1;
      pushCardChanged(deviceId, sessionId, callId, `pr-r${state.pr.rev}`);
      return { effects: [] };
    }

    if (callId === 'form-release-notes') {
      const incomingValues =
        input.formValues && typeof input.formValues === 'object'
          ? (input.formValues as Record<string, string>)
          : null;
      if (request.actionId === 'form:change' && incomingValues) {
        state.releaseForm.values = { ...state.releaseForm.values, ...incomingValues };
        state.releaseForm.published = false;
      } else if (request.actionId === 'form:reset') {
        state.releaseForm.values = { ...INITIAL_FORM_VALUES };
        state.releaseForm.published = false;
        notify('Release form reset');
      } else if (request.actionId === 'form:submit') {
        if (incomingValues) {
          state.releaseForm.values = { ...state.releaseForm.values, ...incomingValues };
        }
        state.releaseForm.published = true;
        notify(`Release ${state.releaseForm.values.version} published`);
      }
      state.releaseForm.rev += 1;
      pushCardChanged(deviceId, sessionId, callId, `form-r${state.releaseForm.rev}`);
      return { effects: [] };
    }

    if (callId === 'mail-draft-1') {
      const incomingValues =
        input.formValues && typeof input.formValues === 'object'
          ? (input.formValues as Record<string, string>)
          : null;
      const clearSendTimer = () => {
        if (mailSendTimer) {
          clearTimeout(mailSendTimer);
          mailSendTimer = null;
        }
      };
      if (request.actionId === `mail:change:${DEMO_MAIL_KEY}` && incomingValues) {
        state.mail.values = { ...state.mail.values, ...incomingValues };
      } else if (request.actionId === `mail:attach:${DEMO_MAIL_KEY}`) {
        if (incomingValues) state.mail.values = { ...state.mail.values, ...incomingValues };
        const att = input.mailAttachment as { name?: string; url?: string } | undefined;
        if (att?.name) {
          let existing: Array<Record<string, unknown>> = [];
          try {
            existing = JSON.parse(state.mail.values.attachmentItems ?? '[]');
          } catch {
          }
          existing.push({
            key: `att-upload-${nextAttachSeq++}`,
            filename: att.name,
            bytes: 12_400,
          });
          state.mail.values.attachmentItems = JSON.stringify(existing);
          notify(`Attached ${att.name}`);
        }
      } else if (request.actionId === `mail:send:${DEMO_MAIL_KEY}`) {
        if (incomingValues) state.mail.values = { ...state.mail.values, ...incomingValues };
        clearSendTimer();
        state.mail.state = 'sending';
        state.mail.sendDeadline = Date.now() + 10_000;
        mailSendTimer = setTimeout(() => {
          mailSendTimer = null;
          if (state.mail.state !== 'sending') return;
          state.mail.state = 'sent';
          state.mail.sendDeadline = null;
          state.mail.rev += 1;
          pushCardChanged(deviceId, sessionId, callId, `mail-r${state.mail.rev}`);
        }, 10_000);
      } else if (request.actionId === `mail:cancel:${DEMO_MAIL_KEY}`) {
        clearSendTimer();
        state.mail.state = 'draft';
        state.mail.sendDeadline = null;
        notify('Send cancelled');
      } else if (request.actionId === `mail:now:${DEMO_MAIL_KEY}`) {
        clearSendTimer();
        state.mail.state = 'sent';
        state.mail.sendDeadline = null;
        notify('Email sent');
      } else if (request.actionId === `mail:continue:${DEMO_MAIL_KEY}`) {
        clearSendTimer();
        state.mail.state = 'draft';
        state.mail.sendDeadline = null;
      } else if (request.actionId === `mail:delete:${DEMO_MAIL_KEY}`) {
        clearSendTimer();
        state.mail.state = 'deleted';
        state.mail.sendDeadline = null;
        notify('Draft discarded');
      }
      state.mail.rev += 1;
      pushCardChanged(deviceId, sessionId, callId, `mail-r${state.mail.rev}`);
      return { effects: [] };
    }

    return { effects: [] };
  };

  const applyPrStatus = (status: PrStatusResult): void => {
    if (prStatusKey(status) !== 'github:github.com/makecindy/cindy#482') return;
    state.pr.status = status;
    state.pr.rev += 1;
  };

  const getPrStatus = (): PrStatusResult => state.pr.status;

  return {
    handleGet,
    handleList,
    handleInvoke,
    applyPrStatus,
    getPrStatus,
  };
}
