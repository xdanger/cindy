import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  GHOST_CARD_FORM_MAX_VALUE,
  fitGhostCardRecipients,
  ghostCardRecipients,
  type GhostCardFormField,
} from '@cindy/maker-shared/ghost-card-form';
import { useI18n } from '../../i18n';
import { isImeComposing } from '../../ime';

const EMAIL_ADDR_RE = /^[^\s@<>(),;:"\\[\]]+@[^\s@<>(),;:"\\[\]]+\.[^\s@<>(),;:"\\[\]]{2,}$/;

function stripUnquotedRfc5322Comments(raw: string): string | null {
  let out = '';
  let quoted = false;
  let escaped = false;
  let commentDepth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      if (commentDepth === 0) out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && (quoted || commentDepth > 0)) {
      if (commentDepth === 0) out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"' && commentDepth === 0) {
      quoted = !quoted;
      out += ch;
      continue;
    }
    if (!quoted) {
      if (ch === '(') {
        commentDepth += 1;
        continue;
      }
      if (ch === ')' && commentDepth > 0) {
        commentDepth -= 1;
        if (commentDepth === 0) out += ' ';
        continue;
      }
    }
    if (commentDepth === 0) {
      out += ch;
    }
  }
  if (commentDepth > 0) return null;
  return out.trim();
}

function extractAngleEmail(address: string): string | null {
  const cleaned = stripUnquotedRfc5322Comments(address) ?? address.trim();
  const angleMatch = /<([^<>]+)>$/.exec(cleaned);
  return angleMatch ? angleMatch[1]!.trim() : null;
}

export function isValidRecipientAddress(address: string): boolean {
  const cleaned = stripUnquotedRfc5322Comments(address);
  if (!cleaned) return false;
  const email = extractAngleEmail(cleaned) ?? cleaned;
  return EMAIL_ADDR_RE.test(email);
}

function serializeRecipients(entries: readonly { address: string }[]): string {
  return entries.map((entry) => entry.address).join(', ');
}

function recipientDelimiterState(value: string): {
  inQuoteOrGroup: boolean;
  lastTopLevelDelimiterIndex: number;
} {
  let quoted = false;
  let escaped = false;
  let angle = 0;
  let comment = 0;
  let lastTopLevelDelimiterIndex = -1;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && (quoted || comment > 0)) {
      escaped = true;
      continue;
    }
    if (ch === '"' && comment === 0) {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (ch === '(') {
      comment += 1;
      continue;
    }
    if (ch === ')') {
      comment = Math.max(0, comment - 1);
      continue;
    }
    if (comment > 0) continue;
    if (ch === '<') {
      angle += 1;
      continue;
    }
    if (ch === '>') {
      angle = Math.max(0, angle - 1);
      continue;
    }
    if ((ch === ',' || ch === ';') && angle === 0) {
      lastTopLevelDelimiterIndex = i;
    }
  }
  return {
    inQuoteOrGroup: quoted || comment > 0 || angle > 0,
    lastTopLevelDelimiterIndex,
  };
}

export interface GhostCardDraftCommitResult {
  ok: boolean;
  focusEl?: HTMLElement | null;
}

export type GhostCardDraftCommitMode = 'close' | 'submit';

export type GhostCardDraftCommitHandler = (
  mode: GhostCardDraftCommitMode,
) => GhostCardDraftCommitResult;

