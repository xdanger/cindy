import { createContext } from 'react';
import { isScopedPeer } from '@cindy/device-link';
import { allDeepLinkSchemes } from '@cindy/maker-shared/brand-identity';
import {
  navigateRemoteSettings,
  parseSettingsNavigationUrl,
  type SettingsNavigationTarget,
} from '@cindy/maker-shared/settings-navigation';
import { pickBuddyForCanonicalSession } from './net/buddies';
import { makeThreadKey } from './threadKey';
import { formatNaraUrl } from './router';
import type { BuddyProfile, UnifiedThread } from './types';

const SESSION_LINK_PREFIXES = allDeepLinkSchemes().map((scheme) => `${scheme}://session/`);
const SESSION_CARD_PREFIXES = allDeepLinkSchemes().map((scheme) => `${scheme}://session-card/`);
const BARE_SESSION_LINK_RE = new RegExp(
  `(?:${allDeepLinkSchemes().join('|')}):\\/\\/session(?:-card)?\\/[A-Za-z0-9%~_-]+(?:\\.[A-Za-z0-9%~_-]+)*\\/?(?:\\?[A-Za-z0-9%&=~._!*+-]*)?`,
  'g',
);

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNode[];
}

function linkBareSessionUrls(node: MdastNode): void {
  if (!node.children || node.type === 'link' || node.type === 'linkReference') return;
  const next: MdastNode[] = [];
  for (const child of node.children) {
    if (child.type !== 'text' || !child.value) {
      linkBareSessionUrls(child);
      next.push(child);
      continue;
    }
    const value = child.value;
    let cursor = 0;
    for (const match of value.matchAll(BARE_SESSION_LINK_RE)) {
      const url = match[0].replace(/[.,;:!?]+$/, '');
      if (!parseSessionDeepLink(url) && !parseSessionCardDeepLink(url)) continue;
      if (match.index > cursor) next.push({ type: 'text', value: value.slice(cursor, match.index) });
      next.push({ type: 'link', url, children: [{ type: 'text', value: url }] });
      cursor = match.index + url.length;
    }
    if (cursor === 0) next.push(child);
    else if (cursor < value.length) next.push({ type: 'text', value: value.slice(cursor) });
  }
  node.children = next;
}

export function remarkSessionLinks() {
  return (tree: MdastNode) => linkBareSessionUrls(tree);
}

export interface SessionDeepLink {
  sessionId: string;
  deviceId: string | null;
  messageClientId: string | null;
}

export interface SessionCardDeepLink {
  sessionId: string;
  deviceId: string | null;
  title: string | null;
  wake: 'created' | 'resumed' | 'already-active';
  lastActive: string | null;
}

export function parseSessionCardDeepLink(url: string): SessionCardDeepLink | null {
  const prefix = SESSION_CARD_PREFIXES.find((candidate) => url.startsWith(candidate));
  if (!prefix) return null;
  const rest = url.slice(prefix.length);
  const hashIdx = rest.indexOf('#');
  const noHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const queryIdx = noHash.indexOf('?');
  const rawId = (queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash).replace(/\/+$/, '');
  const sessionId = decodeComponent(rawId);
  if (!sessionId) return null;
  let deviceId: string | null = null;
  let title: string | null = null;
  let wake: SessionCardDeepLink['wake'] = 'already-active';
  let lastActive: string | null = null;
  if (queryIdx >= 0) {
    const params = new URLSearchParams(noHash.slice(queryIdx + 1));
    const rawWake = params.get('wake');
    if (rawWake === 'created' || rawWake === 'resumed' || rawWake === 'already-active') {
      wake = rawWake;
    }
    const rawTitle = params.get('title')?.trim();
    if (rawTitle) title = rawTitle;
    const rawDevice = params.get('device')?.trim();
    if (rawDevice) deviceId = rawDevice;
    const rawLastActive = params.get('last_active')?.trim() || params.get('lastActive')?.trim();
    if (rawLastActive) lastActive = rawLastActive;
  }
  return { sessionId, deviceId, title, wake, lastActive };
}

export function parseSessionDeepLink(url: string): SessionDeepLink | null {
  const prefix = SESSION_LINK_PREFIXES.find((candidate) => url.startsWith(candidate));
  if (!prefix) return null;
  const rest = url.slice(prefix.length);
  const hashIdx = rest.indexOf('#');
  const noHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const queryIdx = noHash.indexOf('?');
  const rawId = (queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash).replace(/\/+$/, '');
  const sessionId = decodeComponent(rawId);
  if (!sessionId) return null;
  let deviceId: string | null = null;
  let messageClientId: string | null = null;
  if (queryIdx >= 0) {
    for (const pair of noHash.slice(queryIdx + 1).split('&')) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = pair.slice(0, eqIdx);
      if (key !== 'message' && key !== 'device') continue;
      if ((key === 'message' ? messageClientId : deviceId) !== null) continue;
      const value = decodeComponent(pair.slice(eqIdx + 1));
      if (!value) continue;
      if (key === 'message') messageClientId = value;
      else deviceId = value;
    }
  }
  return { sessionId, deviceId, messageClientId };
}

