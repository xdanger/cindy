import { memo, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type ReactNode } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  Ellipsis,
  ListTree,
  Search,
  FolderClosed,
  FolderOpen,
  FileDiff,
  Monitor,
  PanelRight,
  ShieldCheck,
  SquarePen,
  X,
} from 'lucide-react';
import type { AgentNetPromptMode } from '../../agentNetPrompt';
import { formatThreadDisplayTitle, useI18n } from '../../i18n';
import type { ThreadPrEntry } from '../../prStatus';
import type { StatusTab } from '../../router';
import type { RightSidebarAttention } from '../../threadSidebarUsage';
import { THREAD_CHAT_TAB_ID, type ThreadFeatureTab } from '../../threadTabs';
import type {
  RawMessage,
  RunScheduleNowResult,
  RunnerDevice,
  UnifiedSchedule,
  UnifiedThread,
} from '../../types';
import { useBackLayer } from '../../app/useBackLayer';
import { SubagentsIndicator } from '../../subagents/SubagentsIndicator';
import { BackgroundCommandsIndicator } from '../BackgroundCommandsIndicator';
import { DeviceStatusPopover } from '../DeviceStatusPopover';
import { FileGlyph } from '../FileGlyph';
import { requestThreadNav, type ThreadNavTarget } from '../../threadNav/navRequest';
import { PrHeaderChip } from '../PrMarks';
import { Spinner } from '../Spinner';
import { ThreadCrystal } from '../ThreadCrystal';
import { ThreadSchedulePopover } from '../ThreadSchedulePopover';
import type { WorkspaceTools } from '../workspace/WorkspacePanels';
import { HeaderMoreMenu, type HeaderMenuItem } from './HeaderMoreMenu';
import { useCompactHeader } from './useCompactHeader';
import { FeatureTabIcon } from './FeatureTabIcon';
import { featureTabLabel, isDesktopPlatform } from './types';

type TrayLabelKey =
  | 'threadBar.new'
  | 'threadBar.changes'
  | 'threadBar.files'
  | 'threadBar.remote'
  | 'threadBar.team'
  | 'threadBar.schedule'
  | 'threadBar.device'
  | 'threadBar.find'
  | 'threadBar.prompts'
  | 'threadBar.archive'
  | 'threadBar.restore';

export interface ThreadHeaderProps {
  isMobile: boolean;
  activeThread: UnifiedThread;
  featureTabs: readonly ThreadFeatureTab[];
  activeFeatureTab: ThreadFeatureTab | null;
  isChatTabActive: boolean;
  messages: RawMessage[];
  hasTaskMoveFence: boolean;
  chatSurfaceVisible: boolean;
  covered: boolean;
  headerTitle?: string;
  leadingControl?: ReactNode;
  headerExtraAction?: ReactNode;
  rightSidebarButton?: {
    open: boolean;
    controlsId: string;
    attention: RightSidebarAttention | null;
    shortcut?: string;
    buttonRef: MutableRefObject<HTMLButtonElement | null>;
    onToggle: () => void;
  };
  prEntries?: readonly ThreadPrEntry[];
  onOpenPr?: (prKey: string) => void;
  projectBadgeLabel: string | null;
  workspaceTools?: WorkspaceTools;
  executorDevice: RunnerDevice | null;
  executorPresence: string;
  executorHasSyncError: boolean;
  legacyAgentNetPromptMode: AgentNetPromptMode;
  openingAgentNetSettings: boolean;
  hasAgentNetSettingsTarget: boolean;
  onOpenAgentNetSettings: () => Promise<void>;
  onOpenDeviceStatus?: (tab: StatusTab) => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onOpenFeatureTab?: (tab: ThreadFeatureTab) => void;
  onNewThread?: () => void;
  onArchiveToggle: () => Promise<void>;
  archiveDisabled?: boolean;
  shortcuts: {
    newThread?: string;
    closeTab: string;
    find?: string;
  };
  threadSchedules?: readonly UnifiedSchedule[];
  onToggleSchedulePause?: (schedule: UnifiedSchedule) => Promise<void>;
  onRunScheduleNow?: (schedule: UnifiedSchedule) => Promise<RunScheduleNowResult>;
  onDeleteSchedule?: (schedule: UnifiedSchedule) => Promise<void>;
  onOpenAutomation?: (schedule: UnifiedSchedule) => void;
  onScheduleHydrated?: (schedule: UnifiedSchedule) => void;
  tablistRef: MutableRefObject<HTMLDivElement | null>;
  tabButtonRefs: MutableRefObject<Map<string, HTMLButtonElement>>;
  tablistHadFocusRef: MutableRefObject<boolean>;
  tabStripRef: MutableRefObject<HTMLDivElement | null>;
  tabStripEdgeClassName: string;
  onTabStripScroll: () => void;
  onTabKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>, currentId: string) => void;
}

