import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Globe2, Pencil } from 'lucide-react';
import { useI18n } from '../../i18n';
import { issueConfirmDraftStore, type IssueConfirmDraft } from '../../interactionQuestionModel';
import type { InteractionRequest } from '../../types';
import { MarkdownProse } from '../MarkdownProse';
import { CardShell, DesktopOnlyCard } from './CardShell';
import type { InteractionQueueMeta } from './helpers';

const TITLE_MAX = 200;
const BODY_MAX = 4500;
const PUBLIC_NAME_MAX = 100;

interface NormalizedIssueIdentity {
  kind: 'platform' | 'github-user';
  login: string;
}

export function normalizeIssuePublicName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > PUBLIC_NAME_MAX) return null;
  for (const ch of value) {
    const codePoint = ch.codePointAt(0);
    if (
      codePoint === undefined ||
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029
    ) {
      return null;
    }
  }
  return value;
}

function readIssueIdentity(raw: InteractionRequest['submissionIdentity']): NormalizedIssueIdentity | null {
  if (!raw || typeof raw !== 'object') return null;
  const kind = raw.kind === 'platform' || raw.kind === 'github-user' ? raw.kind : null;
  const login = typeof raw.login === 'string' && raw.login.trim() ? raw.login.trim() : null;
  return kind && login ? { kind, login } : null;
}

function readIssueGithubIdentity(
  raw: InteractionRequest['githubUserIdentity'],
): { kind: 'github-user'; login: string } | null {
  if (!raw || typeof raw !== 'object' || raw.kind !== 'github-user') return null;
  const login = typeof raw.login === 'string' && raw.login.trim() ? raw.login.trim() : null;
  return login ? { kind: 'github-user', login } : null;
}