function RecipientChipInput({
  field,
  disabled,
  readOnly,
  overflow,
  onOverflowChange,
  registerCommitDraft,
  onChange,
}: {
  field: GhostCardFormField;
  disabled: boolean;
  readOnly: boolean;
  overflow: boolean;
  onOverflowChange: (name: string, overflow: boolean) => void;
  registerCommitDraft?: (fn: GhostCardDraftCommitHandler) => () => void;
  onChange: (name: string, value: string) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const draftRef = useRef('');
  const [draftInvalid, setDraftInvalid] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const entries = ghostCardRecipients(field.value);
  const hasInvalid = entries.some((entry) => !isValidRecipientAddress(entry.address));

  const updateDraft = (next: string) => {
    draftRef.current = next;
    setDraft(next);
  };

  useEffect(() => {
    if (readOnly) {
      if (overflow) onOverflowChange(field.name, false);
      if (draftInvalid) setDraftInvalid(false);
    }
  }, [draftInvalid, field.name, onOverflowChange, overflow, readOnly]);

  useEffect(
    () => () => {
      onOverflowChange(field.name, false);
    },
    [field.name, onOverflowChange],
  );

  const commitText = (raw: string, nextDraft = ''): boolean => {
    const incoming = ghostCardRecipients(raw);
    if (incoming.length === 0) {
      updateDraft(nextDraft);
      setDraftInvalid(false);
      onOverflowChange(field.name, false);
      return true;
    }
    const next = [...entries, ...incoming];
    const serialized = serializeRecipients(next);
    if (serialized.length > GHOST_CARD_FORM_MAX_VALUE) {
      onOverflowChange(field.name, true);
      return false;
    }
    updateDraft(nextDraft);
    setDraftInvalid(false);
    onOverflowChange(field.name, false);
    onChange(field.name, serialized);
    return true;
  };

  const commitPendingDraftRef = useRef<GhostCardDraftCommitHandler>(() => ({ ok: true }));
  commitPendingDraftRef.current = (mode) => {
    if (readOnly || disabled) return { ok: true };
    const trimmed = draftRef.current.trim();
    if (!trimmed) {
      if (overflow || (mode === 'submit' && hasInvalid)) {
        return { ok: false, focusEl: inputRef.current };
      }
      return { ok: true };
    }
    const incoming = ghostCardRecipients(trimmed);
    if (incoming.length === 0) {
      updateDraft('');
      setDraftInvalid(false);
      onOverflowChange(field.name, false);
      return mode === 'submit' && hasInvalid
        ? { ok: false, focusEl: inputRef.current }
        : { ok: true };
    }
    if (incoming.some((entry) => !isValidRecipientAddress(entry.address))) {
      setDraftInvalid(true);
      return { ok: false, focusEl: inputRef.current };
    }
    const ok = commitText(trimmed);
    if (!ok) {
      return { ok: false, focusEl: inputRef.current };
    }
    return mode === 'submit' && hasInvalid
      ? { ok: false, focusEl: inputRef.current }
      : { ok: true };
  };

  useEffect(() => {
    if (!registerCommitDraft) return;
    return registerCommitDraft((mode) => commitPendingDraftRef.current(mode));
  }, [registerCommitDraft]);

  const removeAt = (index: number) => {
    if (disabled || readOnly) return;
    const next = entries.filter((_, idx) => idx !== index);
    onChange(field.name, serializeRecipients(next));
    if (
      overflow &&
      (!draft.trim() ||
        serializeRecipients([...next, ...ghostCardRecipients(draft)]).length <=
          GHOST_CARD_FORM_MAX_VALUE)
    ) {
      onOverflowChange(field.name, false);
    }
  };

  return (
    <div className="nara-gcard-rcpt-editor">
      <div
        className={`nara-gcard-rcpt-box ${disabled ? 'is-disabled' : ''} ${hasInvalid || draftInvalid || overflow ? 'is-invalid' : ''}`}
        onClick={() => {
          if (!disabled && !readOnly) inputRef.current?.focus();
        }}
      >
        {entries.map((entry, idx) => {
          const valid = isValidRecipientAddress(entry.address);
          return (
            <span
              key={`${idx}:${entry.address}`}
              className={`nara-gcard-rcpt-chip ${valid ? '' : 'is-invalid'}`}
              title={valid ? entry.address : `${entry.address} — ${t('ghostCard.recipientInvalid')}`}
            >
              <span className="nara-gcard-rcpt-chip-label">{entry.label}</span>
              {entry.label !== entry.address && (
                <span className="nara-gcard-rcpt-chip-addr">
                  {extractAngleEmail(entry.address) ?? entry.address}
                </span>
              )}
              {!readOnly && (
                <button
                  type="button"
                  className="nara-gcard-rcpt-chip-remove"
                  disabled={disabled}
                  aria-label={t('ghostCard.recipientRemove', { address: entry.address })}
                  title={t('ghostCard.recipientRemove', { address: entry.address })}
                  onClick={(event) => {
                    event.stopPropagation();
                    removeAt(idx);
                  }}
                >
                  <X size={11} strokeWidth={2.2} aria-hidden="true" />
                </button>
              )}
            </span>
          );
        })}
        {!readOnly && (
          <input
            ref={inputRef}
            type="text"
            className="nara-gcard-rcpt-input"
            aria-label={field.label}
            disabled={disabled}
            value={draft}
            maxLength={GHOST_CARD_FORM_MAX_VALUE}
            placeholder={entries.length === 0 ? t('ghostCard.recipientPlaceholder') : undefined}
            onChange={(event) => {
              const nextValue = event.target.value;
              if (draftInvalid) setDraftInvalid(false);
              const { lastTopLevelDelimiterIndex } = recipientDelimiterState(nextValue);
              if (lastTopLevelDelimiterIndex >= 0) {
                const committedPart = nextValue.slice(0, lastTopLevelDelimiterIndex);
                const remainder = nextValue.slice(lastTopLevelDelimiterIndex + 1).trimStart();
                if (!commitText(committedPart, remainder)) {
                  updateDraft(nextValue);
                }
              } else {
                updateDraft(nextValue);
                if (
                  overflow &&
                  (!nextValue.trim() ||
                    serializeRecipients([...entries, ...ghostCardRecipients(nextValue)]).length <=
                      GHOST_CARD_FORM_MAX_VALUE)
                ) {
                  onOverflowChange(field.name, false);
                }
              }
            }}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (event.key === 'Enter') {
                if (draft.trim()) {
                  event.preventDefault();
                  commitText(draft);
                }
                return;
              }
              if (event.key === ',' || event.key === ';') {
                if (recipientDelimiterState(draft).inQuoteOrGroup) return;
                event.preventDefault();
                if (draft.trim()) {
                  commitText(draft);
                }
                return;
              }
              if (
                event.key === 'Backspace' &&
                draft === '' &&
                entries.length > 0 &&
                !disabled
              ) {
                event.preventDefault();
                removeAt(entries.length - 1);
              }
            }}
            onBlur={(event) => {
              const nextTarget = event.relatedTarget as Element | null;
              if (nextTarget?.closest('[data-modal-close="true"], [data-ghost-card-submit="true"]')) {
                return;
              }
              const currentDraft = draftRef.current;
              if (currentDraft.trim()) commitText(currentDraft);
            }}
            onPaste={(event) => {
              const pasted = event.clipboardData?.getData('text/plain') ?? '';
              const el = event.currentTarget;
              const start = el.selectionStart ?? draft.length;
              const end = el.selectionEnd ?? start;
              const before = draft.slice(0, start);
              const after = draft.slice(end);
              const combined = `${before}${pasted}${after}`;
              if (
                /[\r\n]/.test(pasted) ||
                recipientDelimiterState(combined).lastTopLevelDelimiterIndex >= 0
              ) {
                event.preventDefault();
                const normalized = `${before}${pasted.replace(/[\r\n]+/g, ', ')}${after}`;
                if (!commitText(normalized)) {
                  updateDraft(normalized);
                }
              }
            }}
          />
        )}
      </div>
      {overflow && !readOnly && (
        <span className="nara-gcard-rcpt-error" role="alert">
          {t('ghostCard.recipientTooLong')}
        </span>
      )}
      {(hasInvalid || draftInvalid) && !readOnly && (
        <span className="nara-gcard-rcpt-error" role="alert">
          {t('ghostCard.recipientInvalid')}
        </span>
      )}
    </div>
  );
}

