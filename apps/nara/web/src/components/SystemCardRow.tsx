import { useContext, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowRight,
  ArrowUpRight,
  Bot,
  Check,
  ChevronRight,
  CircleHelp,
  Coins,
  Copy,
  FileText,
  FolderOpen,
  GraduationCap,
  HelpCircle,
  Import,
  Info,
  Layers,
  MessageSquare,
  Phone,
  Plug,
  SearchCheck,
  ShieldCheck,
  Sparkles,
  Target,
  Terminal,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { IMPORT_SOURCE_NAMES, type ImportSourceKey } from '@cindy/maker-shared/import-source-marks';
import {
  summarizeContextTextEstimate,
  summarizeContextUsage,
} from '@cindy/maker-shared/session-controls';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { resolveFilePreviewTarget, type FilePreviewTarget } from '../filePreview';
import { useI18n, type MessageKey } from '../i18n';
import {
  ArchivedThreadLookupContext,
  BuddyLookupContext,
  sessionDeepLinkHref,
} from '../messageLinks';
import { asRecord } from '../record';
import {
  formatContextTokens,
  formatSystemDuration,
  readBotCollaborationFromCardData,
  readBotDirectMessageFromCardData,
  readVoiceCallFromCardData,
  type TranscriptSystemCard,
} from '../transcript/systemCards';
import { MarkdownProse, type MarkdownMediaContext } from './MarkdownProse';
import { NaraLink } from './NaraLink';

export interface SystemCardRowProps {
  itemKey: string;
  clientId?: string;
  card: TranscriptSystemCard;
  executorId: string;
  executorOnline: boolean;
  workingDir?: string | null;
  projectDir?: string | null;
  sessionId?: string | null;
  remoteHostId?: string | null;
  visible?: boolean;
  canEnableOrcaTeam?: boolean;
  orcaTeamActive?: boolean;
  onEnableOrcaTeam?: () => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
  mediaContext?: MarkdownMediaContext;
}

function readStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function basenameOf(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function isCssColor(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^(#[0-9a-fA-F]{3,8}|rgb\(|rgba\(|hsl\(|hsla\(|var\(--)/.test(value.trim())
  );
}

function contextBarColor(name: string, color?: string): string {
  if (name === 'Free space') return 'var(--nara-border-strong)';
  if (isCssColor(color)) return color;
  if (name.includes('buffer') || name.includes('deferred')) return 'var(--nara-fg-muted)';
  if (name.includes('System prompt')) return 'var(--nara-blue)';
  if (name.includes('tools')) return 'var(--nara-amber)';
  if (name.includes('Messages')) return 'var(--nara-green)';
  if (name.includes('Memory')) return 'var(--nara-tag-purple)';
  return 'var(--nara-fg-secondary)';
}

function SessionLinkButton({
  targetSessionId,
  executorId,
  label,
}: {
  targetSessionId: string;
  executorId: string;
  label: string;
}) {
  const isArchived = useContext(ArchivedThreadLookupContext);
  const buddies = useContext(BuddyLookupContext);
  const href = sessionDeepLinkHref(
    { sessionId: targetSessionId, deviceId: executorId, messageClientId: null },
    executorId,
    isArchived,
    undefined,
    buddies,
  );
  if (!href) return null;
  return (
    <NaraLink href={href} className="nara-syscard-link" title={label}>
      <span>{label}</span>
      <ArrowUpRight size={12} aria-hidden="true" />
    </NaraLink>
  );
}

function DividerCard({
  icon,
  label,
  detail,
  title,
  expandableContent,
  itemKey,
  clientId,
  cardType,
}: {
  icon: React.ReactNode;
  label: string;
  detail?: string;
  title?: string;
  expandableContent?: string;
  itemKey: string;
  clientId?: string;
  cardType: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const canExpand = Boolean(expandableContent?.trim());
  return (
    <div
      className="nara-syscard-divider-wrap"
      data-transcript-key={itemKey}
      data-message-client-id={clientId}
      data-system-card={cardType}
    >
      <div className="nara-syscard-divider" role={canExpand ? undefined : 'separator'} aria-label={canExpand ? undefined : label}>
        <span className="nara-syscard-divider-line" aria-hidden="true" />
        {canExpand ? (
          <button
            type="button"
            className="nara-syscard-divider-pill is-interactive"
            aria-expanded={expanded}
            title={title || label}
            onClick={() => setExpanded((v) => !v)}
          >
            {icon}
            <span>{label}</span>
            {detail && (
              <>
                <span className="nara-syscard-sep" aria-hidden="true">·</span>
                <span className="nara-syscard-divider-meta">{detail}</span>
              </>
            )}
            <ChevronRight
              size={11}
              className={`nara-syscard-chevron ${expanded ? 'is-open' : ''}`}
              aria-hidden="true"
            />
          </button>
        ) : (
          <span className="nara-syscard-divider-pill" title={title || label}>
            {icon}
            <span>{label}</span>
            {detail && (
              <>
                <span className="nara-syscard-sep" aria-hidden="true">·</span>
                <span className="nara-syscard-divider-meta">{detail}</span>
              </>
            )}
          </span>
        )}
        <span className="nara-syscard-divider-line" aria-hidden="true" />
      </div>
      {canExpand && expanded && (
        <div className="nara-syscard-divider-detail">
          <pre className="nara-syscard-pre">{expandableContent}</pre>
        </div>
      )}
    </div>
  );
}

function HelpCard({ card }: { card: TranscriptSystemCard }) {
  const { t } = useI18n();
  const commands = Array.isArray(card.data.commands)
    ? card.data.commands
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => Boolean(entry && readStr(entry.name || entry.cmd)))
    : [];
  const groups = Array.isArray(card.data.groups)
    ? card.data.groups.map((g) => asRecord(g)).filter((g): g is Record<string, unknown> => g !== null)
    : [];

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        <HelpCircle size={13} className="nara-syscard-icon" aria-hidden="true" />
        <span className="nara-syscard-title">{t('systemCard.help.title')}</span>
      </div>
      {groups.length > 0 ? (
        <div className="nara-syscard-groups">
          {groups.map((group, gi) => {
            const label = readStr(group.label) || readStr(group.title);
            const items = Array.isArray(group.items) ? group.items : [];
            return (
              <div key={`${label}-${gi}`} className="nara-syscard-group">
                {label && <div className="nara-syscard-group-label">{label}</div>}
                <div className="nara-syscard-list">
                  {items.map((item, ii) => {
                    const rec = asRecord(item);
                    const cmd = readStr(rec?.cmd) || readStr(rec?.name);
                    const desc = readStr(rec?.desc) || readStr(rec?.description);
                    if (!cmd && !desc) return null;
                    return (
                      <div key={`${cmd}-${ii}`} className="nara-syscard-kv">
                        <code className="nara-syscard-code">{cmd.startsWith('/') ? cmd : `/${cmd}`}</code>
                        {desc && <span className="nara-syscard-muted">{desc}</span>}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : commands.length > 0 ? (
        <div className="nara-syscard-list">
          {commands.map((cmd, idx) => {
            const name = readStr(cmd.name) || readStr(cmd.cmd);
            const desc = readStr(cmd.description) || readStr(cmd.desc);
            return (
              <div key={`${name}-${idx}`} className="nara-syscard-kv">
                <code className="nara-syscard-code">{name.startsWith('/') ? name : `/${name}`}</code>
                {desc && <span className="nara-syscard-muted">{desc}</span>}
              </div>
            );
          })}
        </div>
      ) : card.fallbackText ? (
        <div className="nara-syscard-text">{card.fallbackText}</div>
      ) : null}
    </div>
  );
}

function CostCard({ card }: { card: TranscriptSystemCard }) {
  const { t } = useI18n();
  const data = card.data;
  const rows: Array<{ label: string; value: string }> = [];
  const totalCost = readNum(data.totalCostUsd ?? data.totalCost ?? data.costUsd);
  const inputTokens = readNum(data.totalInputTokens ?? data.inputTokens);
  const outputTokens = readNum(data.totalOutputTokens ?? data.outputTokens);
  const cacheRead = readNum(data.cacheReadTokens);
  const cacheCreate = readNum(data.cacheCreateTokens);
  const totalTokens = readNum(data.totalTokens ?? data.totalTokenUsage);
  const turns = readNum(data.turns);
  const model = readStr(data.model);
  const detail = readStr(data.detail);

  if (totalCost !== undefined) rows.push({ label: t('systemCard.cost.total'), value: `$${totalCost.toFixed(4)}` });
  if (totalTokens !== undefined) rows.push({ label: t('systemCard.cost.tokens'), value: formatCompactTokens(totalTokens) });
  if (inputTokens !== undefined) rows.push({ label: t('systemCard.cost.input'), value: formatCompactTokens(inputTokens) });
  if (outputTokens !== undefined) rows.push({ label: t('systemCard.cost.output'), value: formatCompactTokens(outputTokens) });
  if (cacheRead !== undefined && cacheRead > 0) rows.push({ label: t('systemCard.cost.cacheRead'), value: formatCompactTokens(cacheRead) });
  if (cacheCreate !== undefined && cacheCreate > 0) rows.push({ label: t('systemCard.cost.cacheWrite'), value: formatCompactTokens(cacheCreate) });
  if (turns !== undefined && turns > 0) rows.push({ label: t('systemCard.cost.turns'), value: String(turns) });
  if (model) rows.push({ label: t('systemCard.status.model'), value: model });

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        <Coins size={13} className="nara-syscard-icon" aria-hidden="true" />
        <span className="nara-syscard-title">{t('systemCard.cost.title')}</span>
      </div>
      {rows.length > 0 ? (
        <div className="nara-syscard-list">
          {rows.map((row) => (
            <div key={row.label} className="nara-syscard-kv">
              <span className="nara-syscard-muted">{row.label}</span>
              <span className="nara-syscard-val">{row.value}</span>
            </div>
          ))}
        </div>
      ) : detail || card.fallbackText ? (
        <div className="nara-syscard-text">{detail || card.fallbackText}</div>
      ) : (
        <div className="nara-syscard-muted">{t('systemCard.cost.unavailable')}</div>
      )}
    </div>
  );
}

const CONTEXT_LOCALIZER_KEY_MAP: Readonly<Record<string, MessageKey>> = {
  'session.presentation.controls.context.title': 'systemCard.context.title',
  'session.presentation.controls.context.unavailable': 'systemCard.context.unavailable',
  'session.presentation.controls.context.estimate.title': 'systemCard.context.estimate.title',
  'session.presentation.controls.context.estimate.note': 'systemCard.context.estimate.note',
  'session.presentation.controls.context.estimate.delivery': 'systemCard.context.estimate.delivery',
  'session.presentation.controls.context.estimate.host': 'systemCard.context.estimate.host',
  'session.presentation.controls.context.estimate.plugins': 'systemCard.context.estimate.plugins',
  'session.presentation.controls.context.estimate.memoryRules': 'systemCard.context.estimate.memoryRules',
  'session.presentation.controls.context.estimate.memoryIndex': 'systemCard.context.estimate.memoryIndex',
  'session.presentation.controls.context.estimate.profile': 'systemCard.context.estimate.profile',
  'session.presentation.controls.context.estimate.user': 'systemCard.context.estimate.user',
  'session.presentation.controls.context.estimate.directories': 'systemCard.context.estimate.directories',
  'session.presentation.controls.context.estimate.native': 'systemCard.context.estimate.native',
  'session.presentation.controls.context.estimate.skills': 'systemCard.context.estimate.skills',
  'session.presentation.controls.context.estimate.project': 'systemCard.context.estimate.project',
  'session.presentation.controls.context.estimate.tools': 'systemCard.context.estimate.tools',
  'session.presentation.controls.context.estimate.messages': 'systemCard.context.estimate.messages',
  'session.presentation.controls.context.estimate.other': 'systemCard.context.estimate.other',
};

const CONTEXT_CATEGORY_KEY_MAP: Readonly<Record<string, MessageKey>> = {
  'System prompt': 'systemCard.context.category.systemPrompt',
  'System tools': 'systemCard.context.category.systemTools',
  '[ANT-ONLY] System tools': 'systemCard.context.category.systemTools',
  'MCP tools': 'systemCard.context.category.mcpTools',
  'MCP tools (deferred)': 'systemCard.context.category.mcpToolsDeferred',
  'System tools (deferred)': 'systemCard.context.category.systemToolsDeferred',
  'Custom agents': 'systemCard.context.category.customAgents',
  'Memory files': 'systemCard.context.category.memoryFiles',
  Skills: 'systemCard.context.category.skills',
  Messages: 'systemCard.context.category.messages',
  'Autocompact buffer': 'systemCard.context.category.autocompactBuffer',
  'Compact buffer': 'systemCard.context.category.compactBuffer',
  'Free space': 'systemCard.context.category.freeSpace',
};

function ContextCard({ card }: { card: TranscriptSystemCard }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const localizeCategory = (name: string) => {
    const key = CONTEXT_CATEGORY_KEY_MAP[name];
    return key ? t(key) : name;
  };
  const usage = asRecord(card.data.usage) ?? card.data;
  const errorText = readStr(card.data.error);

  const rawCategories = Array.isArray(usage.categories) ? usage.categories : [];
  const categories = rawCategories
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && readStr(entry.name)))
    .map((entry) => ({
      name: readStr(entry.name),
      tokens: readNum(entry.tokens) ?? 0,
      color: typeof entry.color === 'string' ? entry.color : undefined,
      isDeferred: entry.isDeferred === true,
    }));

  const totalTokens = readNum(usage.totalTokens ?? usage.usedTokens ?? usage.contextTokens) ?? 0;
  const rawMaxTokens =
    readNum(usage.rawMaxTokens ?? usage.maxTokens ?? usage.maxContextTokens ?? usage.contextWindow) ?? 0;
  const legacyPercent = readNum(usage.percent);
  const percentage = readNum(usage.percentage ?? usage.contextPercent);
  const pct =
    legacyPercent !== undefined
      ? Math.min(100, Math.max(0, legacyPercent > 1 ? legacyPercent : legacyPercent * 100))
      : percentage !== undefined
        ? Math.min(100, Math.max(0, percentage))
        : rawMaxTokens > 0
          ? Math.min(100, Math.max(0, (totalTokens / rawMaxTokens) * 100))
          : 0;
  const model = readStr(usage.model);
  const contextLocalizer = useMemo<NonNullable<Parameters<typeof summarizeContextUsage>[1]>>(
    () => ({
      translate: (key, fallback) => {
        const mapped = CONTEXT_LOCALIZER_KEY_MAP[key];
        return mapped ? t(mapped) : fallback;
      },
    }),
    [t],
  );
  const summarized = useMemo(() => {
    if (categories.length > 0 || errorText) return null;
    const summary = summarizeContextUsage(usage, contextLocalizer);
    const rows = model ? summary.rows.filter((row) => row.label !== 'model') : summary.rows;
    return { ...summary, rows };
  }, [categories.length, errorText, usage, contextLocalizer, model]);
  const estimateRows = useMemo(
    () => (summarized ? [] : summarizeContextTextEstimate(usage.textEstimate, contextLocalizer)),
    [summarized, usage.textEstimate, contextLocalizer],
  );
  const hasStructured = categories.length > 0 || totalTokens > 0 || rawMaxTokens > 0;

  if (errorText) {
    return (
      <div className="nara-syscard">
        <div className="nara-syscard-head">
          <Layers size={13} className="nara-syscard-icon" aria-hidden="true" />
          <span className="nara-syscard-title">{t('systemCard.context.title')}</span>
        </div>
        <div className="nara-syscard-error-text">{errorText}</div>
      </div>
    );
  }

  const canExpand = categories.length > 0 || estimateRows.length > 0 || Boolean(model) || (summarized?.rows.length ?? 0) > 0;
  const summaryLabel = hasStructured
    ? rawMaxTokens > 0
      ? `${formatContextTokens(totalTokens)} / ${formatContextTokens(rawMaxTokens)} · ${Math.round(pct)}%`
      : formatContextTokens(totalTokens)
    : summarized?.detail ?? card.fallbackText ?? '';

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        {canExpand ? (
          <button
            type="button"
            className="nara-syscard-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <Layers size={13} className="nara-syscard-icon" aria-hidden="true" />
            <span className="nara-syscard-title">{t('systemCard.context.title')}</span>
            {summaryLabel && <span className="nara-syscard-meta-num">{summaryLabel}</span>}
            <ChevronRight
              size={12}
              className={`nara-syscard-chevron ${expanded ? 'is-open' : ''}`}
              aria-hidden="true"
            />
          </button>
        ) : (
          <>
            <Layers size={13} className="nara-syscard-icon" aria-hidden="true" />
            <span className="nara-syscard-title">{t('systemCard.context.title')}</span>
            {summaryLabel && <span className="nara-syscard-meta-num">{summaryLabel}</span>}
          </>
        )}
      </div>

      {hasStructured && (
        <div className="nara-syscard-bar" aria-label={t('systemCard.context.barAria')}>
          {categories.length === 0 ? (
            <div
              className="nara-syscard-bar-seg"
              style={{ width: `${pct}%`, background: 'var(--nara-blue)' }}
            />
          ) : (
            categories
              .filter((cat) => !cat.isDeferred)
              .map((cat) => {
                const width =
                  rawMaxTokens > 0
                    ? Math.max((cat.tokens / rawMaxTokens) * 100, cat.tokens > 0 ? 0.6 : 0)
                    : 0;
                return (
                  <div
                    key={cat.name}
                    className="nara-syscard-bar-seg"
                    style={{
                      width: `${width}%`,
                      background: contextBarColor(cat.name, cat.color),
                      opacity: cat.name === 'Free space' ? 0.22 : 1,
                    }}
                    title={`${localizeCategory(cat.name)}: ${formatContextTokens(cat.tokens)}`}
                  />
                );
              })
          )}
        </div>
      )}

      {expanded && (
        <div className="nara-syscard-expand">
          {model && (
            <div className="nara-syscard-submeta">
              {t('systemCard.status.model')}: <span className="nara-syscard-val">{model}</span>
            </div>
          )}
          {categories.length > 0 && (
            <div className="nara-syscard-list">
              {categories.map((cat) => (
                <div key={cat.name} className="nara-syscard-ctx-row">
                  <span className="nara-syscard-ctx-name">
                    <span
                      className="nara-syscard-swatch"
                      style={{
                        background: contextBarColor(cat.name, cat.color),
                        opacity: cat.name === 'Free space' ? 0.28 : 1,
                      }}
                      aria-hidden="true"
                    />
                    <span>{localizeCategory(cat.name)}</span>
                  </span>
                  <span className="nara-syscard-meta-num">{formatContextTokens(cat.tokens)}</span>
                  <span className="nara-syscard-ctx-pct">
                    {rawMaxTokens > 0 ? `${((cat.tokens / rawMaxTokens) * 100).toFixed(1)}%` : '—'}
                  </span>
                </div>
              ))}
            </div>
          )}
          {summarized && summarized.rows.length > 0 && (
            <div className="nara-syscard-list">
              {summarized.rows.map((row) => (
                <div key={row.label} className="nara-syscard-kv">
                  <span className="nara-syscard-muted">{row.label}</span>
                  <span className="nara-syscard-val">{row.value}</span>
                </div>
              ))}
            </div>
          )}
          {estimateRows.length > 0 && (
            <div className="nara-syscard-sublist">
              {estimateRows.map((row) => (
                <div key={row.label} className="nara-syscard-kv">
                  <span className="nara-syscard-muted">{row.label}</span>
                  <span className="nara-syscard-val">{row.value}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function PwdCard({ card }: { card: TranscriptSystemCard }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const workingDir =
    readStr(card.data.workingDir) ||
    readStr(card.data.cwd) ||
    readStr(card.data.path) ||
    card.fallbackText ||
    '';

  const handleCopy = () => {
    if (!workingDir) return;
    void navigator.clipboard?.writeText(workingDir).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        <FolderOpen size={13} className="nara-syscard-icon" aria-hidden="true" />
        <span className="nara-syscard-title">{t('systemCard.pwd.title')}</span>
        {workingDir && (
          <button
            type="button"
            className="nara-syscard-icon-btn"
            onClick={handleCopy}
            title={copied ? t('codeBlock.copied') : t('codeBlock.copy')}
            aria-label={copied ? t('codeBlock.copied') : t('codeBlock.copy')}
          >
            {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          </button>
        )}
      </div>
      <div className="nara-syscard-mono-line">{workingDir || t('systemCard.pwd.notSet')}</div>
    </div>
  );
}

function StatusCard({ card }: { card: TranscriptSystemCard }) {
  const { t } = useI18n();
  const data = card.data;
  const rows: Array<{ label: string; value: string }> = [];
  if (typeof data.isRunning === 'boolean') {
    rows.push({
      label: t('systemCard.status.agent'),
      value: data.isRunning ? t('systemCard.status.running') : t('systemCard.status.idle'),
    });
  } else if (readStr(data.agent)) {
    rows.push({ label: t('systemCard.status.agent'), value: readStr(data.agent) });
  }
  if (readStr(data.model)) rows.push({ label: t('systemCard.status.model'), value: readStr(data.model) });
  if (readStr(data.effort)) rows.push({ label: t('systemCard.status.effort'), value: readStr(data.effort) });
  if (readStr(data.permissionMode)) {
    rows.push({ label: t('systemCard.status.permissionMode'), value: readStr(data.permissionMode) });
  }
  if (readStr(data.workingDir)) {
    rows.push({ label: t('systemCard.pwd.title'), value: readStr(data.workingDir) });
  }
  if (readStr(data.sessionStatus)) {
    rows.push({ label: t('systemCard.status.state'), value: readStr(data.sessionStatus) });
  }
  if (Array.isArray(data.rows)) {
    for (const entry of data.rows) {
      const rec = asRecord(entry);
      const label = readStr(rec?.label);
      const value = readStr(rec?.value);
      if (label && value) rows.push({ label, value });
    }
  }

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        <Activity size={13} className="nara-syscard-icon" aria-hidden="true" />
        <span className="nara-syscard-title">{t('systemCard.status.title')}</span>
      </div>
      {rows.length > 0 ? (
        <div className="nara-syscard-list">
          {rows.map((row) => (
            <div key={`${row.label}:${row.value}`} className="nara-syscard-kv">
              <span className="nara-syscard-muted">{row.label}</span>
              <span className="nara-syscard-val">{row.value}</span>
            </div>
          ))}
        </div>
      ) : card.fallbackText ? (
        <div className="nara-syscard-text">{card.fallbackText}</div>
      ) : null}
    </div>
  );
}

function CmdCard({ card }: { card: TranscriptSystemCard }) {
  const { t } = useI18n();
  const data = card.data;
  const cmdLine = readStr(data.cmdLine) || readStr(data.command);
  const cwd = readStr(data.cwd);
  const exitCode = readNum(data.exitCode);
  const elapsedMs = readNum(data.elapsedMs) ?? 0;
  const timedOut = data.timedOut === true;
  const spawnError = readStr(data.spawnError);
  const stdout = typeof data.stdout === 'string' ? redactSensitiveText(data.stdout) : '';
  const stderr = typeof data.stderr === 'string' ? redactSensitiveText(data.stderr) : '';
  const isOk = !timedOut && !spawnError && exitCode === 0;
  const statusText = timedOut
    ? t('systemCard.cmd.timeout')
    : spawnError
      ? t('systemCard.cmd.spawnError')
      : exitCode !== undefined
        ? t('systemCard.cmd.exitCode', { code: exitCode })
        : '';

  return (
    <div className="nara-syscard nara-syscard-cmd">
      <div className="nara-syscard-head">
        <Terminal size={13} className="nara-syscard-icon" aria-hidden="true" />
        <span className="nara-syscard-title">{t('systemCard.cmd.title')}</span>
        {statusText && (
          <span className={`nara-syscard-badge ${isOk ? 'is-positive' : 'is-critical'}`}>
            {statusText}
          </span>
        )}
        {elapsedMs > 0 && (
          <span className="nara-syscard-meta-num">{formatSystemDuration(elapsedMs)}</span>
        )}
      </div>
      <pre className="nara-syscard-cmd-line">{cmdLine || card.fallbackText || '<empty>'}</pre>
      {cwd && <div className="nara-syscard-submeta" title={cwd}>{cwd}</div>}
      {spawnError && (
        <div className="nara-syscard-cmd-section">
          <div className="nara-syscard-group-label">{t('systemCard.cmd.spawnError')}</div>
          <pre className="nara-syscard-pre is-error">{spawnError}</pre>
        </div>
      )}
      {stdout && (
        <div className="nara-syscard-cmd-section">
          <div className="nara-syscard-group-label">stdout</div>
          <pre className="nara-syscard-pre">{stdout}</pre>
        </div>
      )}
      {stderr && (
        <div className="nara-syscard-cmd-section">
          <div className="nara-syscard-group-label">stderr</div>
          <pre className="nara-syscard-pre is-error">{stderr}</pre>
        </div>
      )}
      {!stdout && !stderr && !spawnError && (
        <div className="nara-syscard-muted">{t('systemCard.cmd.noOutput')}</div>
      )}
    </div>
  );
}

function OrcaTeamEnableCard({
  card,
  canEnableOrcaTeam,
  orcaTeamActive,
  onEnableOrcaTeam,
}: {
  card: TranscriptSystemCard;
  canEnableOrcaTeam?: boolean;
  orcaTeamActive?: boolean;
  onEnableOrcaTeam?: () => void;
}) {
  const { t } = useI18n();
  const status = readStr(card.data.status);
  const title = readStr(card.data.title) || t('systemCard.orcaEnable.title');
  const description = readStr(card.data.description) || card.fallbackText || t('systemCard.orcaEnable.desc');
  const members = Array.isArray(card.data.members)
    ? card.data.members.map((m) => asRecord(m)).filter((m): m is Record<string, unknown> => m !== null)
    : [];

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        <Users size={13} className="nara-syscard-icon" aria-hidden="true" />
        <span className="nara-syscard-title">{title}</span>
        {orcaTeamActive && (
          <span className="nara-syscard-badge is-positive">{t('systemCard.orcaEnable.active')}</span>
        )}
        {!orcaTeamActive && status && (
          <span className="nara-syscard-badge">{status}</span>
        )}
      </div>
      {description && <div className="nara-syscard-text">{description}</div>}
      {members.length > 0 && (
        <div className="nara-syscard-list">
          {members.map((member, idx) => {
            const label = readStr(member.label) || readStr(member.role) || `#${idx + 1}`;
            const memberStatus = readStr(member.status);
            return (
              <div key={`${label}-${idx}`} className="nara-syscard-kv">
                <span className="nara-syscard-val">{label}</span>
                {memberStatus && <span className="nara-syscard-muted">{memberStatus}</span>}
              </div>
            );
          })}
        </div>
      )}
      {!orcaTeamActive && onEnableOrcaTeam && (
        <div className="nara-syscard-actions">
          <button
            type="button"
            className="nara-syscard-cta"
            disabled={!canEnableOrcaTeam}
            title={canEnableOrcaTeam ? t('systemCard.orcaEnable.action') : t('systemCard.orcaEnable.unavailable')}
            onClick={onEnableOrcaTeam}
          >
            <Users size={12} aria-hidden="true" />
            <span>{t('systemCard.orcaEnable.action')}</span>
          </button>
        </div>
      )}
    </div>
  );
}

function LearnCard({
  card,
  executorId,
}: {
  card: TranscriptSystemCard;
  executorId: string;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const status = readStr(card.data.status) || 'completed';
  const running = status === 'collecting' || status === 'distilling' || status === 'running';
  const failed = status === 'failed' || status === 'error';
  const summary = readStr(card.data.summary) || readStr(card.data.message) || card.fallbackText || '';
  const errorText = readStr(card.data.error);
  const targetSessionId = readStr(card.data.sessionId);
  const items = Array.isArray(card.data.items)
    ? card.data.items
        .map((item) => {
          if (typeof item === 'string') return item.trim();
          const rec = asRecord(item);
          return readStr(rec?.title) || readStr(rec?.name) || readStr(rec?.path);
        })
        .filter(Boolean)
    : [];
  const statusKey: MessageKey = running
    ? 'systemCard.learn.running'
    : failed
      ? 'systemCard.learn.failed'
      : status === 'cancelled'
        ? 'systemCard.learn.cancelled'
        : 'systemCard.learn.completed';
  const canExpand = Boolean(summary || items.length > 0 || errorText);

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        {canExpand ? (
          <button
            type="button"
            className="nara-syscard-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {running ? (
              <span className="nara-breathe-dot is-active" aria-hidden="true" />
            ) : (
              <GraduationCap size={13} className="nara-syscard-icon" aria-hidden="true" />
            )}
            <span className="nara-syscard-title">{t('systemCard.learn.title')}</span>
            <span className={`nara-syscard-badge ${failed ? 'is-critical' : running ? 'is-warning' : 'is-positive'}`}>
              {t(statusKey)}
            </span>
            <ChevronRight
              size={12}
              className={`nara-syscard-chevron ${expanded ? 'is-open' : ''}`}
              aria-hidden="true"
            />
          </button>
        ) : (
          <>
            {running ? (
              <span className="nara-breathe-dot is-active" aria-hidden="true" />
            ) : (
              <GraduationCap size={13} className="nara-syscard-icon" aria-hidden="true" />
            )}
            <span className="nara-syscard-title">{t('systemCard.learn.title')}</span>
            <span className={`nara-syscard-badge ${failed ? 'is-critical' : running ? 'is-warning' : 'is-positive'}`}>
              {t(statusKey)}
            </span>
          </>
        )}
        {targetSessionId && (
          <SessionLinkButton
            targetSessionId={targetSessionId}
            executorId={executorId}
            label={t('systemCard.openThread')}
          />
        )}
      </div>
      {expanded && (
        <div className="nara-syscard-expand">
          {summary && <div className="nara-syscard-text">{summary}</div>}
          {errorText && <div className="nara-syscard-error-text">{errorText}</div>}
          {items.length > 0 && (
            <ul className="nara-syscard-bullets">
              {items.map((item, idx) => (
                <li key={`${item}-${idx}`}>{item}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

const STALE_REVIEW_FAILURE_CODES = new Set([
  'source-workspace-changed',
  'source-conversation-changed',
  'source-files-changed',
  'artifact-changed',
]);

const LEGACY_STALE_REVIEW_ERRORS = new Set([
  'The source task workspace changed while Review was running. Run /review again in the current workspace.',
  'The task conversation changed before Review started. Run /review again for the current context.',
  'The task conversation changed while Review was running. Run /review again for the current context.',
  'The task files changed before Review started. Run /review again for the current result.',
  'The task files changed while Review was running. Run /review again for the current result.',
  'A review artifact changed before Review started. Run /review again for the current result.',
  'A review artifact changed while Review was running. Run /review again for the current result.',
]);

const ENUM_STATUS_KEYS: Readonly<Record<string, MessageKey>> = {
  pending: 'systemCard.enumStatus.pending',
  queued: 'systemCard.enumStatus.pending',
  waiting: 'systemCard.enumStatus.pending',
  accepted: 'systemCard.enumStatus.accepted',
  sending: 'systemCard.enumStatus.running',
  running: 'systemCard.enumStatus.running',
  in_progress: 'systemCard.enumStatus.running',
  completed: 'systemCard.enumStatus.completed',
  done: 'systemCard.enumStatus.completed',
  ok: 'systemCard.enumStatus.ok',
  pass: 'systemCard.enumStatus.ok',
  passed: 'systemCard.enumStatus.ok',
  ready: 'systemCard.enumStatus.ok',
  warn: 'systemCard.enumStatus.warning',
  warning: 'systemCard.enumStatus.warning',
  fail: 'systemCard.enumStatus.failed',
  failed: 'systemCard.enumStatus.failed',
  error: 'systemCard.enumStatus.failed',
  rejected: 'systemCard.enumStatus.failed',
  cancelled: 'systemCard.enumStatus.cancelled',
  canceled: 'systemCard.enumStatus.cancelled',
  dismissed: 'systemCard.enumStatus.cancelled',
  stopped: 'systemCard.enumStatus.cancelled',
  skipped: 'systemCard.enumStatus.skipped',
  checking: 'systemCard.enumStatus.checking',
  downloading: 'systemCard.enumStatus.downloading',
  installing: 'systemCard.enumStatus.installing',
  missing: 'systemCard.enumStatus.missing',
  incompatible: 'systemCard.enumStatus.incompatible',
};

function localizeEnumStatus(value: string, t: (key: MessageKey) => string): string {
  const key = ENUM_STATUS_KEYS[value.trim().toLowerCase()];
  return key ? t(key) : value;
}

function ReviewCard({
  card,
  executorId,
  mediaContext,
}: {
  card: TranscriptSystemCard;
  executorId: string;
  mediaContext?: MarkdownMediaContext;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const data = card.data;
  const rawStatus = readStr(data.status) || 'completed';
  const reviewerSessionId = readStr(data.reviewerSessionId);
  const errorText = readStr(data.error);
  const failureCode = readStr(data.failureCode);
  const isStaleFailure =
    STALE_REVIEW_FAILURE_CODES.has(failureCode) || LEGACY_STALE_REVIEW_ERRORS.has(errorText);
  const status =
    rawStatus === 'stale' || (rawStatus === 'failed' && reviewerSessionId && isStaleFailure)
      ? 'stale'
      : rawStatus === 'completed' || rawStatus === 'failed'
        ? rawStatus
        : 'running';
  const running = status === 'running';
  const failed = status === 'failed';
  const stale = status === 'stale';
  const workspace = asRecord(data.workspace);
  const reviewedDir =
    readStr(workspace?.workingDir) ||
    readStr(workspace?.cwd) ||
    readStr(workspace?.rootDir) ||
    readStr(data.cwd);
  const baseRef = readStr(workspace?.baseRef) || readStr(workspace?.baseline);
  const result = readStr(data.result) || card.fallbackText || '';
  const statusKey: MessageKey = running
    ? 'systemCard.review.running'
    : failed
      ? 'systemCard.review.failed'
      : stale
        ? 'systemCard.review.stale'
        : 'systemCard.review.completed';
  const canExpand = Boolean(result || errorText);

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        {canExpand ? (
          <button
            type="button"
            className="nara-syscard-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {running ? (
              <span className="nara-breathe-dot is-active" aria-hidden="true" />
            ) : (
              <SearchCheck size={13} className="nara-syscard-icon" aria-hidden="true" />
            )}
            <span className="nara-syscard-title">{t(statusKey)}</span>
            <ChevronRight
              size={12}
              className={`nara-syscard-chevron ${expanded ? 'is-open' : ''}`}
              aria-hidden="true"
            />
          </button>
        ) : (
          <>
            {running ? (
              <span className="nara-breathe-dot is-active" aria-hidden="true" />
            ) : (
              <SearchCheck size={13} className="nara-syscard-icon" aria-hidden="true" />
            )}
            <span className="nara-syscard-title">{t(statusKey)}</span>
          </>
        )}
        {reviewerSessionId && (
          <SessionLinkButton
            targetSessionId={reviewerSessionId}
            executorId={executorId}
            label={t('systemCard.review.openTask')}
          />
        )}
      </div>
      {(reviewedDir || baseRef) && (
        <div className="nara-syscard-submeta">
          {[reviewedDir, baseRef].filter(Boolean).join(' · ')}
        </div>
      )}
      {errorText && <div className="nara-syscard-error-text">{errorText}</div>}
      {expanded && result && !running && (
        <div className="nara-syscard-markdown">
          <MarkdownProse text={result} mediaContext={mediaContext} />
        </div>
      )}
    </div>
  );
}

function VoiceCallCard({ card }: { card: TranscriptSystemCard }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const record = readVoiceCallFromCardData(card.data);
  if (!record) {
    return card.fallbackText ? (
      <div className="nara-syscard">
        <div className="nara-syscard-head">
          <Phone size={13} className="nara-syscard-icon" aria-hidden="true" />
          <span className="nara-syscard-title">{t('systemCard.voiceCall.title')}</span>
        </div>
        <div className="nara-syscard-text">{card.fallbackText}</div>
      </div>
    ) : null;
  }
  const durationMs =
    record.endedAt !== undefined && record.endedAt >= record.startedAt
      ? record.endedAt - record.startedAt
      : 0;
  const visibleTurns = record.turns.filter((turn) => turn.text.trim().length > 0);
  const metaParts = [
    durationMs > 0 ? formatSystemDuration(durationMs) : null,
    visibleTurns.length > 0 ? t('systemCard.voiceCall.turns', { count: visibleTurns.length }) : null,
  ].filter(Boolean);

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        <button
          type="button"
          className="nara-syscard-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <Phone size={13} className="nara-syscard-icon" aria-hidden="true" />
          <span className="nara-syscard-title">{t('systemCard.voiceCall.title')}</span>
          {metaParts.length > 0 && (
            <span className="nara-syscard-meta-num">{metaParts.join(' · ')}</span>
          )}
          <ChevronRight
            size={12}
            className={`nara-syscard-chevron ${expanded ? 'is-open' : ''}`}
            aria-hidden="true"
          />
        </button>
      </div>
      {expanded && (
        <div className="nara-syscard-expand">
          <div className="nara-syscard-voice-turns">
            {visibleTurns.map((turn) => (
              <div key={turn.id} className={`nara-syscard-voice-turn is-${turn.role}`}>
                <span className="nara-syscard-voice-role">
                  {turn.role === 'user' ? t('systemCard.voiceCall.you') : t('systemCard.voiceCall.assistant')}
                </span>
                <span className="nara-syscard-voice-text">{turn.text}</span>
              </div>
            ))}
          </div>
          {record.handoffs.length > 0 && (
            <div className="nara-syscard-sublist">
              {record.handoffs.map((handoff) => (
                <div key={handoff.id} className="nara-syscard-kv">
                  <span className="nara-syscard-text">{handoff.text}</span>
                  <span className="nara-syscard-badge">{localizeEnumStatus(handoff.state, t)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function BotCollaborationCard({
  card,
  executorId,
  executorOnline,
  workingDir,
  projectDir,
  sessionId,
  remoteHostId,
  onOpenFile,
  mediaContext,
}: {
  card: TranscriptSystemCard;
  executorId: string;
  executorOnline: boolean;
  workingDir?: string | null;
  projectDir?: string | null;
  sessionId?: string | null;
  remoteHostId?: string | null;
  onOpenFile?: (target: FilePreviewTarget) => void;
  mediaContext?: MarkdownMediaContext;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(card.cardType === 'bot-session-task-result');
  const meta = readBotCollaborationFromCardData(card.data);

  if (card.cardType === 'bot-session-task-message') {
    const preview = meta?.interjectionPreview || readStr(card.data.text) || card.fallbackText || '';
    const fromName = meta?.fromBotName || readStr(card.data.fromBotName) || '';
    return (
      <div className="nara-syscard-trace">
        <MessageSquare size={12} className="nara-syscard-icon" aria-hidden="true" />
        <span className="nara-syscard-trace-text">
          {fromName && <strong className="nara-syscard-strong">{fromName}</strong>}
          {fromName && preview ? ' · ' : ''}
          {preview}
        </span>
      </div>
    );
  }

  if (card.cardType === 'bot-session-task-result') {
    const result = meta?.result;
    const status = result?.status ?? readStr(card.data.status) ?? 'completed';
    const failed = status === 'failed' || status === 'timed-out';
    const title = result?.title || meta?.objective || readStr(card.data.title) || t('systemCard.botTask.resultTitle');
    const body = result?.text || readStr(card.data.text) || card.fallbackText || '';
    const errorText = result?.error || readStr(card.data.error);
    const artifacts = result?.artifacts ?? [];
    const targetSessionId = meta?.childSessionId || readStr(card.data.childSessionId);
    const toneClass = failed ? 'is-critical' : status === 'cancelled' ? 'is-warning' : 'is-positive';
    const canExpand = Boolean(body || errorText || artifacts.length > 0);

    return (
      <div className="nara-syscard">
        <div className="nara-syscard-head">
          {canExpand ? (
            <button
              type="button"
              className="nara-syscard-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              <span className={`nara-syscard-dot ${toneClass}`} aria-hidden="true" />
              <span className="nara-syscard-title">{title}</span>
              {meta?.toBotName && <span className="nara-syscard-muted">{meta.toBotName}</span>}
              <ChevronRight
                size={12}
                className={`nara-syscard-chevron ${expanded ? 'is-open' : ''}`}
                aria-hidden="true"
              />
            </button>
          ) : (
            <>
              <span className={`nara-syscard-dot ${toneClass}`} aria-hidden="true" />
              <span className="nara-syscard-title">{title}</span>
            </>
          )}
          {targetSessionId && (
            <SessionLinkButton
              targetSessionId={targetSessionId}
              executorId={executorId}
              label={t('systemCard.openThread')}
            />
          )}
        </div>
        {expanded && (
          <div className="nara-syscard-expand">
            {errorText && <div className="nara-syscard-error-text">{errorText}</div>}
            {body && (
              <div className="nara-syscard-markdown">
                <MarkdownProse text={body} mediaContext={mediaContext} />
              </div>
            )}
            {artifacts.length > 0 && (
              <div className="nara-syscard-chips">
                {artifacts.map((artifact) => {
                  const target = onOpenFile
                    ? resolveFilePreviewTarget(artifact.absolutePath, {
                        executorId,
                        executorOnline,
                        workingDir: result?.workingDir ?? workingDir,
                        projectDir,
                        sessionId,
                        remoteHostId,
                      })
                    : null;
                  return target && onOpenFile ? (
                    <button
                      key={artifact.absolutePath}
                      type="button"
                      className="nara-syscard-chip"
                      title={artifact.absolutePath}
                      onClick={() => onOpenFile(target)}
                    >
                      <FileText size={12} aria-hidden="true" />
                      <span>{basenameOf(artifact.absolutePath)}</span>
                    </button>
                  ) : (
                    <span
                      key={artifact.absolutePath}
                      className="nara-syscard-chip is-static"
                      title={artifact.absolutePath}
                    >
                      <FileText size={12} aria-hidden="true" />
                      <span>{basenameOf(artifact.absolutePath)}</span>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  const objective = meta?.objective || readStr(card.data.objective) || card.fallbackText || '';
  const targetSessionId = meta?.childSessionId || meta?.parentSessionId || readStr(card.data.sessionId);
  const routeLabel = meta
    ? `${meta.fromBotName} → ${meta.toBotName}`
    : readStr(card.data.title) || t('systemCard.botTask.title');

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        <Bot size={13} className="nara-syscard-icon" aria-hidden="true" />
        <span className="nara-syscard-title">{routeLabel}</span>
        {targetSessionId && (
          <SessionLinkButton
            targetSessionId={targetSessionId}
            executorId={executorId}
            label={t('systemCard.openThread')}
          />
        )}
      </div>
      {objective && <div className="nara-syscard-text">{objective}</div>}
    </div>
  );
}

function BotDirectMessageCard({ card }: { card: TranscriptSystemCard }) {
  const { t } = useI18n();
  const meta = readBotDirectMessageFromCardData(card.data);
  const peerName = meta?.peerBotName || readStr(card.data.peerBotName) || t('systemCard.botDm.peer');
  const direction = meta?.direction ?? (card.data.direction === 'sent' ? 'sent' : 'received');
  const preview = meta?.preview || readStr(card.data.preview) || card.fallbackText || '';
  const label =
    direction === 'sent'
      ? t('systemCard.botDm.sent', { peer: peerName })
      : t('systemCard.botDm.received', { peer: peerName });

  return (
    <div className="nara-syscard-trace">
      <MessageSquare size={12} className="nara-syscard-icon" aria-hidden="true" />
      <span className="nara-syscard-trace-text">
        <strong className="nara-syscard-strong">{label}</strong>
        {preview ? ` · ${preview}` : ''}
      </span>
    </div>
  );
}

function BotAuthorizationCard({ card }: { card: TranscriptSystemCard }) {
  const { t } = useI18n();
  const snapshot = asRecord(card.data.snapshot);
  const pluginName =
    readStr(snapshot?.pluginName) ||
    readStr(snapshot?.name) ||
    readStr(card.data.pluginName) ||
    t('systemCard.botAuth.title');
  const status = readStr(snapshot?.status) || readStr(card.data.status);
  const detail = readStr(snapshot?.description) || readStr(snapshot?.message) || card.fallbackText || '';
  const target = readStr(card.data.target);

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        <ShieldCheck size={13} className="nara-syscard-icon" aria-hidden="true" />
        <span className="nara-syscard-title">{pluginName}</span>
        {status && <span className="nara-syscard-badge">{status}</span>}
      </div>
      {target && <div className="nara-syscard-submeta">{target}</div>}
      {detail && <div className="nara-syscard-text">{detail}</div>}
    </div>
  );
}

const MAKE_PHASES = [
  'environment',
  'source',
  'updatingSource',
  'workspace',
  'dependencies',
  'starting',
] as const;

function CindyMakeCard({
  card,
  executorId,
}: {
  card: TranscriptSystemCard;
  executorId: string;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(card.cardType !== 'cindy-make-doctor');
  const data = card.data;

  if (card.cardType === 'cindy-make-complete') {
    const changedFiles = readNum(data.changedFiles);
    const branch = readStr(data.branch);
    const commit = readStr(data.commit).slice(0, 12);
    const personal = asRecord(data.personal);
    const test = asRecord(data.test);
    const lastAction = readStr(data.lastAction);
    const activeAction =
      lastAction === 'build' || (!lastAction && personal)
        ? 'build'
        : lastAction === 'test' || (!lastAction && test)
          ? 'test'
          : null;
    const personalStatus = readStr(personal?.status);
    const testStatus = readStr(test?.status);
    let busy = false;
    let failed = data.failed === true;
    let needsCheck = data.needsCheck === true;
    let derivedHeading = '';
    if (activeAction === 'build' && personalStatus) {
      if (personalStatus === 'failed') {
        failed = true;
        derivedHeading = t('systemCard.make.buildFailedTitle');
      } else if (personalStatus === 'ready') {
        derivedHeading = t('systemCard.make.buildReadyTitle');
      } else {
        busy = true;
        derivedHeading = t('systemCard.make.buildRunningTitle');
      }
    } else if (activeAction === 'test' && testStatus) {
      if (testStatus === 'failed') {
        failed = true;
        derivedHeading = t('systemCard.make.testFailedTitle');
      } else if (testStatus === 'starting') {
        busy = true;
        derivedHeading = t('systemCard.make.testRunningTitle');
      } else if (testStatus === 'stopped') {
        needsCheck = true;
        derivedHeading = t('systemCard.make.testStoppedTitle');
      } else if (testStatus === 'ready') {
        derivedHeading = t('systemCard.make.testReadyTitle');
      }
    }
    const heading = readStr(data.heading) || derivedHeading || t('systemCard.make.completeTitle');
    const description =
      readStr(data.description) ||
      card.fallbackText ||
      (!failed && !busy && !needsCheck ? t('systemCard.make.completeDesc') : '');
    const meta = [
      changedFiles !== undefined ? t('systemCard.make.changedFiles', { count: changedFiles }) : null,
      branch || null,
      commit || null,
    ].filter(Boolean);

    return (
      <div className="nara-syscard">
        <div className="nara-syscard-head">
          {busy ? (
            <span className="nara-breathe-dot is-active" aria-hidden="true" />
          ) : failed ? (
            <AlertCircle size={13} className="nara-syscard-icon is-critical" aria-hidden="true" />
          ) : needsCheck ? (
            <CircleHelp size={13} className="nara-syscard-icon" aria-hidden="true" />
          ) : (
            <Check size={13} className="nara-syscard-icon is-positive" aria-hidden="true" />
          )}
          <span className="nara-syscard-title">{heading}</span>
        </div>
        {description && <div className="nara-syscard-text">{description}</div>}
        {meta.length > 0 && <div className="nara-syscard-submeta">{meta.join(' · ')}</div>}
      </div>
    );
  }

  if (card.cardType === 'cindy-make-doctor') {
    const checks = Array.isArray(data.checks)
      ? data.checks.map((c) => asRecord(c)).filter((c): c is Record<string, unknown> => c !== null)
      : [];
    const status = readStr(data.status);
    const running = status === 'running';
    return (
      <div className="nara-syscard">
        <div className="nara-syscard-head">
          <button
            type="button"
            className="nara-syscard-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {running ? (
              <span className="nara-breathe-dot is-active" aria-hidden="true" />
            ) : (
              <Wrench size={13} className="nara-syscard-icon" aria-hidden="true" />
            )}
            <span className="nara-syscard-title">{t('systemCard.make.doctorTitle')}</span>
            {status && <span className="nara-syscard-badge">{localizeEnumStatus(status, t)}</span>}
            <ChevronRight
              size={12}
              className={`nara-syscard-chevron ${expanded ? 'is-open' : ''}`}
              aria-hidden="true"
            />
          </button>
        </div>
        {expanded && (
          <div className="nara-syscard-expand">
            {checks.length > 0 ? (
              <div className="nara-syscard-list">
                {checks.map((check, idx) => {
                  const name = readStr(check.name) || readStr(check.label) || readStr(check.id) || `#${idx + 1}`;
                  const checkStatus = readStr(check.status);
                  const detail = readStr(check.detail) || readStr(check.message);
                  const ok = checkStatus === 'ok' || checkStatus === 'pass' || checkStatus === 'passed';
                  const fail = checkStatus === 'fail' || checkStatus === 'failed' || checkStatus === 'error';
                  return (
                    <div key={`${name}-${idx}`} className="nara-syscard-kv">
                      <span className="nara-syscard-check-name">
                        {ok ? (
                          <Check size={12} className="nara-syscard-icon is-positive" aria-hidden="true" />
                        ) : fail ? (
                          <X size={12} className="nara-syscard-icon is-critical" aria-hidden="true" />
                        ) : (
                          <Info size={12} className="nara-syscard-icon" aria-hidden="true" />
                        )}
                        <span>{name}</span>
                      </span>
                      <span className="nara-syscard-muted">
                        {detail || (checkStatus ? localizeEnumStatus(checkStatus, t) : '')}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : card.fallbackText ? (
              <div className="nara-syscard-text">{card.fallbackText}</div>
            ) : null}
          </div>
        )}
      </div>
    );
  }

  const task = asRecord(data.task) ?? data;
  const title = readStr(task.title) || t('systemCard.make.taskTitle');
  const status = readStr(data.status);
  const running = status === 'running';
  const completed = status === 'completed';
  const currentPhase = readStr(task.phase);
  const currentIdx =
    currentPhase === 'completed'
      ? MAKE_PHASES.length
      : MAKE_PHASES.indexOf(currentPhase as (typeof MAKE_PHASES)[number]);
  const taskSessionId = readStr(task.sessionId) || readStr(data.codeSessionId);

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        {running ? (
          <span className="nara-breathe-dot is-active" aria-hidden="true" />
        ) : (
          <Wrench size={13} className="nara-syscard-icon" aria-hidden="true" />
        )}
        <span className="nara-syscard-title">{title}</span>
        {taskSessionId && (
          <SessionLinkButton
            targetSessionId={taskSessionId}
            executorId={executorId}
            label={t('systemCard.openThread')}
          />
        )}
      </div>
      {currentIdx >= 0 || completed ? (
        <ol className="nara-syscard-phases">
          {MAKE_PHASES.map((phase, idx) => {
            const done = completed || idx < currentIdx;
            const active = running && idx === currentIdx;
            const phaseKey = `systemCard.make.phase.${phase}` as MessageKey;
            return (
              <li key={phase} className={`nara-syscard-phase ${active ? 'is-active' : done ? 'is-done' : ''}`}>
                {done ? (
                  <Check size={12} className="nara-syscard-icon is-positive" aria-hidden="true" />
                ) : active ? (
                  <span className="nara-breathe-dot is-inline is-active" aria-hidden="true" />
                ) : (
                  <span className="nara-syscard-phase-dot" aria-hidden="true" />
                )}
                <span>{t(phaseKey)}</span>
              </li>
            );
          })}
        </ol>
      ) : card.fallbackText ? (
        <div className="nara-syscard-text">{card.fallbackText}</div>
      ) : null}
    </div>
  );
}

function GenericFallbackCard({
  card,
  mediaContext,
}: {
  card: TranscriptSystemCard;
  mediaContext?: MarkdownMediaContext;
}) {
  const { t } = useI18n();
  const title = readStr(card.data.title) || card.rawType || t('systemCard.generic.title');
  const body =
    card.fallbackText ||
    readStr(card.data.message) ||
    readStr(card.data.description) ||
    readStr(card.data.text) ||
    '';
  const renderedKeys = new Set<string>();
  if (readStr(card.data.title) === title) renderedKeys.add('title');
  for (const key of ['message', 'description', 'text'] as const) {
    if (body && readStr(card.data[key]) === body) renderedKeys.add(key);
  }
  const primitiveEntries: Array<[string, string | number | boolean]> = [];
  const complexEntries: Array<[string, unknown]> = [];
  for (const [key, val] of Object.entries(card.data)) {
    if (renderedKeys.has(key) || val === undefined || val === null) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      primitiveEntries.push([key, val]);
    } else {
      complexEntries.push([key, val]);
    }
  }
  const [detailsExpanded, setDetailsExpanded] = useState(
    () => !body && primitiveEntries.length === 0 && complexEntries.length > 0,
  );
  const formattedExtra = useMemo(() => {
    if (complexEntries.length === 0) return '';
    try {
      return JSON.stringify(Object.fromEntries(complexEntries), null, 2);
    } catch {
      return '';
    }
  }, [complexEntries]);

  return (
    <div className="nara-syscard">
      <div className="nara-syscard-head">
        {formattedExtra ? (
          <button
            type="button"
            className="nara-syscard-toggle"
            aria-expanded={detailsExpanded}
            onClick={() => setDetailsExpanded((v) => !v)}
          >
            <Info size={13} className="nara-syscard-icon" aria-hidden="true" />
            <span className="nara-syscard-title">{title}</span>
            <span className="nara-syscard-muted">{t('systemCard.generic.details')}</span>
            <ChevronRight
              size={12}
              className={`nara-syscard-chevron ${detailsExpanded ? 'is-open' : ''}`}
              aria-hidden="true"
            />
          </button>
        ) : (
          <>
            <Info size={13} className="nara-syscard-icon" aria-hidden="true" />
            <span className="nara-syscard-title">{title}</span>
          </>
        )}
      </div>
      {body && (
        <div className="nara-syscard-markdown">
          <MarkdownProse text={body} mediaContext={mediaContext} />
        </div>
      )}
      {primitiveEntries.length > 0 && (
        <div className="nara-syscard-list">
          {primitiveEntries.map(([key, val]) => (
            <div key={key} className="nara-syscard-kv">
              <span className="nara-syscard-muted">{key}</span>
              <span className="nara-syscard-val">{String(val)}</span>
            </div>
          ))}
        </div>
      )}
      {formattedExtra && detailsExpanded && (
        <pre className="nara-syscard-pre">{formattedExtra}</pre>
      )}
    </div>
  );
}

export function SystemCardRow({
  itemKey,
  clientId,
  card,
  executorId,
  executorOnline,
  workingDir,
  projectDir,
  sessionId,
  remoteHostId,
  canEnableOrcaTeam,
  orcaTeamActive,
  onEnableOrcaTeam,
  onOpenFile,
  mediaContext,
}: SystemCardRowProps) {
  const { t } = useI18n();

  if (card.cardType === 'compact') {
    const trigger = readStr(card.data.trigger) === 'manual' ? 'manual' : 'auto';
    const preTokens = readNum(card.data.preTokens);
    const postTokens = readNum(card.data.postTokens);
    const durationMs = readNum(card.data.durationMs) ?? 0;
    const summary = readStr(card.data.summary) || card.fallbackText;
    const stats: string[] = [];
    if (preTokens && postTokens && preTokens > postTokens) {
      stats.push(`${formatCompactTokens(preTokens)} → ${formatCompactTokens(postTokens)}`);
    }
    if (durationMs > 0) stats.push(formatSystemDuration(durationMs));
    return (
      <DividerCard
        itemKey={itemKey}
        clientId={clientId}
        cardType={card.cardType}
        icon={<Layers size={12} aria-hidden="true" />}
        label={trigger === 'manual' ? t('systemCard.compact.manual') : t('systemCard.compact.auto')}
        detail={stats.join(' · ') || undefined}
        expandableContent={summary}
      />
    );
  }

  if (card.cardType === 'goal-complete') {
    const turns = readNum(card.data.turnsUsed) ?? 0;
    const elapsedMs = readNum(card.data.elapsedMs) ?? 0;
    const reason = readStr(card.data.reason) || card.fallbackText;
    const label = t('systemCard.goalComplete.label', {
      turns,
      duration: formatSystemDuration(elapsedMs),
    });
    return (
      <DividerCard
        itemKey={itemKey}
        clientId={clientId}
        cardType={card.cardType}
        icon={<Target size={12} aria-hidden="true" />}
        label={label}
        title={reason || label}
        expandableContent={reason && reason !== 'completed' ? reason : undefined}
      />
    );
  }

  if (card.cardType === 'goal-resumed') {
    const kind = readStr(card.data.kind);
    const label =
      kind === 'capacity-resumed'
        ? t('systemCard.goalResumed.capacity')
        : kind === 'network-resumed'
          ? t('systemCard.goalResumed.network')
          : t('systemCard.goalResumed.usage');
    return (
      <DividerCard
        itemKey={itemKey}
        clientId={clientId}
        cardType={card.cardType}
        icon={<Target size={12} aria-hidden="true" />}
        label={label}
      />
    );
  }

  if (card.cardType === 'session-import') {
    const rawSource = readStr(card.data.source);
    const normalizedSource = rawSource.toLowerCase() === 'claude-code' ? 'claude' : rawSource.toLowerCase();
    const sourceName =
      readStr(card.data.sourceLabel) ||
      (normalizedSource && normalizedSource in IMPORT_SOURCE_NAMES
        ? IMPORT_SOURCE_NAMES[normalizedSource as ImportSourceKey]
        : rawSource) ||
      t('systemCard.sessionImport.unknownSource');
    const phase = readStr(card.data.phase);
    const harness = readStr(card.data.harnessLabel) || readStr(card.data.harness);
    const originalCwd = readStr(card.data.originalCwd);
    const label =
      phase === 'end'
        ? t('systemCard.sessionImport.continued', { source: sourceName })
        : t('systemCard.sessionImport.imported', { source: sourceName });
    const detail = [harness, originalCwd ? basenameOf(originalCwd) : ''].filter(Boolean).join(' · ');
    return (
      <DividerCard
        itemKey={itemKey}
        clientId={clientId}
        cardType={card.cardType}
        icon={<Import size={12} aria-hidden="true" />}
        label={label}
        detail={detail || undefined}
        title={originalCwd || label}
      />
    );
  }

  if (card.cardType === 'plugin-model-route') {
    const pluginName = readStr(card.data.pluginName);
    const modelName = readStr(card.data.modelName);
    const effort = readStr(card.data.effort);
    const outcome = readStr(card.data.outcome);
    const source = readStr(card.data.source);
    const reason = readStr(card.data.reason);
    const modelDisplay = effort ? `${modelName} · ${effort}` : modelName;
    const icon =
      outcome !== 'routed' ? (
        <Info size={12} className="nara-syscard-icon" aria-hidden="true" />
      ) : source === 'model-group' ? (
        <Sparkles size={12} className="nara-syscard-icon" aria-hidden="true" />
      ) : (
        <Plug size={12} className="nara-syscard-icon" aria-hidden="true" />
      );
    return (
      <div
        className="nara-syscard-trace"
        data-transcript-key={itemKey}
        data-message-client-id={clientId}
        data-system-card={card.cardType}
      >
        {icon}
        <span className="nara-syscard-trace-text">
          {pluginName && modelName ? (
            outcome === 'routed' ? (
              <>
                <strong className="nara-syscard-strong">{pluginName}</strong>{' '}
                {t('systemCard.pluginModelRoute.routed')}{' '}
                <strong className="nara-syscard-strong">{modelDisplay}</strong>
                {reason ? ` · ${reason}` : ''}
              </>
            ) : (
              <>
                {t('systemCard.pluginModelRoute.kept', { plugin: pluginName })}{' '}
                <strong className="nara-syscard-strong">{modelDisplay}</strong>
              </>
            )
          ) : (
            card.fallbackText || t('systemCard.pluginModelRoute.fallback')
          )}
        </span>
      </div>
    );
  }

  if (card.cardType === 'voice-call-task') {
    const text = readStr(card.data.text) || card.fallbackText || '';
    return (
      <div
        className="nara-syscard-trace"
        data-transcript-key={itemKey}
        data-message-client-id={clientId}
        data-system-card={card.cardType}
      >
        <Phone size={12} className="nara-syscard-icon" aria-hidden="true" />
        <span className="nara-syscard-trace-text">
          <strong className="nara-syscard-strong">{t('systemCard.voiceCallTask.label')}</strong>
          {text ? (
            <>
              {' '}
              <ArrowRight size={11} className="nara-syscard-inline-arrow" aria-hidden="true" />{' '}
              {text}
            </>
          ) : null}
        </span>
      </div>
    );
  }

  let body: React.ReactNode;
  switch (card.cardType) {
    case 'help':
      body = <HelpCard card={card} />;
      break;
    case 'cost':
      body = <CostCard card={card} />;
      break;
    case 'context':
      body = <ContextCard card={card} />;
      break;
    case 'pwd':
      body = <PwdCard card={card} />;
      break;
    case 'status':
      body = <StatusCard card={card} />;
      break;
    case 'cmd':
      body = <CmdCard card={card} />;
      break;
    case 'orca-team-enable':
      body = (
        <OrcaTeamEnableCard
          card={card}
          canEnableOrcaTeam={canEnableOrcaTeam}
          orcaTeamActive={orcaTeamActive}
          onEnableOrcaTeam={onEnableOrcaTeam}
        />
      );
      break;
    case 'learn':
      body = <LearnCard card={card} executorId={executorId} />;
      break;
    case 'review':
      body = <ReviewCard card={card} executorId={executorId} mediaContext={mediaContext} />;
      break;
    case 'voice-call':
      body = <VoiceCallCard card={card} />;
      break;
    case 'bot-session-task':
    case 'bot-session-task-message':
    case 'bot-session-task-result':
      body = (
        <BotCollaborationCard
          card={card}
          executorId={executorId}
          executorOnline={executorOnline}
          workingDir={workingDir}
          projectDir={projectDir}
          sessionId={sessionId}
          remoteHostId={remoteHostId}
          onOpenFile={onOpenFile}
          mediaContext={mediaContext}
        />
      );
      break;
    case 'bot-direct-message':
      body = <BotDirectMessageCard card={card} />;
      break;
    case 'bot-authorization':
      body = <BotAuthorizationCard card={card} />;
      break;
    case 'cindy-make':
    case 'cindy-make-doctor':
    case 'cindy-make-complete':
      body = <CindyMakeCard card={card} executorId={executorId} />;
      break;
    default:
      body = <GenericFallbackCard card={card} mediaContext={mediaContext} />;
      break;
  }

  return (
    <div
      className="nara-syscard-row"
      data-transcript-key={itemKey}
      data-message-client-id={clientId}
      data-system-card={card.cardType}
    >
      {body}
    </div>
  );
}