export function IssueConfirmInteractionCard({
  req,
  threadId,
  submitting,
  error,
  queueMeta,
  onCollapse,
  onSubmit,
}: {
  req: InteractionRequest;
  threadId?: string;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  onSubmit: (decision: unknown) => Promise<boolean>;
}) {
  const { t, locale } = useI18n();
  const cardRef = useRef<HTMLDivElement>(null);
  const titleInputId = useId();
  const bodyInputId = useId();
  const publicNameInputId = useId();

  const initialDraft = useMemo(() => {
    const rawDraft = req.draft;
    if (!rawDraft || typeof rawDraft !== 'object') return null;
    const title = typeof rawDraft.title === 'string' ? rawDraft.title : '';
    const body = typeof rawDraft.body === 'string' ? rawDraft.body : '';
    const type: 'bug' | 'feature' | null =
      rawDraft.type === 'bug' || rawDraft.type === 'feature' ? rawDraft.type : null;
    if (!title.trim() || !body.trim() || !type) return null;
    return { title, body, type };
  }, [req.draft]);

  const primaryIdentity = useMemo(
    () => readIssueIdentity(req.submissionIdentity),
    [req.submissionIdentity],
  );
  const githubUserIdentity = useMemo(
    () => readIssueGithubIdentity(req.githubUserIdentity),
    [req.githubUserIdentity],
  );
  const canConfirmRemotely =
    req.remoteConfirmSupported === true && initialDraft !== null && primaryIdentity !== null;

  const makeInitialDraft = useCallback((): IssueConfirmDraft => {
    const saved = issueConfirmDraftStore.get(threadId, req.requestId);
    const defaultIdentityKind: 'platform' | 'github-user' =
      primaryIdentity?.kind === 'github-user' ? 'github-user' : 'platform';
    if (saved) {
      return {
        ...saved,
        identityKind:
          primaryIdentity?.kind === 'github-user'
            ? 'github-user'
            : saved.identityKind === 'github-user' && githubUserIdentity
              ? 'github-user'
              : 'platform',
      };
    }
    return {
      title: initialDraft?.title ?? '',
      body: initialDraft?.body ?? '',
      type: initialDraft?.type ?? 'bug',
      identityKind: defaultIdentityKind,
      publicName:
        defaultIdentityKind === 'platform'
          ? (req.suggestedPublicName?.trim() || t('thread.interaction.issue.anonymous'))
          : '',
    };
  }, [
    githubUserIdentity,
    initialDraft,
    primaryIdentity?.kind,
    req.requestId,
    req.suggestedPublicName,
    t,
    threadId,
  ]);

  const [draft, setDraft] = useState<IssueConfirmDraft>(makeInitialDraft);
  const [editing, setEditing] = useState(false);
  const [identityExpanded, setIdentityExpanded] = useState(false);
  const [envExpanded, setEnvExpanded] = useState(false);

  const requestKey = `${threadId ?? ''}:${req.requestId}`;
  const makeInitialDraftRef = useRef(makeInitialDraft);
  makeInitialDraftRef.current = makeInitialDraft;

  useEffect(() => {
    const next = makeInitialDraftRef.current();
    setDraft(next);
    setEditing(false);
    setEnvExpanded(false);
    setIdentityExpanded(
      next.identityKind === 'platform' && normalizeIssuePublicName(next.publicName) === null,
    );
  }, [requestKey]);

  if (!canConfirmRemotely || !initialDraft || !primaryIdentity) {
    return (
      <DesktopOnlyCard
        icon={<Globe2 size={14} />}
        title={t('thread.interaction.issueDesktopTitle')}
        body={t('thread.interaction.desktopOnlyBody')}
        badge={t('thread.interaction.desktopOnlyBadge')}
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        busy={submitting}
        error={error}
      />
    );
  }

  const selectedIdentity: NormalizedIssueIdentity =
    primaryIdentity.kind === 'github-user'
      ? primaryIdentity
      : draft.identityKind === 'github-user' && githubUserIdentity
        ? githubUserIdentity
        : primaryIdentity;

  const normalizedPublicName =
    selectedIdentity.kind === 'platform' ? normalizeIssuePublicName(draft.publicName) : null;
  const publicNameInvalid =
    selectedIdentity.kind === 'platform' && normalizedPublicName === null;

  const trimmedTitle = draft.title.trim();
  const trimmedBody = draft.body.trim();
  const canSubmit =
    !submitting &&
    !editing &&
    trimmedTitle.length > 0 &&
    trimmedBody.length > 0 &&
    !publicNameInvalid;

  const updateDraft = (patch: Partial<IssueConfirmDraft>) => {
    setDraft((prev) => {
      const next = { ...prev, ...patch };
      issueConfirmDraftStore.set(threadId, req.requestId, next);
      return next;
    });
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const ok = await onSubmit({
      kind: 'issue_confirm',
      confirmed: true,
      title: trimmedTitle,
      body: trimmedBody,
      type: draft.type,
      submissionIdentity: selectedIdentity,
      ...(selectedIdentity.kind === 'platform' && normalizedPublicName
        ? { publicName: normalizedPublicName }
        : {}),
      uiLanguage: locale,
    });
    if (ok) {
      issueConfirmDraftStore.delete(threadId, req.requestId);
    }
  };

  const handleCancel = async () => {
    if (submitting) return;
    const ok = await onSubmit({ kind: 'issue_confirm', confirmed: false });
    if (ok) {
      issueConfirmDraftStore.delete(threadId, req.requestId);
    }
  };

  const finishEditing = () => {
    setEditing(false);
    cardRef.current?.focus({ preventScroll: true });
  };

  const env = req.env;
  const envSummaryParts = [
    env?.appVersion,
    env?.platform,
    env?.arch,
    env?.osVersion,
    locale,
  ].filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
  const runtimeParts = [env?.harness, env?.modelId].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  );
  const regionLabel =
    env?.region === 'cn' ? 'CN' : env?.region === 'dev' ? 'Dev' : null;
  const hasEnvDetails = envSummaryParts.length > 0 || runtimeParts.length > 0 || Boolean(regionLabel);
  const hasRelatedLogs = draft.body.includes('## 相关日志');

  const identityOptions: NormalizedIssueIdentity[] = [
    primaryIdentity,
    ...(primaryIdentity.kind === 'platform' && githubUserIdentity ? [githubUserIdentity] : []),
  ];

  const attributionLabel =
    selectedIdentity.kind === 'platform'
      ? t('thread.interaction.issue.attribution', {
          name: draft.publicName.trim() || t('thread.interaction.issue.anonymous'),
        })
      : `@${selectedIdentity.login}`;

  return (
    <div
      onKeyDown={(event) => {
        if (submitting || event.repeat || event.nativeEvent.isComposing) return;
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          event.stopPropagation();
          if (editing) finishEditing();
          else void handleSubmit();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (editing) finishEditing();
          else void handleCancel();
        }
      }}
    >
      <CardShell
        cardRef={cardRef}
        icon={<Globe2 size={14} />}
        title={t('thread.interaction.issueTitle')}
        badge={
          draft.type === 'bug'
            ? t('thread.interaction.issue.typeBug')
            : t('thread.interaction.issue.typeFeature')
        }
        headerAction={
          !editing ? (
            <button
              type="button"
              className="nara-icard-icon-btn"
              disabled={submitting}
              title={t('thread.interaction.issue.edit')}
              aria-label={t('thread.interaction.issue.edit')}
              onClick={() => setEditing(true)}
            >
              <Pencil size={13} />
            </button>
          ) : undefined
        }
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        busy={submitting}
        error={error}
        footer={
          <>
            <span className="nara-icard-footer-note">
              {t('thread.interaction.issue.publicNotice')}
            </span>
            <div className="nara-icard-footer-actions">
              <button
                type="button"
                className="nara-icard-btn is-ghost"
                disabled={submitting}
                onClick={() => void handleCancel()}
              >
                {t('thread.interaction.cancel')}
              </button>
              {editing ? (
                <button
                  type="button"
                  className="nara-icard-btn is-primary"
                  disabled={submitting}
                  onClick={finishEditing}
                >
                  {t('thread.interaction.issue.doneEditing')}
                </button>
              ) : (
                <button
                  type="button"
                  className="nara-icard-btn is-primary"
                  disabled={!canSubmit}
                  onClick={() => void handleSubmit()}
                >
                  {submitting && <span className="nara-icard-breathe-dot is-on-cta" aria-hidden="true" />}
                  <span>{t('thread.interaction.issue.publish')}</span>
                </button>
              )}
            </div>
          </>
        }
      >
        {editing ? (
          <div className="nara-icard-form">
            <div className="nara-icard-seg-row" role="radiogroup" aria-label={t('thread.interaction.issue.typeLabel')}>
              {(['bug', 'feature'] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  role="radio"
                  aria-checked={draft.type === kind}
                  disabled={submitting}
                  className={`nara-icard-seg-btn ${draft.type === kind ? 'is-selected' : ''}`}
                  onClick={() => updateDraft({ type: kind })}
                >
                  {kind === 'bug'
                    ? t('thread.interaction.issue.typeBug')
                    : t('thread.interaction.issue.typeFeature')}
                </button>
              ))}
            </div>

            <div className="nara-icard-field">
              <label htmlFor={titleInputId} className="nara-icard-label">
                {t('thread.interaction.issue.titleLabel')}
              </label>
              <input
                id={titleInputId}
                type="text"
                className="nara-icard-input"
                value={draft.title}
                maxLength={TITLE_MAX}
                disabled={submitting}
                onChange={(e) => updateDraft({ title: e.target.value })}
              />
            </div>

            <div className="nara-icard-field">
              <label htmlFor={bodyInputId} className="nara-icard-label">
                {t('thread.interaction.issue.bodyLabel')}
              </label>
              <textarea
                id={bodyInputId}
                className="nara-icard-textarea is-mono"
                rows={6}
                value={draft.body}
                maxLength={BODY_MAX}
                disabled={submitting}
                onChange={(e) => updateDraft({ body: e.target.value })}
              />
            </div>
          </div>
        ) : (
          <div className="nara-icard-issue-preview">
            <h3 className="nara-icard-issue-title">{draft.title}</h3>
            <div className="nara-icard-plan">
              <MarkdownProse text={draft.body} />
            </div>
          </div>
        )}

        {hasRelatedLogs && (
          <p className="nara-icard-hint">{t('thread.interaction.issue.relatedLogsHint')}</p>
        )}

        <div className="nara-icard-disclosure is-bordered">
          <button
            type="button"
            className="nara-icard-disclosure-row"
            aria-expanded={identityExpanded}
            disabled={submitting}
            onClick={() => setIdentityExpanded((open) => !open)}
          >
            <span className="nara-icard-disclosure-main">{attributionLabel}</span>
            <span className="nara-icard-disclosure-meta">
              {t('thread.interaction.issue.identitySettings')}
            </span>
            {identityExpanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          </button>

          {identityExpanded && (
            <div className="nara-icard-disclosure-panel">
              <div className="nara-icard-seg-row" role="radiogroup" aria-label={t('thread.interaction.issue.identitySettings')}>
                {identityOptions.map((opt) => {
                  const selected =
                    selectedIdentity.kind === opt.kind && selectedIdentity.login === opt.login;
                  return (
                    <button
                      key={`${opt.kind}:${opt.login}`}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={submitting}
                      className={`nara-icard-seg-btn ${selected ? 'is-selected' : ''}`}
                      onClick={() => updateDraft({ identityKind: opt.kind })}
                    >
                      {opt.kind === 'platform'
                        ? t('thread.interaction.issue.identityPlatform', { login: opt.login })
                        : t('thread.interaction.issue.identityGithub', { login: opt.login })}
                    </button>
                  );
                })}
              </div>

              <p className="nara-icard-hint">
                {selectedIdentity.kind === 'github-user'
                  ? t('thread.interaction.issue.identityGithubHint')
                  : t('thread.interaction.issue.identityPlatformHint')}
              </p>

              {selectedIdentity.kind === 'platform' && (
                <div className="nara-icard-field">
                  <label htmlFor={publicNameInputId} className="nara-icard-label">
                    {t('thread.interaction.issue.publicNameLabel')}
                  </label>
                  <div className="nara-icard-inline-row">
                    <input
                      id={publicNameInputId}
                      type="text"
                      className={`nara-icard-input ${publicNameInvalid ? 'is-invalid' : ''}`}
                      value={draft.publicName}
                      maxLength={PUBLIC_NAME_MAX}
                      disabled={submitting}
                      aria-invalid={publicNameInvalid || undefined}
                      onChange={(e) => updateDraft({ publicName: e.target.value })}
                    />
                    <button
                      type="button"
                      className="nara-icard-btn is-secondary"
                      disabled={submitting}
                      onClick={() =>
                        updateDraft({ publicName: t('thread.interaction.issue.anonymous') })
                      }
                    >
                      {t('thread.interaction.issue.useAnonymous')}
                    </button>
                  </div>
                  {publicNameInvalid && (
                    <p className="nara-icard-field-error" role="alert">
                      {t('thread.interaction.issue.publicNameInvalid')}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {hasEnvDetails && (
          <div className="nara-icard-disclosure is-bordered">
            <button
              type="button"
              className="nara-icard-disclosure-row"
              aria-expanded={envExpanded}
              disabled={submitting}
              onClick={() => setEnvExpanded((open) => !open)}
            >
              <span className="nara-icard-disclosure-main">
                {t('thread.interaction.issue.environment')}
              </span>
              {envExpanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
            </button>
            {envExpanded && (
              <div className="nara-icard-disclosure-panel">
                {regionLabel && (
                  <p className="nara-icard-hint">
                    {t('thread.interaction.issue.regionLine', { region: regionLabel })}
                  </p>
                )}
                {envSummaryParts.length > 0 && (
                  <p className="nara-icard-hint">{envSummaryParts.join(' / ')}</p>
                )}
                {runtimeParts.length > 0 && (
                  <p className="nara-icard-hint">{runtimeParts.join(' · ')}</p>
                )}
              </div>
            )}
          </div>
        )}
      </CardShell>
    </div>
  );
}