export function GhostCardRecipients({
  fields,
  disabled,
  readOnly = false,
  defaultExpanded = false,
  onOverflowChange,
  registerCommitDraft,
  onChange,
}: {
  fields: GhostCardFormField[];
  disabled: boolean;
  readOnly?: boolean;
  defaultExpanded?: boolean;
  onOverflowChange?: (overflow: boolean) => void;
  registerCommitDraft?: (fn: GhostCardDraftCommitHandler) => () => void;
  onChange: (name: string, value: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [counts, setCounts] = useState<number[]>([]);
  const [needsExpansion, setNeedsExpansion] = useState(false);
  const [overflowFields, setOverflowFields] = useState<Record<string, boolean>>({});
  const overflowFieldsRef = useRef<Record<string, boolean>>({});
  const onOverflowChangeRef = useRef(onOverflowChange);
  onOverflowChangeRef.current = onOverflowChange;
  const rootRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);

  const handleFieldOverflow = useCallback((name: string, nextOverflow: boolean) => {
    const prev = overflowFieldsRef.current;
    if (Boolean(prev[name]) === nextOverflow) return;
    const next = { ...prev };
    if (nextOverflow) {
      next[name] = true;
    } else {
      delete next[name];
    }
    overflowFieldsRef.current = next;
    setOverflowFields(next);
    onOverflowChangeRef.current?.(Object.keys(next).length > 0);
  }, []);

  useEffect(() => {
    if (readOnly && Object.keys(overflowFieldsRef.current).length > 0) {
      overflowFieldsRef.current = {};
      setOverflowFields({});
      onOverflowChangeRef.current?.(false);
    }
  }, [readOnly]);

  useEffect(
    () => () => {
      if (Object.keys(overflowFieldsRef.current).length > 0) {
        overflowFieldsRef.current = {};
        onOverflowChangeRef.current?.(false);
      }
    },
    [],
  );

  const hasOverflow = Object.keys(overflowFields).length > 0;

  const summaryFields = fields.filter((field) => field.name !== 'bcc' && !field.collapsed);
  const visibleSummaryFields = summaryFields.length > 0 ? summaryFields : fields;
  const entries = visibleSummaryFields.map((field) => ghostCardRecipients(field.value));
  const signature = JSON.stringify(fields);
  const canExpand = !readOnly || needsExpansion;

  useLayoutEffect(() => {
    const node = rootRef.current;
    const probe = measureRef.current;
    if (!node || expanded || !probe) return;
    const layout = () => {
      const availableWidth = node.clientWidth;
      if (!availableWidth) {
        const fallbackCounts = entries.map((items) => Math.min(items.length, 2));
        const hasHidden =
          fields.some((f) => (f.name === 'bcc' || f.collapsed) && Boolean(f.value.trim())) ||
          entries.some((items, idx) => fallbackCounts[idx]! < items.length);
        setNeedsExpansion(hasHidden);
        setCounts((old) =>
          JSON.stringify(old) === JSON.stringify(fallbackCounts) ? old : fallbackCounts,
        );
        return;
      }
      const width = (key: string) =>
        probe.querySelector<HTMLElement>(`[data-measure="${key}"]`)?.getBoundingClientRect().width ??
        0;
      const groups = entries.map((items, idx) => ({
        label: width(`label-${idx}`),
        chips: items.map((_, chipIdx) => width(`chip-${idx}-${chipIdx}`)),
        more: Array.from({ length: items.length + 1 }, (_, rem) => width(`more-${idx}-${rem}`)),
      }));
      const available = availableWidth - visibleSummaryFields.length * 12;
      const fullCounts = fitGhostCardRecipients(available, groups);
      const hidden =
        fields.some((f) => (f.name === 'bcc' || f.collapsed) && Boolean(f.value.trim())) ||
        entries.some(
          (items, idx) =>
            fullCounts[idx]! < items.length ||
            items.some((entry, chipIdx) => {
              const chip = probe.querySelector<HTMLElement>(
                `[data-measure="chip-${idx}-${chipIdx}"]`,
              );
              return (
                entry.label !== entry.address ||
                (Boolean(chip) && chip!.scrollWidth > chip!.clientWidth)
              );
            }),
        );
      const next =
        !readOnly || hidden
          ? fitGhostCardRecipients(available - width('toggle'), groups)
          : fullCounts;
      setNeedsExpansion(hidden);
      setCounts((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
    };
    layout();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(layout);
    observer.observe(node);
    observer.observe(probe);
    return () => observer.disconnect();
  }, [signature, expanded, readOnly]);

  const expandLabel = t('ghostCard.expandFields');
  const collapseLabel = t('ghostCard.collapseFields');
  const moreLabel = (count: number) => (count ? `+${count}` : '+');

  return (
    <div ref={rootRef} className="nara-gcard-rcpt-root">
      {expanded ? (
        <div className="nara-gcard-rcpt-expanded">
          {fields.map((field, index) => (
            <div key={field.name} className="nara-gcard-rcpt-row">
              <span aria-hidden="true" className="nara-gcard-form-label">
                {field.label}
              </span>
              <RecipientChipInput
                field={field}
                disabled={disabled}
                readOnly={readOnly}
                overflow={Boolean(overflowFields[field.name])}
                onOverflowChange={handleFieldOverflow}
                registerCommitDraft={registerCommitDraft}
                onChange={onChange}
              />
              {index === 0 && (
                <button
                  type="button"
                  aria-expanded="true"
                  disabled={hasOverflow}
                  className="nara-gcard-rcpt-toggle"
                  onClick={() => setExpanded(false)}
                >
                  {collapseLabel}
                </button>
              )}
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="nara-gcard-rcpt-summary">
            {visibleSummaryFields.map((field, idx) => {
              const count = counts[idx] ?? Math.min(entries[idx]!.length, 2);
              const remaining = entries[idx]!.length - count;
              return (
                <div key={field.name} className="nara-gcard-rcpt-group">
                  <span className="nara-gcard-form-label">{field.label}</span>
                  {entries[idx]!.slice(0, count).map((entry, chipIdx) =>
                    canExpand ? (
                      <button
                        key={chipIdx}
                        type="button"
                        className={`nara-gcard-rcpt-chip is-summary ${isValidRecipientAddress(entry.address) ? '' : 'is-invalid'}`}
                        title={entry.address}
                        aria-label={`${field.label}: ${entry.address}`}
                        onClick={() => setExpanded(true)}
                      >
                        <span className="nara-gcard-rcpt-chip-label">{entry.label}</span>
              {entry.label !== entry.address && (
                <span className="nara-gcard-rcpt-chip-addr">
                  {extractAngleEmail(entry.address) ?? entry.address}
                </span>
              )}
                      </button>
                    ) : (
                      <span
                        key={chipIdx}
                        className="nara-gcard-rcpt-chip is-summary"
                        title={entry.address}
                      >
                        <span className="nara-gcard-rcpt-chip-label">{entry.label}</span>
              {entry.label !== entry.address && (
                <span className="nara-gcard-rcpt-chip-addr">
                  {extractAngleEmail(entry.address) ?? entry.address}
                </span>
              )}
                      </span>
                    ),
                  )}
                  {(remaining > 0 || entries[idx]!.length === 0) && (
                    <button
                      type="button"
                      className="nara-gcard-rcpt-more"
                      aria-label={`${field.label}: ${expandLabel} (${entries[idx]!.length})`}
                      onClick={() => setExpanded(true)}
                    >
                      {moreLabel(remaining)}
                    </button>
                  )}
                </div>
              );
            })}
            {canExpand && (
              <button
                type="button"
                aria-expanded="false"
                className="nara-gcard-rcpt-toggle is-end"
                onClick={() => setExpanded(true)}
              >
                {expandLabel}
              </button>
            )}
          </div>
          <div ref={measureRef} aria-hidden="true" className="nara-gcard-rcpt-measure">
            <span data-measure="toggle" className="nara-gcard-rcpt-toggle">
              {expandLabel}
            </span>
            {visibleSummaryFields.map((field, idx) => (
              <div key={field.name} className="nara-gcard-rcpt-measure-group">
                <span data-measure={`label-${idx}`} className="nara-gcard-form-label">
                  {field.label}
                </span>
                {entries[idx]!.map((entry, chipIdx) => (
                  <span
                    key={chipIdx}
                    data-measure={`chip-${idx}-${chipIdx}`}
                    className="nara-gcard-rcpt-chip is-summary"
                  >
                    <span className="nara-gcard-rcpt-chip-label">{entry.label}</span>
              {entry.label !== entry.address && (
                <span className="nara-gcard-rcpt-chip-addr">
                  {extractAngleEmail(entry.address) ?? entry.address}
                </span>
              )}
                  </span>
                ))}
                {Array.from({ length: entries[idx]!.length + 1 }, (_, rem) => (
                  <span
                    key={`more-${rem}`}
                    data-measure={`more-${idx}-${rem}`}
                    className="nara-gcard-rcpt-more"
                  >
                    {moreLabel(rem)}
                  </span>
                ))}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
