import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { Paperclip, Search } from 'lucide-react';
import { useBackLayer } from '../app/useBackLayer';
import { useDismissableLayer } from '../components/useDismissableLayer';
import { isFocusableVisible } from '../components/useModalFocusScope';
import { useI18n } from '../i18n';
import {
  detectIsMac,
  formatShortcutForDisplay,
  matchesShortcut,
  type ShortcutBindings,
} from '../shortcuts';
import type { TranscriptItem } from '../transcriptModel';
import type { RawMessage } from '../types';
import { ThreadFindBar } from './ThreadFindBar';
import { onThreadNavRequest } from './navRequest';
import type { PromptEntry } from './promptIndex';
import { usePromptIndex } from './usePromptIndex';

const RAIL_MIN_WIDTH = 860;
const MIN_PROMPTS = 2;
const MAX_TICKS = 28;
const HOVER_CLOSE_MS = 180;

type NavMode = 'rail' | 'button';

function useNavMode(anchorRef: RefObject<HTMLElement | null>): NavMode {
  const [mode, setMode] = useState<NavMode>('button');
  useLayoutEffect(() => {
    const host = anchorRef.current?.parentElement;
    if (!host) return;
    const hover = window.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? false;
    const measure = () =>
      setMode(hover && host.clientWidth >= RAIL_MIN_WIDTH ? 'rail' : 'button');
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [anchorRef]);
  return mode;
}

function useCurrentPrompt(
  scrollRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  prompts: readonly PromptEntry[],
): string | null {
  const [current, setCurrent] = useState<string | null>(null);
  useEffect(() => {
    const container = scrollRef.current;
    if (!enabled || !container) return;
    const known = new Set(prompts.map((prompt) => prompt.clientId));
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      const box = container.getBoundingClientRect();
      const atEnd = container.scrollHeight - container.scrollTop - container.clientHeight < 24;
      const line = atEnd ? box.bottom : box.top + box.height * 0.4;
      let found: string | null = null;
      for (const row of container.querySelectorAll<HTMLElement>(
        '.nara-msg-user-row[data-message-client-id]',
      )) {
        const clientId = row.dataset.messageClientId;
        if (!clientId || !known.has(clientId)) continue;
        const passed = row.getBoundingClientRect().top <= line;
        if (passed || found === null) found = clientId;
        if (!passed) break;
      }
      setCurrent(found);
    };
    const onScroll = () => {
      frame ??= window.requestAnimationFrame(measure);
    };
    onScroll();
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', onScroll);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [scrollRef, enabled, prompts]);
  return current;
}

function PromptList({
  prompts,
  current,
  hasEarlier,
  loading,
  onLoadEarlier,
  onJump,
}: {
  prompts: readonly PromptEntry[];
  current: string | null;
  hasEarlier: boolean;
  loading: boolean;
  onLoadEarlier: () => void;
  onJump: (clientId: string) => void;
}) {
  const { t } = useI18n();
  const listRef = useRef<HTMLUListElement | null>(null);
  const placedRef = useRef(false);
  const previousRef = useRef<{ first: string | undefined; height: number }>({
    first: undefined,
    height: 0,
  });

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const first = prompts[0]?.clientId;
    const previous = previousRef.current;
    if (!placedRef.current && prompts.length > 0) {
      const active = list.querySelector<HTMLElement>('[aria-current="true"]');
      list.scrollTop = active
        ? active.offsetTop - (list.clientHeight - active.offsetHeight) / 2
        : list.scrollHeight;
      placedRef.current = Boolean(active);
    } else if (previous.first !== undefined && previous.first !== first) {
      list.scrollTop += list.scrollHeight - previous.height;
    }
    previousRef.current = { first, height: list.scrollHeight };
  }, [prompts, current]);

  return (
    <ul ref={listRef} className="nara-prompts-list">
      {hasEarlier && (
        <li>
          <button
            type="button"
            className="nara-prompts-earlier"
            disabled={loading}
            onClick={onLoadEarlier}
          >
            {t(loading ? 'promptNav.loading' : 'promptNav.earlier')}
          </button>
        </li>
      )}
      {prompts.map((prompt) => (
        <li key={prompt.clientId}>
          <button
            type="button"
            className="nara-prompts-item"
            aria-current={prompt.clientId === current ? 'true' : undefined}
            onClick={() => onJump(prompt.clientId)}
            title={prompt.preview || undefined}
          >
            {prompt.preview ? (
              <span>{prompt.preview}</span>
            ) : (
              <span className="is-attachment">
                <Paperclip size={12} aria-hidden="true" />
                {t('promptNav.attachments')}
              </span>
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}

export function ThreadNavLayer({
  threadId,
  items,
  messages,
  scrollRef,
  nearBottomRef,
  active,
  online,
  hasMoreOlder,
  loadingOlder,
  shortcutBindings,
  onLoadOlder,
  onNavigateHash,
}: {
  threadId: string;
  items: readonly TranscriptItem[];
  messages: readonly RawMessage[];
  scrollRef: RefObject<HTMLDivElement | null>;
  nearBottomRef: RefObject<boolean>;
  active: boolean;
  online: boolean;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  shortcutBindings?: ShortcutBindings;
  onLoadOlder: () => void;
  onNavigateHash: (hash: string) => void;
}) {
  const { t } = useI18n();
  const layerRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [finding, setFinding] = useState(false);
  const [findSeq, setFindSeq] = useState(0);
  const mode = useNavMode(layerRef);
  const { prompts, hasEarlier, loading, loadEarlier } = usePromptIndex({
    threadId,
    items,
    messages,
    online,
    wanted: open,
  });
  const available =
    prompts.length >= MIN_PROMPTS ||
    (hasMoreOlder &&
      (prompts.length > 0 || items.some((item) => item.kind === 'user' && item.sharedAuthor)));
  const current = useCurrentPrompt(scrollRef, active && available, prompts);
  const findCombo = shortcutBindings?.findInThread ?? '';

  useEffect(() => {
    setOpen(false);
    setFinding(false);
  }, [threadId]);
  useEffect(() => {
    if (!active) setOpen(false);
  }, [active]);
  useEffect(() => () => window.clearTimeout(closeTimerRef.current), []);

  const returnFocusRef = useRef<HTMLElement | null>(null);
  const rememberFocus = useCallback(() => {
    const focused = document.activeElement;
    if (
      focused instanceof HTMLElement &&
      focused !== document.body &&
      !layerRef.current?.contains(focused)
    ) {
      returnFocusRef.current = focused;
    }
  }, []);
  const openFind = useCallback(() => {
    rememberFocus();
    setOpen(false);
    setFinding(true);
    setFindSeq((seq) => seq + 1);
  }, []);

  const restoreFocus = useCallback(() => {
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    if (target && isFocusableVisible(target)) target.focus({ preventScroll: true });
    else if (mode === 'rail') scrollRef.current?.focus({ preventScroll: true });
  }, [mode, scrollRef]);
  const closeFind = useCallback(() => {
    setFinding(false);
    restoreFocus();
  }, [restoreFocus]);

  useBackLayer(finding && active, closeFind);

  useEffect(() => {
    if (!active) return;
    return onThreadNavRequest(threadId, (target) => {
      if (target === 'find') return openFind();
      rememberFocus();
      setFinding(false);
      setOpen(true);
    });
  }, [active, threadId, openFind, rememberFocus]);

  useEffect(() => {
    if (!active || !findCombo) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !matchesShortcut(event, findCombo, detectIsMac())) return;
      event.preventDefault();
      openFind();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, findCombo, openFind]);

  useDismissableLayer({
    enabled: open,
    refs: [navRef],
    requireFocusWithinForEscape: false,
    onPointerDownOutside: () => setOpen(false),
    onFocusOutside: () => setOpen(false),
    onEscapeKeyDown: () => {
      setOpen(false);
      if (triggerRef.current) triggerRef.current.focus();
      else restoreFocus();
    },
  });

  const jump = (clientId: string) => {
    if (mode === 'button') setOpen(false);
    nearBottomRef.current = false;
    onNavigateHash(`#msg=${encodeURIComponent(clientId)}`);
  };

  const hover =
    mode === 'rail'
      ? {
          onPointerEnter: () => {
            window.clearTimeout(closeTimerRef.current);
            setOpen(true);
          },
          onPointerLeave: () => {
            closeTimerRef.current = window.setTimeout(() => setOpen(false), HOVER_CLOSE_MS);
          },
        }
      : {};
  const ticks = prompts.slice(-MAX_TICKS);
  const findLabel = findCombo
    ? `${t('threadFind.open')} (${formatShortcutForDisplay(findCombo, detectIsMac())})`
    : t('threadFind.open');

  return (
    <div ref={layerRef} className="nara-thread-nav">
      {finding && active && (
        <ThreadFindBar
          scrollRef={scrollRef}
          nearBottomRef={nearBottomRef}
          hasMoreOlder={hasMoreOlder}
          loadingOlder={loadingOlder}
          focusSeq={findSeq}
          onLoadOlder={onLoadOlder}
          onClose={closeFind}
        />
      )}
      {(open || (available && mode === 'rail')) && (
        <div
          ref={navRef}
          className={`nara-prompts is-${mode}${open ? ' is-open' : ''}`}
          {...hover}
        >
          {mode === 'rail' && (
            <button
              ref={triggerRef}
              type="button"
              className="nara-prompts-rail"
              aria-label={t('promptNav.title')}
              aria-haspopup="dialog"
              aria-expanded={open}
              onClick={() => setOpen(true)}
            >
              {ticks.length === 0 && <span className="nara-prompts-tick" />}
              {ticks.map((prompt) => (
                <span
                  key={prompt.clientId}
                  className={`nara-prompts-tick${prompt.clientId === current ? ' is-current' : ''}`}
                />
              ))}
            </button>
          )}
          {open && mode === 'button' && (
            <div
              className="nara-prompts-scrim"
              aria-hidden="true"
              onClick={() => setOpen(false)}
            />
          )}
          {open && (
            <div className="nara-prompts-panel" role="dialog" aria-label={t('promptNav.title')}>
              <div className="nara-prompts-head">
                <span>{t('promptNav.title')}</span>
                <button
                  type="button"
                  className="nara-find-btn"
                  onClick={openFind}
                  title={findLabel}
                  aria-label={t('threadFind.open')}
                >
                  <Search size={14} aria-hidden="true" />
                </button>
              </div>
              <PromptList
                prompts={prompts}
                current={current}
                hasEarlier={hasEarlier}
                loading={loading}
                onLoadEarlier={loadEarlier}
                onJump={jump}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