export const ThreadHeader = memo(function ThreadHeader({
  isMobile,
  activeThread,
  featureTabs,
  activeFeatureTab,
  isChatTabActive,
  messages,
  hasTaskMoveFence,
  chatSurfaceVisible,
  covered,
  headerTitle,
  leadingControl,
  headerExtraAction,
  rightSidebarButton,
  prEntries,
  onOpenPr,
  projectBadgeLabel,
  workspaceTools,
  executorDevice,
  executorPresence,
  executorHasSyncError,
  legacyAgentNetPromptMode,
  openingAgentNetSettings,
  hasAgentNetSettingsTarget,
  onOpenAgentNetSettings,
  onOpenDeviceStatus,
  onSelectTab,
  onCloseTab,
  onOpenFeatureTab,
  onNewThread,
  onArchiveToggle,
  archiveDisabled,
  shortcuts,
  threadSchedules,
  onToggleSchedulePause,
  onRunScheduleNow,
  onDeleteSchedule,
  onOpenAutomation,
  onScheduleHydrated,
  tablistRef,
  tabButtonRefs,
  tablistHadFocusRef,
  tabStripRef,
  tabStripEdgeClassName,
  onTabStripScroll,
  onTabKeyDown,
}: ThreadHeaderProps) {
  const { t } = useI18n();
  const displayTitle = headerTitle ?? formatThreadDisplayTitle(activeThread.title, t);
  const archiveLabel =
    activeThread.status === 'archived' ? t('thread.unarchive') : t('thread.archive');

  const headerRef = useRef<HTMLElement | null>(null);
  const compactHeader = useCompactHeader(headerRef, !isMobile);
  const mobileHeaderRef = useRef<HTMLElement | null>(null);
  const trayId = useId();
  const [trayThreadId, setTrayThreadId] = useState<string | null>(null);
  const trayOpen = isMobile && trayThreadId === activeThread.id;
  useBackLayer(trayOpen, () => setTrayThreadId(null));
  useEffect(() => {
    if (!trayOpen) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (mobileHeaderRef.current?.contains(target)) return;
      if (target.closest('[role="dialog"], [role="menu"]')) return;
      setTrayThreadId(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (mobileHeaderRef.current?.querySelector('.nara-mobile-tray [aria-expanded="true"]')) return;
      event.preventDefault();
      setTrayThreadId(null);
      mobileHeaderRef.current?.querySelector<HTMLElement>('.nara-mobile-more-btn')?.focus();
    };
    document.addEventListener('pointerdown', closeOnOutsidePress);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePress);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [trayOpen]);

  const renderRightSidebarToggle = (compact: boolean) => {
    if (!rightSidebarButton) return null;
    const baseLabel = rightSidebarButton.open
      ? t('thread.sidebar.hide')
      : t('thread.sidebar.show');
    const attention = !rightSidebarButton.open ? rightSidebarButton.attention : null;
    const attentionSuffix =
      attention?.kind === 'pr-bad'
        ? ` · ${t('thread.sidebar.attentionBad')}`
        : attention?.kind === 'pr-running'
          ? ` · ${t('thread.sidebar.attentionRunning')}`
          : attention?.kind === 'pr-wait'
            ? ` · ${t('thread.sidebar.attentionWait')}`
            : attention?.kind === 'context-high'
              ? ` · ${t('thread.sidebar.attentionContextHigh', {
                  percent: attention.contextPercent ?? 90,
                })}`
              : '';
    const tooltip = rightSidebarButton.shortcut
      ? `${baseLabel} (${rightSidebarButton.shortcut})${attentionSuffix}`
      : `${baseLabel}${attentionSuffix}`;
    return (
      <button
        ref={rightSidebarButton.buttonRef}
        type="button"
        className={`nara-icon-btn nara-rside-toggle-btn${compact ? ' nara-mobile-icon-btn' : ''}${rightSidebarButton.open && !compact ? ' active' : ''}`}
        onClick={rightSidebarButton.onToggle}
        title={tooltip}
        aria-label={`${baseLabel}${attentionSuffix}`}
        aria-expanded={rightSidebarButton.open}
        aria-controls={rightSidebarButton.controlsId}
      >
        <PanelRight size={compact ? 16 : 14} />
        {attention && (
          <span
            className={`nara-rside-toggle-dot is-${attention.tone}`}
            aria-hidden="true"
          />
        )}
      </button>
    );
  };

  const trayLabel = (key: TrayLabelKey) => (
    <span className="nara-tray-label" aria-hidden="true">
      {t(key)}
    </span>
  );

  const renderRemoteDesktopAction = () =>
    onOpenFeatureTab && isDesktopPlatform(executorDevice?.platform) ? (
      <button
        type="button"
        className="nara-icon-btn nara-mobile-icon-btn"
        disabled={!activeThread.executorOnline}
        onClick={() => onOpenFeatureTab({ id: 'remote-desktop', kind: 'remote-desktop' })}
        title={t('thread.tab.remoteDesktop')}
        aria-label={t('thread.tab.remoteDesktop')}
      >
        <Monitor size={17} />
        {trayLabel('threadBar.remote')}
      </button>
    ) : null;

  const openNav = (target: ThreadNavTarget) => {
    setTrayThreadId(null);
    if (!isChatTabActive) onSelectTab(THREAD_CHAT_TAB_ID);
    requestThreadNav(activeThread.id, target);
  };

  const openWorkspaceTab = (kind: 'changes' | 'files') => onOpenFeatureTab?.({ id: kind, kind });
  const renderWorkspaceAction = (kind: 'changes' | 'files', compact: boolean) => {
    if (!onOpenFeatureTab || !workspaceTools?.[kind]) return null;
    const label = t(kind === 'changes' ? 'workspace.changes.title' : 'thread.tab.files');
    const Icon = kind === 'changes' ? FileDiff : FolderOpen;
    return (
      <button
        type="button"
        className={compact ? 'nara-icon-btn nara-mobile-icon-btn' : 'nara-icon-btn'}
        onClick={() => {
          setTrayThreadId(null);
          openWorkspaceTab(kind);
        }}
        title={label}
        aria-label={label}
      >
        <Icon size={compact ? 17 : 14} />
        {compact && trayLabel(kind === 'changes' ? 'threadBar.changes' : 'threadBar.files')}
      </button>
    );
  };

  const renderSchedulesPopover = (compact: boolean) =>
    threadSchedules &&
    threadSchedules.length > 0 &&
    onToggleSchedulePause &&
    onRunScheduleNow &&
    onDeleteSchedule &&
    onOpenAutomation ? (
      <ThreadSchedulePopover
        schedules={threadSchedules}
        compact={compact || undefined}
        onTogglePause={onToggleSchedulePause}
        onRunNow={onRunScheduleNow}
        onDelete={onDeleteSchedule}
        onOpenAutomation={onOpenAutomation}
        onScheduleHydrated={onScheduleHydrated}
      />
    ) : null;

  const renderTablist = () => (
    <div
      ref={(el) => {
        tablistRef.current = el;
        tabStripRef.current = el;
      }}
      className={`nara-tabs ${featureTabs.length === 0 ? 'is-solo' : ''} ${tabStripEdgeClassName}`.trim()}
      onScroll={onTabStripScroll}
      role="tablist"
      onFocus={() => {
        tablistHadFocusRef.current = true;
      }}
      onBlur={(e) => {
        const nextFocused = e.relatedTarget as Node | null;
        if (nextFocused && !tablistRef.current?.contains(nextFocused)) {
          tablistHadFocusRef.current = false;
        }
      }}
    >
      <div className={`nara-tab pinned ${isChatTabActive ? 'active' : ''}`}>
        <button
          ref={(el) => {
            if (el) tabButtonRefs.current.set(THREAD_CHAT_TAB_ID, el);
            else tabButtonRefs.current.delete(THREAD_CHAT_TAB_ID);
          }}
          type="button"
          role="tab"
          aria-selected={isChatTabActive}
          tabIndex={isChatTabActive ? 0 : -1}
          className="nara-tab-trigger"
          onClick={() => onSelectTab(THREAD_CHAT_TAB_ID)}
          onKeyDown={(e) => onTabKeyDown(e, THREAD_CHAT_TAB_ID)}
          title={displayTitle}
        >
          <span className={`nara-thread-glyph ${activeThread.running ? 'running' : ''}`}>
            <ThreadCrystal key={activeThread.id} running={activeThread.running} size={14} />
          </span>
          <span className="nara-tab-title">{displayTitle}</span>
          {activeThread.needsYou && <span className="nara-needs-dot" />}
        </button>
      </div>
      {featureTabs.map((tab) => {
        const isCurrent = activeFeatureTab?.id === tab.id;
        const label = featureTabLabel(tab, t);
        return (
          <div key={tab.id} className={`nara-tab ${isCurrent ? 'active' : ''}`}>
            <button
              ref={(el) => {
                if (el) tabButtonRefs.current.set(tab.id, el);
                else tabButtonRefs.current.delete(tab.id);
              }}
              type="button"
              role="tab"
              aria-selected={isCurrent}
              tabIndex={isCurrent ? 0 : -1}
              className="nara-tab-trigger"
              onClick={() => onSelectTab(tab.id)}
              onKeyDown={(e) => onTabKeyDown(e, tab.id)}
              title={label}
            >
              {tab.kind === 'file' ? (
                <span className="nara-tab-file-glyph" aria-hidden="true">
                  <FileGlyph fileName={label} size={12} />
                </span>
              ) : (
                <FeatureTabIcon kind={tab.kind} size={12} />
              )}
              <span className="nara-tab-title">{label}</span>
            </button>
            <button
              type="button"
              className="nara-tab-close"
              title={
                isCurrent
                  ? t('thread.closeTabWithShortcut', { title: label, shortcut: shortcuts.closeTab })
                  : t('thread.closeTab', { title: label })
              }
              aria-label={t('thread.closeTab', { title: label })}
              onClick={() => onCloseTab(tab.id)}
            >
              <X size={11} />
            </button>
          </div>
        );
      })}
    </div>
  );

  if (isMobile) {
    const presenceTone = !activeThread.executorOnline
      ? executorPresence === 'checking'
        ? 'checking'
        : 'offline'
      : 'online';
    return (
      <>
        <header ref={mobileHeaderRef} className="nara-mobile-head">
          <div className="nara-mobile-topbar">
            <div className="nara-mobile-topbar-left">
              {leadingControl}
              <div className="nara-mobile-topbar-text">
                <h1 className="nara-mobile-topbar-title" title={displayTitle}>
                  {displayTitle}
                </h1>
                <span className="nara-mobile-topbar-sub">
                  <span
                    className={`nara-mobile-topbar-glyph nara-thread-glyph ${activeThread.running ? 'running' : ''}`}
                  >
                    <ThreadCrystal key={activeThread.id} running={activeThread.running} size={12} />
                  </span>
                  <span className={`nara-mobile-topbar-device ${presenceTone}`}>
                    {activeThread.executorName}
                  </span>
                  {projectBadgeLabel && (
                    <span className="nara-mobile-topbar-project">{projectBadgeLabel}</span>
                  )}
                  {prEntries && (
                    <PrHeaderChip
                      entries={prEntries}
                      compact
                      onOpen={rightSidebarButton ? onOpenPr : undefined}
                    />
                  )}
                </span>
              </div>
            </div>

            <div className="nara-mobile-topbar-right">
              <SubagentsIndicator
                threadId={activeThread.id}
                online={activeThread.executorOnline}
                visible={chatSurfaceVisible}
                compact={true}
                onOpenTab={onOpenFeatureTab}
              />
              <BackgroundCommandsIndicator
                threadId={activeThread.id}
                executorOnline={activeThread.executorOnline}
                messages={messages}
                canStop={!hasTaskMoveFence}
                visible={chatSurfaceVisible}
                agentKind={activeThread.agentKind}
                remoteExecution={Boolean(activeThread.remoteHostId || activeThread.agentDeviceId)}
                outputReadable={!activeThread.remoteHostId}
                compact={true}
              />
              <button
                type="button"
                className={`nara-icon-btn nara-mobile-icon-btn nara-mobile-more-btn ${trayOpen ? 'open' : ''}`}
                aria-expanded={trayOpen}
                aria-controls={trayId}
                aria-label={t('nav.moreActions')}
                title={t('nav.moreActions')}
                onClick={() => setTrayThreadId(trayOpen ? null : activeThread.id)}
              >
                <Ellipsis size={18} />
              </button>
              {renderRightSidebarToggle(true)}
            </div>
          </div>
          <div
            id={trayId}
            className={`nara-mobile-tray ${trayOpen ? 'is-open' : ''}`}
            role="toolbar"
            aria-label={t('nav.moreActions')}
            inert={!trayOpen}
          >
            {onNewThread && (
              <button
                type="button"
                className="nara-icon-btn nara-mobile-icon-btn"
                onClick={onNewThread}
                title={
                  shortcuts.newThread
                    ? t('threads.newThread', { shortcut: shortcuts.newThread })
                    : t('newThread.title')
                }
                aria-label={t('newThread.title')}
              >
                <SquarePen size={17} />
                {trayLabel('threadBar.new')}
              </button>
            )}
            {renderWorkspaceAction('changes', true)}
            {renderWorkspaceAction('files', true)}
            {renderRemoteDesktopAction()}
            {headerExtraAction && (
              <span className="nara-tray-cell">
                {headerExtraAction}
                {trayLabel('threadBar.team')}
              </span>
            )}
            {threadSchedules && threadSchedules.length > 0 && (
              <span className="nara-tray-cell">
                {renderSchedulesPopover(true)}
                {trayLabel('threadBar.schedule')}
              </span>
            )}
            <button
              type="button"
              className="nara-icon-btn nara-mobile-icon-btn"
              onClick={() => openNav('find')}
              title={t('threadFind.open')}
              aria-label={t('threadFind.open')}
            >
              <Search size={17} />
              {trayLabel('threadBar.find')}
            </button>
            <button
              type="button"
              className="nara-icon-btn nara-mobile-icon-btn"
              onClick={() => openNav('prompts')}
              title={t('promptNav.title')}
              aria-label={t('promptNav.title')}
            >
              <ListTree size={17} />
              {trayLabel('threadBar.prompts')}
            </button>
            <span className="nara-tray-cell">
              <DeviceStatusPopover
                compact={true}
                name={activeThread.executorName}
                online={activeThread.executorOnline}
                checking={executorPresence === 'checking'}
                device={executorDevice ?? null}
                hasSyncError={executorHasSyncError}
                covered={covered}
                agentNetPromptMode={legacyAgentNetPromptMode}
                openingAgentNetSettings={openingAgentNetSettings}
                onOpenAgentNetSettings={
                  hasAgentNetSettingsTarget ? onOpenAgentNetSettings : undefined
                }
                onOpenStatus={onOpenDeviceStatus}
              />
              {trayLabel('threadBar.device')}
            </span>
            <button
              type="button"
              className="nara-icon-btn nara-mobile-icon-btn"
              disabled={archiveDisabled}
              onClick={() => void onArchiveToggle()}
              title={archiveLabel}
              aria-label={archiveLabel}
            >
              {activeThread.status === 'archived' ? (
                <ArchiveRestore size={17} />
              ) : (
                <Archive size={17} />
              )}
              {trayLabel(
                activeThread.status === 'archived' ? 'threadBar.restore' : 'threadBar.archive',
              )}
            </button>
          </div>
        </header>
        {featureTabs.length > 0 && <div className="nara-mobile-subtabbar">{renderTablist()}</div>}
      </>
    );
  }

  const openTab = (kind: 'changes' | 'files' | 'remote-desktop') =>
    onOpenFeatureTab?.({ id: kind, kind } as ThreadFeatureTab);
  const hasRemoteDesktop = onOpenFeatureTab && isDesktopPlatform(executorDevice?.platform);
  const menuItems: HeaderMenuItem[] = [
    {
      id: 'find',
      icon: <Search size={14} />,
      label: t('threadFind.open'),
      shortcut: shortcuts.find,
      onSelect: () => openNav('find'),
    },
  ];
  if (compactHeader) {
    menuItems.push({
      id: 'prompts',
      icon: <ListTree size={14} />,
      label: t('promptNav.title'),
      onSelect: () => openNav('prompts'),
    });
  }
  if (compactHeader && onOpenFeatureTab && workspaceTools?.changes) {
    menuItems.push({
      id: 'changes',
      icon: <FileDiff size={14} />,
      label: t('workspace.changes.title'),
      onSelect: () => openTab('changes'),
    });
  }
  if (compactHeader && onOpenFeatureTab && workspaceTools?.files) {
    menuItems.push({
      id: 'files',
      icon: <FolderOpen size={14} />,
      label: t('thread.tab.files'),
      onSelect: () => openTab('files'),
    });
  }
  if (hasRemoteDesktop) {
    menuItems.push({
      id: 'remote-desktop',
      icon: <Monitor size={14} />,
      label: t('thread.tab.remoteDesktop'),
      disabled: !activeThread.executorOnline,
      onSelect: () => openTab('remote-desktop'),
    });
  }
  menuItems.push({
    id: 'archive',
    icon:
      activeThread.status === 'archived' ? <ArchiveRestore size={14} /> : <Archive size={14} />,
    label: archiveLabel,
    disabled: archiveDisabled,
    separated: true,
    onSelect: () => void onArchiveToggle(),
  });

  return (
    <header ref={headerRef} className={`nara-tabbar${compactHeader ? ' is-compact' : ''}`}>
      <div className="nara-tabbar-left">
        {leadingControl && (
          <div className="nara-tabbar-leading">
            {leadingControl}
            <span className="nara-tabbar-sep" aria-hidden="true" />
          </div>
        )}
        {renderTablist()}
      </div>

      <div className="nara-tabbar-meta">
        {prEntries && rightSidebarButton && (
          <PrHeaderChip entries={prEntries} onOpen={onOpenPr} />
        )}
        <SubagentsIndicator
          threadId={activeThread.id}
          online={activeThread.executorOnline}
          visible={chatSurfaceVisible}
          onOpenTab={onOpenFeatureTab}
        />
        <BackgroundCommandsIndicator
          threadId={activeThread.id}
          executorOnline={activeThread.executorOnline}
          messages={messages}
          canStop={!hasTaskMoveFence}
          visible={chatSurfaceVisible}
          agentKind={activeThread.agentKind}
          remoteExecution={Boolean(activeThread.remoteHostId || activeThread.agentDeviceId)}
          outputReadable={!activeThread.remoteHostId}
        />
        {renderSchedulesPopover(false)}
        {projectBadgeLabel &&
          (onOpenFeatureTab && workspaceTools?.files ? (
            <button
              type="button"
              className="nara-meta-chip nara-meta-project is-link"
              title={`${t('thread.tab.files')} · ${activeThread.workingDir ?? projectBadgeLabel}`}
              aria-label={`${t('thread.tab.files')} · ${projectBadgeLabel}`}
              onClick={() => openWorkspaceTab('files')}
            >
              <FolderClosed size={12} style={{ flexShrink: 0 }} />
              <span className="nara-meta-project-name">{projectBadgeLabel}</span>
            </button>
          ) : (
            <span
              className="nara-meta-chip nara-meta-project"
              title={activeThread.workingDir ?? activeThread.projectDir ?? undefined}
            >
              <FolderClosed size={12} style={{ flexShrink: 0 }} />
              <span className="nara-meta-project-name">{projectBadgeLabel}</span>
            </span>
          ))}
        <DeviceStatusPopover
          name={activeThread.executorName}
          online={activeThread.executorOnline}
          checking={executorPresence === 'checking'}
          device={executorDevice ?? null}
          hasSyncError={executorHasSyncError}
          covered={covered}
          agentNetPromptMode={legacyAgentNetPromptMode}
          openingAgentNetSettings={openingAgentNetSettings}
          onOpenAgentNetSettings={hasAgentNetSettingsTarget ? onOpenAgentNetSettings : undefined}
          onOpenStatus={onOpenDeviceStatus}
        />
        {!compactHeader && renderWorkspaceAction('changes', false)}
        {!compactHeader && !projectBadgeLabel && renderWorkspaceAction('files', false)}
        {headerExtraAction}
        <HeaderMoreMenu items={menuItems} />
        {renderRightSidebarToggle(false)}
      </div>
    </header>
  );
});

