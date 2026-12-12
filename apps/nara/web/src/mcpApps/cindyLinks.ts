import {
  parseSettingsNavigationUrl,
  type SettingsNavigationTarget,
} from '@cindy/maker-shared/settings-navigation';
import { parseSessionDeepLink, sessionDeepLinkHref } from '../messageLinks';
import {
  SETTINGS_SECTIONS,
  formatNaraUrl,
  resolveInternalNaraLink,
  type InternalNaraLink,
  type SettingsSection,
} from '../router';
import type { BuddyProfile } from '../types';

const MAX_LINK_LENGTH = 8192;
const NARA_SETTINGS_SECTION_SET = new Set<string>(SETTINGS_SECTIONS);

export interface McpAppLinkHandlerDeps {
  executionDeviceId: string;
  isArchived?: (threadId: string) => boolean;
  buddies?: readonly BuddyProfile[];
  navigateInternal?: ((target: InternalNaraLink) => void) | null;
  onOpenSettingsLink?: ((target: SettingsNavigationTarget) => Promise<boolean | void>) | null;
  navigateDeviceSettings?: ((target: SettingsNavigationTarget) => Promise<unknown>) | null;
  openExternalWindow?: (url: string) => boolean | void;
  onBlockedExternalLink?: (url: string) => void;
}

function parseDirectNaraSettingsSection(rawUrl: string): SettingsSection | null {
  const match = /^cindy:\/\/settings\/([a-z-]+)(?:\/)?(?:\?[^#]*)?(?:#.*)?$/i.exec(rawUrl);
  if (!match) return null;
  const candidate = match[1]!.toLowerCase();
  return NARA_SETTINGS_SECTION_SET.has(candidate) ? (candidate as SettingsSection) : null;
}

function mapRemoteSettingsTabToNaraSection(tab: string): SettingsSection | null {
  if (tab === 'plugins' || tab === 'ghosts') return 'plugins';
  if (tab === 'mcp') return 'mcp';
  if (tab === 'appearance') return 'appearance';
  if (tab === 'shortcuts') return 'shortcuts';
  if (tab === 'general') return 'general';
  return null;
}

function navigateToInternalHref(
  href: string,
  navigateInternal?: ((target: InternalNaraLink) => void) | null,
): void {
  const target = resolveInternalNaraLink(href);
  if (target && !target.requiresReload && navigateInternal) {
    navigateInternal(target);
    return;
  }
  if (typeof window !== 'undefined') {
    window.location.assign(href);
  }
}

export async function openMcpAppLink(
  rawUrl: string,
  deps: McpAppLinkHandlerDeps,
  isCurrent?: () => boolean,
): Promise<void> {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > MAX_LINK_LENGTH || /[\x00-\x1f]/.test(rawUrl)) {
    throw new Error('MCP_APP_INVALID_LINK');
  }
  if (isCurrent && !isCurrent()) {
    throw new Error('MCP_APP_LINK_NOT_AUTHORIZED');
  }

  if (rawUrl.startsWith('cindy://')) {
    const sessionLink = parseSessionDeepLink(rawUrl);
    if (sessionLink) {
      const search = typeof window !== 'undefined' ? window.location.search : '';
      const href = sessionDeepLinkHref(
        sessionLink,
        deps.executionDeviceId,
        deps.isArchived,
        search,
        deps.buddies,
      );
      if (!href) throw new Error('MCP_APP_INVALID_LINK');
      if (isCurrent && !isCurrent()) throw new Error('MCP_APP_LINK_NOT_AUTHORIZED');
      navigateToInternalHref(href, deps.navigateInternal);
      return;
    }

    const directSection = parseDirectNaraSettingsSection(rawUrl);
    if (directSection) {
      const search = typeof window !== 'undefined' ? window.location.search : '';
      const href = formatNaraUrl({ kind: 'settings', section: directSection }, search);
      if (isCurrent && !isCurrent()) throw new Error('MCP_APP_LINK_NOT_AUTHORIZED');
      navigateToInternalHref(href, deps.navigateInternal);
      return;
    }

    const remoteSettings = parseSettingsNavigationUrl(rawUrl);
    if (remoteSettings) {
      if (isCurrent && !isCurrent()) throw new Error('MCP_APP_LINK_NOT_AUTHORIZED');
      if (deps.onOpenSettingsLink) {
        const result = await deps.onOpenSettingsLink(remoteSettings);
        if (result === false) throw new Error('MCP_APP_LINK_FAILED');
        return;
      }
      const mapped = mapRemoteSettingsTabToNaraSection(remoteSettings.tab);
      if (mapped) {
        const search = typeof window !== 'undefined' ? window.location.search : '';
        navigateToInternalHref(formatNaraUrl({ kind: 'settings', section: mapped }, search), deps.navigateInternal);
        return;
      }
      if (deps.navigateDeviceSettings) {
        await deps.navigateDeviceSettings(remoteSettings);
        return;
      }
    }

    throw new Error('MCP_APP_INVALID_LINK');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('MCP_APP_INVALID_LINK');
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
    throw new Error('MCP_APP_INVALID_LINK');
  }
  if (isCurrent && !isCurrent()) {
    throw new Error('MCP_APP_LINK_NOT_AUTHORIZED');
  }
  if (deps.openExternalWindow) {
    const opened = deps.openExternalWindow(parsed.href);
    if (opened === false) {
      deps.onBlockedExternalLink?.(parsed.href);
      throw new Error('MCP_APP_LINK_BLOCKED');
    }
    return;
  }
  if (typeof window !== 'undefined') {
    const opened = window.open('about:blank', '_blank');
    if (!opened) {
      deps.onBlockedExternalLink?.(parsed.href);
      throw new Error('MCP_APP_LINK_BLOCKED');
    }
    try {
      opened.opener = null;
    } catch {
    }
    try {
      const meta = opened.document?.createElement('meta');
      if (meta) {
        meta.name = 'referrer';
        meta.content = 'no-referrer';
        opened.document.head?.appendChild(meta);
      }
    } catch {
    }
    try {
      opened.location?.replace?.(parsed.href);
    } catch {
      try {
        opened.close?.();
      } catch {
      }
      deps.onBlockedExternalLink?.(parsed.href);
      throw new Error('MCP_APP_LINK_BLOCKED');
    }
  }
}
