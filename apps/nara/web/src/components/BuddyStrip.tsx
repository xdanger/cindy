import { CreationButton } from './BuddyCreation';
import { handleMenuKeyDown } from './menuNavigation';
import { useDismissableLayer } from './useDismissableLayer';
import { useContext, useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquareDashed } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import type { BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';
import {
  resolveBotGroupPictureUrl,
  resolveBotGroupPreviewText,
  resolveBotGroupRunningState,
  resolveBotGroupSidebarMembers,
  resolveBotGroupTitle,
  resolveBotGroupUnreadInfo,
  type BotGroupLocalReadState,
  type UnifiedBotGroup,
} from '../net/botGroups';
import { isBuddyMainThread, pickPrimaryThreadForBuddy } from '../net/buddies';
import {
  buildDispatchedTasksByBuddy,
  nextBuddyTaskSnoozeExpiryMs,
  type BuddyDispatchedTaskItem,
} from '../net/buddyTasks';
import type { BuddyProfile, UnifiedThread } from '../types';
import { useMinuteClock } from '../useMinuteClock';
import { BuddyAvatar } from './BuddyAvatar';
import { OutboxCountsContext, sumUnsent, useUnsentLabel } from './OutboxMark';
import { groupConversationId } from '../outbox';
import { BotGroupAvatar } from './botGroups/BotGroupAvatar';
import { resolveBuddyPresence, useExecutorPresence } from '../executorPresence';
import { resolveContextMenuAnchor, type Point } from '../threadContextMenuModel';
import { publishNumberTargets } from '../numberShortcutTargets';

function threadMatchesQuery(thread: UnifiedThread, query: string): boolean {
  return (
    thread.title.toLowerCase().includes(query) ||
    (thread.preview?.toLowerCase().includes(query) ?? false) ||
    thread.executorName.toLowerCase().includes(query)
  );
}

function buddyMatchesQuery(
  buddy: BuddyProfile,
  primaryThread: UnifiedThread | null,
  dispatchedTasks: readonly BuddyDispatchedTaskItem[],
  rawQuery: string,
): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (
    buddy.name.toLowerCase().includes(q) ||
    (buddy.description?.toLowerCase().includes(q) ?? false) ||
    (buddy.lastMessagePreview?.toLowerCase().includes(q) ?? false) ||
    buddy.executorName.toLowerCase().includes(q) ||
    (primaryThread != null && threadMatchesQuery(primaryThread, q))
  ) {
    return true;
  }
  return dispatchedTasks.some((item) => threadMatchesQuery(item.thread, q));
}

function groupMatchesQuery(
  group: UnifiedBotGroup,
  title: string,
  preview: string,
  memberNames: readonly string[],
  rawQuery: string,
): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (title.toLowerCase().includes(q) || preview.toLowerCase().includes(q)) return true;
  return memberNames.some((name) => name.toLowerCase().includes(q));
}

export function useBuddyTasks(buddies: BuddyProfile[], threads: UnifiedThread[]) {
  const MAX_TIMEOUT_MS = 2_147_483_647;
  const minuteNow = useMinuteClock();
  const [snoozeTickMs, setSnoozeTickMs] = useState(0);
  const effectiveNowMs = Math.max(minuteNow, snoozeTickMs);
  const nextSnoozeAt = useMemo(
    () => nextBuddyTaskSnoozeExpiryMs(threads, effectiveNowMs),
    [threads, effectiveNowMs],
  );

  useEffect(() => {
    if (nextSnoozeAt === null) return;
    const delay = Math.min(Math.max(50, nextSnoozeAt - Date.now() + 50), MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      setSnoozeTickMs(Date.now());
    }, delay);
    return () => clearTimeout(timer);
  }, [nextSnoozeAt]);

  return useMemo(
    () => buildDispatchedTasksByBuddy(buddies, threads, effectiveNowMs),
    [buddies, threads, effectiveNowMs],
  );
}

const PIN_DIVIDER_SPACE_PX = 9;