function decodeComponent(value: string): string | null {
  try {
    return decodeURIComponent(value) || null;
  } catch {
    return null;
  }
}

export const ArchivedThreadLookupContext = createContext<(threadId: string) => boolean>(() => false);

export const KnownThreadLookupContext = createContext<(threadId: string) => UnifiedThread | undefined>(
  () => undefined,
);

export const BuddyLookupContext = createContext<readonly BuddyProfile[]>([]);

function isEstablishedBuddyMigrationSource(
  buddies: readonly BuddyProfile[],
  target: BuddyProfile,
  sourceDeviceId: string,
): boolean {
  if (
    target.migratedMemberKeys?.some(
      (m) => m.executorId === sourceDeviceId && m.botId === target.botId,
    )
  ) {
    return true;
  }
  return buddies.some(
    (b) =>
      b.executorId === sourceDeviceId &&
      !b.executorOnline &&
      b.botId === target.botId &&
      b.canonicalSessionId === target.canonicalSessionId,
  );
}

export function resolveSessionDeepLinkDeviceId(
  link: Pick<SessionDeepLink, 'sessionId' | 'deviceId'>,
  fallbackDeviceId: string,
  buddies?: readonly BuddyProfile[],
): string | null {
  const explicitDeviceId = link.deviceId || null;
  if (explicitDeviceId === 'local') return null;
  if (!explicitDeviceId && isScopedPeer(fallbackDeviceId)) return null;
  const fallback = fallbackDeviceId || null;
  const preferred = explicitDeviceId ?? fallback;
  if (buddies && buddies.length > 0) {
    const picked = pickBuddyForCanonicalSession(buddies, link.sessionId, preferred);
    if (picked) {
      if (!explicitDeviceId) return picked.executorId;
      if (
        picked.executorOnline &&
        picked.executorId !== explicitDeviceId &&
        isEstablishedBuddyMigrationSource(buddies, picked, explicitDeviceId)
      ) {
        return picked.executorId;
      }
    }
  }
  return preferred;
}

export function sessionDeepLinkHref(
  link: SessionDeepLink,
  fallbackDeviceId: string,
  isArchived: (threadId: string) => boolean = () => false,
  currentSearch = typeof window !== 'undefined' ? window.location.search : '',
  buddies?: readonly BuddyProfile[],
): string | null {
  const deviceId = resolveSessionDeepLinkDeviceId(link, fallbackDeviceId, buddies);
  if (!deviceId) return null;
  const threadId = makeThreadKey(deviceId, link.sessionId);
  const statusMode = isArchived(threadId) ? 'archived' : 'active';
  const path = formatNaraUrl({ kind: 'threads', statusMode, threadId }, currentSearch);
  return link.messageClientId ? `${path}#msg=${encodeURIComponent(link.messageClientId)}` : path;
}

export function isMessageDeepLink(url: string): boolean {
  return (
    parseSessionDeepLink(url) !== null ||
    parseSessionCardDeepLink(url) !== null ||
    parseSettingsNavigationUrl(url) !== null
  );
}

export type SettingsLinkOutcome = 'show-desktop' | 'opened' | 'unavailable';

export async function openSettingsOnDevice(
  target: SettingsNavigationTarget,
  thread: { executorId: string; executorOnline: boolean },
  navigate: (target: SettingsNavigationTarget) => Promise<unknown>,
): Promise<SettingsLinkOutcome> {
  const onThreadDevice = target.deviceId === thread.executorId;
  if (onThreadDevice && !thread.executorOnline) return 'unavailable';
  try {
    await navigateRemoteSettings(target, () => navigate(target), () => undefined);
  } catch {
    return 'unavailable';
  }
  return onThreadDevice ? 'show-desktop' : 'opened';
}

export function createSettingsLinkOpener(deps: {
  mounted: () => boolean;
  inFront: () => boolean;
  thread: () => { id: string; executorId: string; executorOnline: boolean };
  activeTabId: () => string;
  navigate: (target: SettingsNavigationTarget) => Promise<unknown>;
  showRemoteDesktop: () => boolean;
  notify: (outcome: Exclude<SettingsLinkOutcome, 'show-desktop'>) => void;
}): (target: SettingsNavigationTarget) => Promise<boolean> {
  let latest = 0;
  return async (target) => {
    const seq = ++latest;
    const thread = deps.thread();
    const tabAtClick = deps.activeTabId();
    const outcome = await openSettingsOnDevice(target, thread, deps.navigate);
    const succeeded = outcome !== 'unavailable';
    if (seq !== latest || !deps.mounted() || deps.thread().id !== thread.id) return succeeded;
    if (
      outcome === 'show-desktop' &&
      deps.inFront() &&
      deps.activeTabId() === tabAtClick &&
      deps.showRemoteDesktop()
    ) {
      return true;
    }
    deps.notify(outcome === 'unavailable' ? 'unavailable' : 'opened');
    return succeeded;
  };
}
