import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RemoteResourceBlock } from '@cindy/device-link';
import { parseGhostCardPendingView } from '@cindy/maker-shared/ghost-card-action';
import { managedToolMediaKind } from '@cindy/maker-shared/payload-summary';
import { useGhostCardRegistry } from '../../ghostCards/ghostCardRegistry';
import {
  useDocumentVisible,
  usePluginIdentity,
  usePluginResultCard,
} from '../../ghostCards/useGhostCard';
import { useI18n } from '../../i18n';
import { prettifyPluginId } from '../../pluginCalls';
import { extractRenderedMarkdownMediaUrls } from '../../transcript/media';
import type { TranscriptItem, TranscriptToolMedia } from '../../transcriptModel';
import type { LightboxImageTarget } from '../ComposerAttachments';
import { ToolMediaStrip } from '../DesktopMediaViews';
import { MarkdownProse, MarkdownResizedContext, type MarkdownMediaContext } from '../MarkdownProse';
import { GhostCardHeaderPill } from './GhostCardHeaderPill';
import { PluginCardActions } from './PluginCardActions';
import {
  ghostCardPlainText,
  parseGhostCardActionsData,
  type ParsedGhostCardActions,
} from './ghostCardParser';

export interface GhostToolCardProps {
  item: Extract<TranscriptItem, { kind: 'ghost_card' }>;
  executorId: string;
  executorOnline: boolean;
  sessionId?: string | null;
  accountScope?: string;
  visible: boolean;
  interactiveVisible?: boolean;
  mediaContext: MarkdownMediaContext;
  onPreviewImage: (target: LightboxImageTarget) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}

function extractBlockPluginId(blocks: readonly RemoteResourceBlock[] | undefined): string | undefined {
  if (!blocks) return undefined;
  for (const block of blocks) {
    if (block.primitive !== 'plugin-card-actions') continue;
    const id = (block.data as { pluginId?: unknown } | undefined)?.pluginId;
    if (typeof id === 'string' && id.trim()) return id.trim();
  }
  return undefined;
}

function extractCardAssetMedia(blocks: readonly RemoteResourceBlock[]): {
  media: TranscriptToolMedia[];
  consumedBlockIds: Set<string>;
} {
  const media: TranscriptToolMedia[] = [];
  const consumedBlockIds = new Set<string>();
  const seen = new Set<string>();
  for (const block of blocks) {
    if (block.primitive === 'plugin-card-actions') continue;
    const url = (block.data as { url?: unknown } | undefined)?.url;
    if (typeof url !== 'string' || !url) continue;
    const kind = managedToolMediaKind(url);
    if (kind) {
      consumedBlockIds.add(block.id);
      const dedupeKey = `${kind}:${url}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        media.push({ kind, url });
      }
      continue;
    }
    if (block.primitive === 'file' && (url.startsWith('cindy-media://') || url.startsWith('xdt-file://'))) {
      consumedBlockIds.add(block.id);
      const dedupeKey = `file:${url}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        const name = url.split('/').pop()?.split('?')[0];
        media.push({ kind: 'file', url, ...(name ? { name } : {}) });
      }
    }
  }
  return { media, consumedBlockIds };
}