export function BuddyStrip({
  creation,
  stages,
  buddies,
  threads,
  tasks,
  botGroups = [],
  botGroupDetails = {},
  botGroupReads = {},
  activeBuddyId,
  activeGroupId,
  isMobile,
  drawerOpen,
  query,
  onSelectBuddy,
  onSelectGroup,
  onOpenBuddySettings,
  onThreadContextMenu,
}: {
  creation?: import('../useBuddyCreation').CreationActions;
  stages?: Record<string, 'preparing' | 'failed'>;
  buddies: BuddyProfile[];
  threads: UnifiedThread[];
  tasks: ReturnType<typeof useBuddyTasks>;
  botGroups?: UnifiedBotGroup[];
  botGroupDetails?: Readonly<Record<string, BotGroupRemoteChatData>>;
  botGroupReads?: Readonly<Record<string, BotGroupLocalReadState>>;
  activeBuddyId: string | null;
  activeGroupId?: string | null;
  isMobile: boolean;
  drawerOpen?: boolean;
  query: string;
  onSelectBuddy: (buddy: BuddyProfile, action: 'avatar' | 'mainChat' | 'showTasks') => void;
  onSelectGroup?: (group: UnifiedBotGroup) => void;
  onOpenBuddySettings?: (buddy: BuddyProfile, deviceId?: string) => void;
  onThreadContextMenu?: (
    thread: UnifiedThread,
    position: Point,
    isMain: boolean,
    buddyId: string,
  ) => void;
}) {
  const { t, locale } = useI18n();
  const presence = useExecutorPresence();
  const outboxCounts = useContext(OutboxCountsContext);
  const unsentLabel = useUnsentLabel();
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  const timer = useRef<number>(0);
  const [menu, setMenu] = useState<{ id: string; point: Point; trigger: HTMLButtonElement } | null>(
    null,
  );
  const menuRef = useRef<HTMLDivElement>(null);
  const [stop, setStop] = useState('');
  const frozen = isMobile ? !!drawerOpen : hover || focus || scrolling || !!menu;
  const order = useRef<string[]>([]);
  const positions = useRef(new Map<string, number>());
  const selected = activeGroupId ? 'group:' + activeGroupId : 'buddy:' + activeBuddyId;
  const size = isMobile ? 44 : 40;
  const entries = useMemo(() => {
    const items = buddies.map((buddy) => {
      const primary = pickPrimaryThreadForBuddy(threads, buddy);
      const dispatched = tasks.get(buddy.id) ?? [];
      return {
        key: 'buddy:' + buddy.id,
        buddy,
        primary,
        group: null as UnifiedBotGroup | null,
        name: buddy.name,
        pin: Number((buddy.pinnedAt ?? 0) > 0),
        time: buddy.lastReplyAt ?? 0,
        matches: buddyMatchesQuery(buddy, primary, dispatched, query),
        needs: buddy.needsYou,
        running: buddy.running,
        failed:
          stages?.[buddy.id] === 'failed' || dispatched.some((item) => item.status === 'error'),
        offline: resolveBuddyPresence(presence, buddy) === 'offline',
        avatar: <BuddyAvatar buddy={buddy} size={size} />,
      };
    });
    const result: Array<Omit<(typeof items)[number], 'buddy'> & { buddy: BuddyProfile | null }> =
      items;
    for (const group of botGroups) {
      const detail = botGroupDetails[group.id] ?? null;
      if (detail?.archived || detail?.dissolvedAt) continue;
      const name = resolveBotGroupTitle(group, locale);
      const members = resolveBotGroupSidebarMembers(group, buddies, locale, detail);
      const unread = resolveBotGroupUnreadInfo(group, botGroupReads[group.id], detail);
      const run = resolveBotGroupRunningState(group, detail);
      result.push({
        key: 'group:' + group.id,
        buddy: null,
        primary: null,
        group,
        name,
        pin: 0,
        time: Math.max(
          group.item.display.lastReplyAt ?? 0,
          detail?.lastReplyAt ?? 0,
          detail?.lastMessage?.authorKind === 'bot' ||
            (detail?.lastMessage?.authorKind === 'user' && detail.lastMessage.isSelf === false)
            ? detail.lastMessage.createdAt
            : 0,
        ),
        matches: groupMatchesQuery(
          group,
          name,
          resolveBotGroupPreviewText(group, locale),
          members.map((m) => m.displayName || m.name),
          query,
        ),
        needs: !unread.muted && (run.awaiting || (group.id !== activeGroupId && unread.unread)),
        running: !unread.muted && run.running,
        failed: false,
        offline: !group.hasOnlineHost,
        avatar: (
          <BotGroupAvatar
            members={members}
            groupName={name}
            pictureUrl={detail?.avatarUrl ?? resolveBotGroupPictureUrl(group)}
            executorId={group.primaryDeviceId}
            executorOnline={group.hasOnlineHost}
            size={size}
          />
        ),
      });
    }
    return result.sort((a, b) => b.pin - a.pin || b.time - a.time || a.key.localeCompare(b.key));
  }, [
    buddies,
    threads,
    tasks,
    botGroups,
    botGroupDetails,
    botGroupReads,
    locale,
    size,
    query,
    presence,
    activeGroupId,
    stages,
  ]);
  const ordered = frozen
    ? [...entries].sort((a, b) => {
        const rank = (key: string) =>
          order.current.includes(key) ? order.current.indexOf(key) : Infinity;
        return rank(a.key) - rank(b.key);
      })
    : entries;
  const visible = ordered.filter((item) => item.matches);
  const showAdd =
    !!creation && !query.trim() && (entries.length > 0 || creation.buddy || creation.group);
  const tabKey =
    showAdd && focus && stop === 'add'
      ? 'add'
      : (visible.find((item) => item.key === (focus ? stop : selected))?.key ??
        visible[0]?.key ??
        'add');
  const firstUnpinned = visible.findIndex((item) => !item.pin);
  const pinBoundary =
    firstUnpinned > 0 && visible.slice(firstUnpinned).every((item) => !item.pin) ? firstUnpinned : -1;
  const signature =
    visible.map((item) => item.key + Number(item.needs)).join('|') + '#' + pinBoundary;
  const numberTargets = useRef({ visible, onSelectBuddy, onSelectGroup });
  numberTargets.current = { visible, onSelectBuddy, onSelectGroup };
  const numberKeys = visible.map((item) => item.key).join('|');
  useLayoutEffect(
    () =>
      publishNumberTargets(
        'buddy',
        numberTargets.current.visible.map(({ key }) => ({ key })),
        ({ key }) => {
          const latest = numberTargets.current;
          const entry = latest.visible.find((item) => item.key === key);
          if (entry?.buddy) latest.onSelectBuddy(entry.buddy, 'avatar');
          else if (entry?.group) latest.onSelectGroup?.(entry.group);
        },
      ),
    [numberKeys],
  );
  useLayoutEffect(() => {
    order.current = ordered.map((item) => item.key);
    const strip = ref.current;
    if (!strip) return;
    const next = new Map<string, number>();
    for (const button of strip.querySelectorAll('button')) {
      const key = button.dataset.key!;
      next.set(key, button.offsetLeft);
      const dx = (positions.current.get(key) ?? button.offsetLeft) - button.offsetLeft;
      if (
        dx &&
        !frozen &&
        !query &&
        window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches
      )
        for (const child of button.children) {
          child.animate?.(
            [{ transform: 'translateX(' + dx + 'px)' }, { transform: 'translateX(0)' }],
            { duration: 200, easing: 'ease-out' },
          );
        }
    }
    positions.current = next;
  });
  useLayoutEffect(() => {
    const strip = ref.current;
    if (!strip) return;
    const edges = () => {
      const left = strip.scrollLeft,
        right = left + strip.clientWidth;
      strip.classList.toggle('left', left > 1);
      strip.classList.toggle('right', right < strip.scrollWidth - 1);
      const needs = [...strip.querySelectorAll<HTMLElement>('.needs')];
      strip.parentElement!.classList.toggle(
        'before',
        needs.some((el) => el.offsetLeft + el.offsetWidth / 2 < left),
      );
      strip.parentElement!.classList.toggle(
        'after',
        needs.some((el) => el.offsetLeft + el.offsetWidth / 2 > right),
      );
    };
    const resize = () => {
      const divider = strip.querySelector('.after-pins') ? PIN_DIVIDER_SPACE_PX : 0;
      const width = strip.clientWidth - 12 - divider;
      const count = strip.childElementCount;
      const slots = Math.max(1, Math.floor((width + 2) / 50));
      strip.style.setProperty(
        '--item',
        (count <= slots
          ? Math.min(58, (width + 2) / Math.max(count, 1) - 2)
          : (width + 2) / (slots - 0.5) - 2) + 'px',
      );
      edges();
    };
    resize();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize);
    observer?.observe(strip);
    const wheel = (e: WheelEvent) => {
      if (
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        Math.abs(e.deltaX) >= Math.abs(e.deltaY) ||
        strip.scrollWidth <= strip.clientWidth
      )
        return;
      e.preventDefault();
      strip.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 16 : 1);
    };
    strip.addEventListener('wheel', wheel, { passive: false });
    strip.addEventListener('scroll', edges);
    return () => {
      observer?.disconnect();
      strip.removeEventListener('wheel', wheel);
      strip.removeEventListener('scroll', edges);
    };
  }, [signature, entries.length, showAdd]);
  const selectedIndex = visible.findIndex((item) => item.key === selected);
  useEffect(() => {
    const strip = ref.current;
    const item = strip?.querySelector<HTMLElement>('[aria-current]');
    if (!strip || !item) return;
    if (document.activeElement?.classList.contains('nara-create-trigger')) {
      item.focus({ preventScroll: true });
    }
    const reveal = () => {
      const left = item.offsetLeft - 18;
      const right = item.offsetLeft + item.offsetWidth + 18;
      if (strip.scrollLeft > left) strip.scrollLeft = Math.max(0, left);
      else if (strip.scrollLeft + strip.clientWidth < right)
        strip.scrollLeft = right - strip.clientWidth;
    };
    reveal();
    const frame = window.requestAnimationFrame?.(reveal);
    return () => window.cancelAnimationFrame?.(frame);
  }, [selected, selectedIndex, pinBoundary]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const context = visible.find((item) => item.key === menu?.id);
  const buddy = context?.buddy;
  const closeMenu = () => {
    setMenu(null);
    menu?.trigger.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!menu) return;
    if (!buddy) {
      setMenu(null);
      return;
    }
    menuRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
      ?.focus({ preventScroll: true });
  }, [menu, buddy?.id]);
  useDismissableLayer({
    enabled: !!menu,
    refs: [menuRef],
    onEscapeKeyDown: closeMenu,
    onPointerDownOutside: () => setMenu(null),
    onFocusOutside: () => setMenu(null),
  });
  if (!entries.length && !showAdd && !(creation?.buddy || creation?.group)) return null;
  return (
    <div className="nara-strip-frame">
      <div
        ref={ref}
        className="nara-buddy-strip"
        data-owns-horizontal-swipe=""
        role="toolbar"
        aria-label={t('nav.buddies')}
        onPointerEnter={(e) => setHover(e.pointerType === 'mouse')}
        onPointerLeave={() => setHover(false)}
        onScroll={() => {
          setScrolling(true);
          clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setScrolling(false), 180);
        }}
        onFocus={(e) => {
          setFocus(true);
          setStop(e.target.dataset.key ?? '');
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setFocus(false);
        }}
        onKeyDown={(e) => {
          const buttons = [...e.currentTarget.querySelectorAll('button')];
          const i = buttons.indexOf(e.target as HTMLButtonElement);
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            e.currentTarget
              .closest('aside')
              ?.querySelector<HTMLElement>('.nara-thread-list .nara-thread-row')
              ?.focus();
            return;
          }
          const index = (
            { Home: 0, End: buttons.length - 1, ArrowLeft: i - 1, ArrowRight: i + 1 } as Record<
              string,
              number
            >
          )[e.key];
          if (index !== undefined) {
            e.preventDefault();
            buttons[index]?.focus();
            buttons[index]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
          }
        }}
      >
        {visible.map(({ key, name, pin, buddy, group, primary, avatar, needs, running, offline, failed }, i) => {
          const unsent = sumUnsent(
            outboxCounts,
            (id) =>
              id === (group ? groupConversationId(group.id) : (primary?.id ?? buddy?.canonicalThreadId)),
          );
          const label = [
            name,
            buddy?.executorName,
            pin && t('buddy.pinned'),
            offline && t('buddy.offlineLabel', { name }),
            needs && t('threads.needYou'),
            running && t('threads.running'),
            failed && t('buddy.tasks.status.error'),
            unsentLabel(unsent),
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <button
              type="button"
              key={key}
              data-key={key}
              aria-label={label}
              title={label}
              aria-current={selected === key ? 'page' : undefined}
              aria-haspopup={buddy ? 'menu' : undefined}
              aria-expanded={buddy ? menu?.id === key : undefined}
              tabIndex={tabKey === key ? 0 : -1}
              className={[
                'nara-strip-item',
                group && 'group',
                i === pinBoundary && 'after-pins',
                offline && 'offline',
                needs && 'needs',
                running && 'running',
                buddy && stages?.[buddy.id] === 'preparing' && 'preparing',
              ]
                .filter(Boolean)
                .join(' ')}
              onClick={(e) => {
                e.currentTarget.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
                if (buddy) onSelectBuddy(buddy, 'avatar');
                else if (group) onSelectGroup?.(group);
              }}
              onContextMenu={(e) => {
                if (buddy) {
                  e.preventDefault();
                  setMenu({
                    id: key,
                    point: resolveContextMenuAnchor(e),
                    trigger: e.currentTarget,
                  });
                }
              }}
            >
              <span className="nara-strip-face">
                <span style={{ animationDelay: -i * 0.37 + 's' }}>{avatar}</span>
                {failed || unsent.failed > 0 ? (
                  <b>!</b>
                ) : unsent.waiting > 0 ? (
                  <b className="is-waiting">
                    <MessageSquareDashed size={9} strokeWidth={2.6} aria-hidden="true" />
                  </b>
                ) : null}
              </span>
              <span className="nara-strip-name">{name}</span>
            </button>
          );
        })}
        {showAdd && creation && (
          <CreationButton actions={creation} size={size} tabIndex={tabKey === 'add' ? 0 : -1} />
        )}
      </div>
      {menu &&
        buddy &&
        context &&
        createPortal(
          <div
            className="nara-ctx-menu"
            role="menu"
            ref={menuRef}
            style={{
              left: Math.max(8, Math.min(innerWidth - 290, menu.point.x)),
              top: Math.max(8, Math.min(innerHeight - 180, menu.point.y)),
            }}
            aria-label={buddy.name}
            onKeyDown={handleMenuKeyDown}
            onClick={closeMenu}
          >
            <button className="nara-ctx-item" role="menuitem" onClick={() => onSelectBuddy(buddy, 'mainChat')}>
              {t('buddy.mainChat', { name: buddy.name })}
            </button>
            <button
              className="nara-ctx-item"
              role="menuitem"
              onClick={() => {
                onSelectBuddy(buddy, 'showTasks');
                requestAnimationFrame(() =>
                  document
                    .querySelector<HTMLElement>('.nara-thread-list .nara-thread-row')
                    ?.focus(),
                );
              }}
            >
              {t('buddy.strip.tasks', { name: buddy.name })}
            </button>
            <button
              className="nara-ctx-item"
              role="menuitem"
              onClick={() => onOpenBuddySettings?.(buddy, buddy.executorId)}
            >
              {t('buddy.settings.open')}
            </button>
            {context.primary && (
              <button
                className="nara-ctx-item"
                role="menuitem"
                onClick={() =>
                  onThreadContextMenu?.(
                    context.primary!,
                    menu.point,
                    isBuddyMainThread(buddy, context.primary!.id),
                    buddy.id,
                  )
                }
              >
                {t('messageActionBar.moreActions')}
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