export function AgentNetUpgradeBanner({
  mode,
  deviceId,
  hasSettingsTarget,
  openingSettings,
  onOpenSettings,
  onDismiss,
}: {
  mode: AgentNetPromptMode;
  deviceId: string;
  hasSettingsTarget: boolean;
  openingSettings: boolean;
  onOpenSettings: () => Promise<void>;
  onDismiss?: (deviceId: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="nara-agent-net-banner" role="status">
      <div className="nara-agent-net-banner-body">
        <ShieldCheck size={14} className="nara-agent-net-shield" aria-hidden="true" />
        <span>
          {t(mode === 'update' ? 'agentNetPrompt.updateBanner' : 'agentNetPrompt.banner')}
        </span>
      </div>
      {hasSettingsTarget && (
        <button
          type="button"
          className="nara-agent-net-banner-btn"
          disabled={openingSettings}
          aria-busy={openingSettings}
          onClick={onOpenSettings}
        >
          <span>
            {openingSettings
              ? t('agentNetPrompt.openingSettings')
              : t('agentNetPrompt.openSettings')}
          </span>
          {openingSettings ? (
            <Spinner size={12} />
          ) : (
            <ArrowUpRight size={12} aria-hidden="true" />
          )}
        </button>
      )}
      {onDismiss && (
        <button
          type="button"
          className="nara-icon-btn nara-agent-net-banner-dismiss"
          onClick={() => onDismiss(deviceId)}
          title={t('thread.inputDismiss')}
          aria-label={t('thread.inputDismiss')}
        >
          <X size={13} />
        </button>
      )}
    </div>
  );
}