function isManagedCardMediaUrl(url: string): boolean {
  return (
    Boolean(managedToolMediaKind(url)) ||
    url.startsWith('cindy-media://') ||
    url.startsWith('xdt-file://')
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripFrozenMailCountdown(
  markdown: string,
  mail: ParsedGhostCardActions['mail'] | undefined,
): string {
  const pendingSend = mail?.pendingSend;
  if (!mail || !pendingSend?.label || !pendingSend.label.includes('{seconds}')) return markdown;
  const countdownPattern = escapeRegExp(pendingSend.label).replace('\\{seconds\\}', '\\d+');
  const suffixLabels = [
    pendingSend.cancelLabel,
    pendingSend.sendNowLabel,
    mail.cancelLabel,
    mail.deleteLabel,
    mail.sendLabel,
    mail.continueLabel,
  ]
    .filter((label): label is string => typeof label === 'string' && label.trim().length > 0)
    .map((label) => escapeRegExp(label.trim()));
  const suffixPattern =
    suffixLabels.length > 0 ? `(?:[ \\t]*(?:${suffixLabels.join('|')}))*` : '';
  const lineRe = new RegExp(`^${countdownPattern}${suffixPattern}$`);
  return markdown
    .split('\n')
    .filter((line) => !lineRe.test(ghostCardPlainText(line).trim()))
    .join('\n')
    .trim();
}

function resolveRenderableCardLayout(
  blocks: readonly RemoteResourceBlock[] | undefined,
  excludedMediaUrls?: ReadonlySet<string>,
) {
  if (!blocks || blocks.length === 0) {
    return {
      actionsBlock: undefined,
      hasValidActions: false,
      controlsTextBlock: undefined,
      media: [] as TranscriptToolMedia[],
      visibleMedia: [] as TranscriptToolMedia[],
      consumedBlockIds: new Set<string>(),
      hasExternalBody: false,
      hasRenderableContent: false,
    };
  }
  const actionsBlock = blocks.find((block) => block.primitive === 'plugin-card-actions');
  const parsedActions = actionsBlock ? parseGhostCardActionsData(actionsBlock.data) : null;
  const hasValidActions = parsedActions !== null;
  const mailCard = Boolean(
    hasValidActions &&
      actionsBlock &&
      ((actionsBlock.data as { mail?: unknown; legacyMail?: unknown } | undefined)?.mail ||
        (actionsBlock.data as { legacyMail?: unknown } | undefined)?.legacyMail),
  );
  const controlsTextBlock =
    hasValidActions && !mailCard
      ? blocks.find((block) => block.id === 'text' && block.primitive === 'markdown')
      : undefined;
  const { media, consumedBlockIds } = extractCardAssetMedia(blocks);
  const hasExternalBody = blocks.some(
    (block) =>
      block !== controlsTextBlock &&
      !consumedBlockIds.has(block.id) &&
      block.primitive !== 'plugin-card-actions' &&
      Boolean(block.fallbackMarkdown.trim()),
  );
  const hasVisibleActions = Boolean(
    parsedActions &&
      (parsedActions.structured ||
        parsedActions.items.length > 0 ||
        parsedActions.prStatus.length > 0 ||
        parsedActions.prSettings ||
        parsedActions.mail ||
        parsedActions.legacyMail ||
        (parsedActions.form && parsedActions.form.length > 0) ||
        parsedActions.taskArchive ||
        parsedActions.live ||
        Boolean(actionsBlock && parseGhostCardPendingView(actionsBlock.data)) ||
        Boolean(controlsTextBlock?.fallbackMarkdown && ghostCardPlainText(controlsTextBlock.fallbackMarkdown))),
  );
  const visibleMedia = excludedMediaUrls?.size
    ? media.filter((entry) => !excludedMediaUrls.has(entry.url))
    : media;
  const hasRenderableContent = hasVisibleActions || hasExternalBody || visibleMedia.length > 0;
  return {
    actionsBlock,
    parsedActions,
    hasValidActions,
    controlsTextBlock,
    media,
    visibleMedia,
    consumedBlockIds,
    hasExternalBody,
    hasRenderableContent,
  };
}

export function hasRenderableGhostCardBlocks(
  blocks: readonly RemoteResourceBlock[] | undefined,
  excludedMediaUrls?: ReadonlySet<string>,
): boolean {
  return resolveRenderableCardLayout(blocks, excludedMediaUrls).hasRenderableContent;
}

function hasValidGhostCardActionsBlock(
  blocks: readonly RemoteResourceBlock[] | undefined,
): boolean {
  return resolveRenderableCardLayout(blocks).hasValidActions;
}

export function collectRenderedCardMediaUrls(
  blocks: readonly RemoteResourceBlock[] | undefined,
): string[] {
  if (!blocks || blocks.length === 0) return [];
  const { controlsTextBlock, media, consumedBlockIds } = resolveRenderableCardLayout(blocks);
  const urls = new Set<string>();
  for (const item of media) urls.add(item.url);
  for (const block of blocks) {
    if (consumedBlockIds.has(block.id)) continue;
    if (block.primitive === 'plugin-card-actions') continue;
    if (block === controlsTextBlock && ghostCardPlainText(block.fallbackMarkdown).length > 0) {
      continue;
    }
    if (!block.fallbackMarkdown.trim()) continue;
    for (const url of extractRenderedMarkdownMediaUrls(block.fallbackMarkdown)) {
      if (isManagedCardMediaUrl(url)) {
        urls.add(url);
      }
    }
  }
  return [...urls];
}

function GhostCardBody({
  blocks,
  deviceId,
  sessionId,
  callId,
  accountScope,
  online,
  visible,
  interactiveVisible,
  excludedMediaUrls,
  mediaContext,
  onPreviewImage,
  onToast,
  onRevalidate,
  onInteractionStateChange,
}: {
  blocks: readonly RemoteResourceBlock[];
  deviceId: string;
  sessionId: string;
  callId: string;
  accountScope?: string;
  online: boolean;
  visible: boolean;
  interactiveVisible: boolean;
  excludedMediaUrls?: ReadonlySet<string>;
  mediaContext: MarkdownMediaContext;
  onPreviewImage: (target: LightboxImageTarget) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
  onRevalidate: () => void;
  onInteractionStateChange?: (state: { keepMounted: boolean; visible: boolean }) => void;
}) {
  const {
    parsedActions,
    hasValidActions,
    controlsTextBlock,
    media,
    consumedBlockIds,
    hasExternalBody,
  } = useMemo(() => resolveRenderableCardLayout(blocks), [blocks]);
  const visibleMedia = useMemo(
    () =>
      excludedMediaUrls && excludedMediaUrls.size > 0
        ? media.filter((entry) => !excludedMediaUrls.has(entry.url))
        : media,
    [excludedMediaUrls, media],
  );

  return (
    <div className="nara-gcard-surface" data-ghost-call-id={callId}>
      {blocks.map((block) => {
        if (block === controlsTextBlock) return null;
        if (consumedBlockIds.has(block.id)) return null;
        if (block.primitive === 'plugin-card-actions') {
          if (!hasValidActions) return null;
          return (
            <PluginCardActions
              key={block.id}
              data={block.data}
              deviceId={deviceId}
              sessionId={sessionId}
              callId={callId}
              accountScope={accountScope}
              online={online}
              visible={interactiveVisible}
              fallbackText={controlsTextBlock?.fallbackMarkdown}
              hasExternalBody={hasExternalBody}
              mediaContext={mediaContext}
              onPreviewImage={onPreviewImage}
              onToast={onToast}
              onRevalidate={onRevalidate}
              onInteractionStateChange={onInteractionStateChange}
            />
          );
        }
        const rawMarkdown = stripFrozenMailCountdown(
          block.fallbackMarkdown.trim(),
          parsedActions?.mail,
        );
        if (!rawMarkdown) return null;
        return (
          <div key={block.id} className="nara-gcard-body">
            <MarkdownProse text={rawMarkdown} mediaContext={mediaContext} />
          </div>
        );
      })}
      {visibleMedia.length > 0 && (
        <div className="nara-gcard-media">
          <ToolMediaStrip
            media={visibleMedia}
            mediaContext={{
              executorId: mediaContext.executorId,
              executorOnline: mediaContext.executorOnline,
              workingDir: mediaContext.workingDir,
              projectDir: mediaContext.projectDir,
              sessionId: mediaContext.sessionId,
              remoteHostId: mediaContext.remoteHostId,
            }}
            visible={visible}
            cacheScope={`ghost-card:${callId}`}
            onPreviewImage={onPreviewImage}
            onPreviewFile={mediaContext.onPreviewFile}
          />
        </div>
      )}
    </div>
  );
}

function SpawnedGhostCard({
  callId,
  executorId,
  executorOnline,
  sessionId,
  accountScope,
  visible,
  interactiveVisible,
  excludedMediaUrls,
  mediaContext,
  onRenderableChange,
  onPreviewImage,
  onToast,
}: {
  callId: string;
  executorId: string;
  executorOnline: boolean;
  sessionId: string;
  accountScope?: string;
  visible: boolean;
  interactiveVisible: boolean;
  excludedMediaUrls?: ReadonlySet<string>;
  mediaContext: MarkdownMediaContext;
  onRenderableChange: (callId: string, renderable: boolean) => void;
  onPreviewImage: (target: LightboxImageTarget) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}) {
  const { locale } = useI18n();
  const card = usePluginResultCard({
    deviceId: executorId,
    sessionId,
    callId,
    accountScope,
    online: executorOnline,
    visible: interactiveVisible,
    locale,
    includeSpawnCards: false,
  });

  const [interactionState, setInteractionState] = useState({ keepMounted: false, visible: false });
  const handleInteractionStateChange = useCallback(
    (next: { keepMounted: boolean; visible: boolean }) => {
      setInteractionState((prev) =>
        prev.keepMounted === next.keepMounted && prev.visible === next.visible ? prev : next,
      );
    },
    [],
  );
  const hasValidActions = useMemo(
    () => Boolean(!card.hidden && hasValidGhostCardActionsBlock(card.blocks)),
    [card.blocks, card.hidden],
  );
  const renderable = Boolean(
    !card.hidden &&
      (hasRenderableGhostCardBlocks(card.blocks, excludedMediaUrls) ||
        (interactionState.visible && hasValidActions)),
  );
  const mountBody = Boolean(
    !card.hidden && (renderable || (interactionState.keepMounted && hasValidActions)),
  );

  useLayoutEffect(() => {
    onRenderableChange(callId, renderable);
  }, [callId, onRenderableChange, renderable]);

  useEffect(() => {
    return () => {
      onRenderableChange(callId, false);
    };
  }, [callId, onRenderableChange]);

  if (!mountBody) return null;

  return (
    <div className={`nara-gcard-spawn-child${renderable ? '' : ' is-lease-only'}`}>
      <GhostCardBody
        blocks={card.blocks!}
        deviceId={executorId}
        sessionId={sessionId}
        callId={callId}
        accountScope={accountScope}
        online={executorOnline}
        visible={visible}
        interactiveVisible={interactiveVisible}
        excludedMediaUrls={excludedMediaUrls}
        mediaContext={mediaContext}
        onPreviewImage={onPreviewImage}
        onToast={onToast}
        onRevalidate={card.revalidate}
        onInteractionStateChange={handleInteractionStateChange}
      />
    </div>
  );
}

export function GhostToolCard({
  item,
  executorId,
  executorOnline,
  sessionId,
  accountScope,
  visible,
  interactiveVisible,
  mediaContext,
  onPreviewImage,
  onToast,
}: GhostToolCardProps) {
  const docVisible = useDocumentVisible();
  const effectiveInteractiveVisible = (interactiveVisible ?? visible) && docVisible;
  const { locale, t } = useI18n();
  const registry = useGhostCardRegistry();
  const onResized = useContext(MarkdownResizedContext);
  const onResizedRef = useRef(onResized);
  onResizedRef.current = onResized;
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const lastHeightRef = useRef(0);
  const resolvedSessionId = sessionId ?? '';
  const visibleSpawnIdsRef = useRef<Set<string>>(new Set());
  const [hasVisibleSpawns, setHasVisibleSpawns] = useState(false);
  const [interactionState, setInteractionState] = useState({ keepMounted: false, visible: false });
  const handleInteractionStateChange = useCallback(
    (next: { keepMounted: boolean; visible: boolean }) => {
      setInteractionState((prev) =>
        prev.keepMounted === next.keepMounted && prev.visible === next.visible ? prev : next,
      );
    },
    [],
  );
  const handleSpawnRenderableChange = useCallback((childId: string, renderable: boolean) => {
    const visibleIds = visibleSpawnIdsRef.current;
    const had = visibleIds.has(childId);
    if (had === renderable) return;
    if (renderable) visibleIds.add(childId);
    else visibleIds.delete(childId);
    const next = visibleIds.size > 0;
    setHasVisibleSpawns((prev) => (prev === next ? prev : next));
  }, []);

  const card = usePluginResultCard({
    deviceId: executorId,
    sessionId: resolvedSessionId,
    callId: item.callId,
    accountScope,
    online: executorOnline,
    visible: effectiveInteractiveVisible,
    locale,
    includeSpawnCards: true,
  });

  const blockPluginId = useMemo(() => extractBlockPluginId(card.blocks), [card.blocks]);
  const effectivePluginId = item.pluginId ?? blockPluginId;

  const assistantExcludedMedia = useMemo(
    () => new Set(item.assistantRenderedMediaUrls ?? []),
    [item.assistantRenderedMediaUrls],
  );
  const cardLoaded = useMemo(
    () => Boolean(!card.hidden && hasRenderableGhostCardBlocks(card.blocks)),
    [card.blocks, card.hidden],
  );
  const cardHasValidActions = useMemo(
    () => Boolean(hasValidGhostCardActionsBlock(card.blocks)),
    [card.blocks],
  );
  const cardBlocksRenderable = useMemo(
    () =>
      Boolean(
        !card.hidden &&
          (hasRenderableGhostCardBlocks(card.blocks, assistantExcludedMedia) ||
            (interactionState.visible && cardHasValidActions)),
      ),
    [assistantExcludedMedia, card.blocks, card.hidden, cardHasValidActions, interactionState.visible],
  );
  const mountCardBody = Boolean(
    cardBlocksRenderable || (interactionState.keepMounted && cardHasValidActions),
  );
  const cardMediaUrls = useMemo(
    () => (cardLoaded ? collectRenderedCardMediaUrls(card.blocks) : []),
    [card.blocks, cardLoaded],
  );
  const extraAnchoredMedia = useMemo(() => {
    if (!cardLoaded || !item.anchoredMedia?.length) return [] as TranscriptToolMedia[];
    const alreadyDisplayed = new Set(cardMediaUrls);
    return item.anchoredMedia.filter(
      (entry) => !alreadyDisplayed.has(entry.url) && !assistantExcludedMedia.has(entry.url),
    );
  }, [assistantExcludedMedia, cardLoaded, cardMediaUrls, item.anchoredMedia]);
  const hasRenderableCard = cardBlocksRenderable || extraAnchoredMedia.length > 0;

  const identity = usePluginIdentity({
    deviceId: executorId,
    sessionId: resolvedSessionId,
    pluginId: effectivePluginId,
    pluginNamespace: item.pluginId ? item.pluginNamespace : undefined,
    accountScope,
    online: executorOnline,
    visible: effectiveInteractiveVisible && hasRenderableCard,
    locale,
  });

  const suppressedMediaUrls = useMemo(() => {
    if (!cardLoaded) return [] as string[];
    if (extraAnchoredMedia.length === 0) return cardMediaUrls;
    return [...new Set([...cardMediaUrls, ...extraAnchoredMedia.map((entry) => entry.url)])];
  }, [cardLoaded, cardMediaUrls, extraAnchoredMedia]);

  useEffect(() => {
    if (!registry) return;
    if (card.superseded) {
      registry.report(item.callId, 'superseded', []);
    } else if (hasRenderableCard) {
      registry.report(item.callId, 'rendered', suppressedMediaUrls);
    } else if (cardLoaded && suppressedMediaUrls.length > 0) {
      registry.report(item.callId, null, suppressedMediaUrls);
    } else {
      registry.report(item.callId, null);
    }
    return () => {
      registry.report(item.callId, null);
    };
  }, [card.superseded, cardLoaded, hasRenderableCard, item.callId, registry, suppressedMediaUrls]);

  useLayoutEffect(() => {
    const node = anchorRef.current;
    if (!node) return;
    const height = node.offsetHeight;
    const delta = height - lastHeightRef.current;
    lastHeightRef.current = height;
    if (delta !== 0) {
      const anchor =
        height > 0
          ? node
          : ((node.nextElementSibling ?? node.previousElementSibling) as HTMLElement | null);
      if (anchor) onResizedRef.current?.(anchor, delta);
    }
  });

  useEffect(() => {
    const node = anchorRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const height = node.offsetHeight;
      const delta = height - lastHeightRef.current;
      lastHeightRef.current = height;
      if (delta !== 0) {
        onResizedRef.current?.(node, delta);
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const displayName =
    identity.name ||
    item.pluginName ||
    (effectivePluginId ? prettifyPluginId(effectivePluginId) : t('ghostCard.pluginFallback'));

  let content = null;
  if (resolvedSessionId && (!card.hidden || mountCardBody)) {
    const anchoredSet = new Set(item.anchoredCallIds ?? []);
    const childSpawns = card.spawnCallIds.filter((child) => !anchoredSet.has(child));
    const spawnsSection =
      childSpawns.length > 0 ? (
        <div key="spawns" className="nara-gcard-spawns">
          {childSpawns.map((childId) => (
            <SpawnedGhostCard
              key={childId}
              callId={childId}
              executorId={executorId}
              executorOnline={executorOnline}
              sessionId={resolvedSessionId}
              accountScope={accountScope}
              visible={visible}
              interactiveVisible={effectiveInteractiveVisible}
              excludedMediaUrls={assistantExcludedMedia}
              mediaContext={mediaContext}
              onRenderableChange={handleSpawnRenderableChange}
              onPreviewImage={onPreviewImage}
              onToast={onToast}
            />
          ))}
        </div>
      ) : null;

    if (hasRenderableCard || mountCardBody || spawnsSection) {
      const structuredStatus = hasRenderableCard
        ? card.blocks
            ?.map((block) =>
              block.primitive === 'plugin-card-actions'
                ? (block.data as { structured?: { status?: unknown } } | undefined)?.structured
                    ?.status
                : undefined,
            )
            .find((status): status is string => typeof status === 'string')
        : undefined;
      const pillBusy = structuredStatus === 'running' || structuredStatus === 'queued';
      const pillError = structuredStatus === 'failure';

      content = (
        <div className="nara-gcard-wrap">
          {hasRenderableCard || mountCardBody ? (
            <div
              key="root"
              className={`nara-gcard-root${hasRenderableCard ? '' : ' is-lease-only'}`}
            >
              {hasRenderableCard && (
                <GhostCardHeaderPill
                  pluginName={displayName}
                  iconUrl={identity.iconUrl}
                  busy={pillBusy}
                  error={pillError}
                  toolName={item.toolName}
                  rawInput={item.rawInput}
                />
              )}
              {mountCardBody && (
                <GhostCardBody
                  blocks={card.blocks!}
                  deviceId={executorId}
                  sessionId={resolvedSessionId}
                  callId={item.callId}
                  accountScope={accountScope}
                  online={executorOnline}
                  visible={visible}
                  interactiveVisible={effectiveInteractiveVisible}
                  excludedMediaUrls={assistantExcludedMedia}
                  mediaContext={mediaContext}
                  onPreviewImage={onPreviewImage}
                  onToast={onToast}
                  onRevalidate={card.revalidate}
                  onInteractionStateChange={handleInteractionStateChange}
                />
              )}
              {hasRenderableCard && extraAnchoredMedia.length > 0 && (
                <div className="nara-gcard-anchored-media">
                  <ToolMediaStrip
                    media={extraAnchoredMedia}
                    mediaContext={{
                      executorId: mediaContext.executorId,
                      executorOnline: mediaContext.executorOnline,
                      workingDir: mediaContext.workingDir,
                      projectDir: mediaContext.projectDir,
                      sessionId: mediaContext.sessionId,
                      remoteHostId: mediaContext.remoteHostId,
                    }}
                    visible={visible}
                    cacheScope={`ghost-card-anchored:${item.callId}`}
                    onPreviewImage={onPreviewImage}
                    onPreviewFile={mediaContext.onPreviewFile}
                  />
                </div>
              )}
            </div>
          ) : null}
          {spawnsSection}
        </div>
      );
    }
  }

  const anchorEmpty = !content || (!hasRenderableCard && !hasVisibleSpawns);

  return (
    <div
      ref={anchorRef}
      className={`nara-gcard-anchor${anchorEmpty ? ' is-empty' : ''}`}
      data-transcript-key={item.key}
      data-ghost-card-placement={item.placement}
    >
      {content}
    </div>
  );
}
