import {
  Fragment,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import { getSchema } from '@tiptap/core';
import type { Node as PMNode, Schema } from '@tiptap/pm/model';
import { Check, Copy, Image as ImageIcon, Maximize2, Settings } from 'lucide-react';
import { Spinner } from './Spinner';
import { splitQuestionReferences } from '@cindy/maker-shared/interaction';
import { isCarouselFenceLanguage } from '@cindy/maker-shared/markdown-carousel';
import {
  parseSettingsNavigationUrl,
  type SettingsNavigationTarget,
} from '@cindy/maker-shared/settings-navigation';
import { BARE_HTTP_URL_RE_SOURCE, clipBareHttpAutolinkText } from '@cindy/maker-shared/url-text-boundary';
import {
  RAW_NARA_IMAGE_SRC_PROP,
  RAW_NARA_LINK_HREF_PROP,
  desktopMediaUrlTransform,
  remarkPreserveDesktopDestinations,
  resolveDesktopMediaTarget,
  splitLocalLineSuffix,
  type DesktopMediaContext,
} from '../desktopMedia';
import {
  ArchivedThreadLookupContext,
  BuddyLookupContext,
  parseSessionCardDeepLink,
  parseSessionDeepLink,
  remarkSessionLinks,
  sessionDeepLinkHref,
  type SessionCardDeepLink,
  type SessionDeepLink,
} from '../messageLinks';
import { categorizeAttachment } from '../attachments';
import { languageForFence } from '../fileHighlight';
import { resolveLinkedFilePreviewTarget, toDevicePath, type FilePreviewTarget } from '../filePreview';
import { useI18n } from '../i18n';
import { mermaidNaturalWidth, useMermaidSvg } from '../mermaidDiagram';
import { resolveInternalNaraLink } from '../router';
import {
  createMarkdownComposerExtensions,
  parseMarkdownToDoc,
  trimBareUrl,
} from '../markdownComposerSchema';
import {
  MARKDOWN_SYNTAX_PLUGINS,
  advanceMarkdownStreamSplit,
  markdownStreamBlocks,
  settleMarkdownStreamSplit,
  type MarkdownStreamSplit,
} from '../markdownStreamBlocks';
import { joinBlocksAcrossDisplayMath, normalizeMarkdownMath } from '../markdownMath';
import { RAW_NARA_SVG_OPEN_PROP, remarkMarkOpenSvgFences } from '../svgDiagram';
import { MarkdownCarouselBlock } from './MarkdownCarouselBlock';
import { MarkdownMath } from './MarkdownMath';
import { MarkdownSvgBlock } from './MarkdownSvgBlock';
import { MarkdownTable, MarkdownWrittenLengthContext, tableCellClass } from './MarkdownTable';
import { MermaidLightbox } from './MermaidLightbox';
import {
  DesktopFileDownloadButton,
  DesktopMarkdownImage,
  DesktopVideoPreview,
  MediaCategoryIcon,
  type LightboxImageTarget,
} from './DesktopMediaViews';
import { InlineNaraLink, isBareInternalLinkLabel } from './InternalLinkChip';
import { NaraLink } from './NaraLink';
import { SessionHandoffCard } from './SessionHandoffCard';
import { sourceTokenNodes, useSourceColors, type ColoredLine } from './SourceTokens';

export interface MarkdownMediaContext extends DesktopMediaContext {
  visible?: boolean;
  cacheScope?: string;
  onPreviewImage?: (target: LightboxImageTarget) => void;
  onPreviewFile?: (target: FilePreviewTarget) => void;
  onOpenSettingsLink?: (target: SettingsNavigationTarget) => Promise<boolean | void>;
}

const InsideMarkdownLinkContext = createContext(false);
const MarkdownVisibleContext = createContext(true);
const MarkdownExecutorIdContext = createContext('');
const MarkdownPrivilegedLinksContext = createContext(true);

function parseHandoffFence(raw: string): SessionCardDeepLink | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = parseSessionCardDeepLink(trimmed);
  if (direct) return direct;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const sessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId.trim() : '';
    if (!sessionId) return null;
    const rawWake = parsed.wake;
    const wake: SessionCardDeepLink['wake'] =
      rawWake === 'created' || rawWake === 'resumed' || rawWake === 'already-active'
        ? rawWake
        : 'already-active';
    const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : null;
    const deviceId =
      typeof parsed.deviceId === 'string' && parsed.deviceId.trim() ? parsed.deviceId.trim() : null;
    const lastActive =
      typeof parsed.lastActive === 'string' && parsed.lastActive.trim()
        ? parsed.lastActive.trim()
        : typeof parsed.last_active === 'string' && parsed.last_active.trim()
          ? parsed.last_active.trim()
          : null;
    return { sessionId, deviceId, title, wake, lastActive };
  } catch {
    return null;
  }
}

function hasEmbeddedImage(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const el = node as { tagName?: unknown; children?: unknown };
  if (el.tagName === 'img') return true;
  return Array.isArray(el.children) && el.children.some(hasEmbeddedImage);
}

function TaskLink({
  link,
  rawHref,
  deviceId,
  bare,
  plain,
  children,
}: {
  link: SessionDeepLink;
  rawHref: string;
  deviceId: string;
  bare: boolean;
  plain: boolean;
  children: ReactNode;
}) {
  const isArchived = useContext(ArchivedThreadLookupContext);
  const buddies = useContext(BuddyLookupContext);
  const href = sessionDeepLinkHref(link, deviceId, isArchived, undefined, buddies);
  if (!href) return <>{children}</>;
  if (plain) return <NaraLink href={href}>{children}</NaraLink>;
  return (
    <InlineNaraLink href={href} rawHref={rawHref} bare={bare}>
      {children}
    </InlineNaraLink>
  );
}

function SettingsLinkButton({
  target,
  onOpen,
  children,
}: {
  target: SettingsNavigationTarget;
  onOpen: (target: SettingsNavigationTarget) => Promise<boolean | void>;
  children: ReactNode;
}) {
  const [pending, setPending] = useState(false);
  return (
    <button
      type="button"
      className={`nara-md-file-link ${pending ? 'is-pending' : ''}`}
      aria-busy={pending}
      onClick={() => {
        if (pending) return;
        setPending(true);
        void onOpen(target).finally(() => setPending(false));
      }}
    >
      <span className="nara-md-file-link-icon" aria-hidden="true">
        <Settings size={12.5} />
      </span>
      <span className="nara-md-file-link-text">{children}</span>
    </button>
  );
}

function MarkdownDesktopImageNode({
  rawSrc,
  altText,
  ctx,
  cacheScope,
  onPreviewImage,
  onPreviewFile,
}: {
  rawSrc: string | undefined;
  altText: string;
  ctx: DesktopMediaContext;
  cacheScope?: string;
  onPreviewImage?: (target: LightboxImageTarget) => void;
  onPreviewFile?: (target: FilePreviewTarget) => void;
}) {
  const insideLink = useContext(InsideMarkdownLinkContext);
  const visible = useContext(MarkdownVisibleContext);
  const resolved = resolveDesktopMediaTarget(rawSrc, ctx, { kindHint: 'image', fromMarkdown: true });

  if (resolved.kind === 'direct-image') {
    return (
      <DesktopMarkdownImage
        directUrl={resolved.url}
        alt={altText}
        fileName={resolved.fileName}
        executorId={ctx.executorId}
        executorOnline={ctx.executorOnline}
        visible={visible}
        cacheVersion={cacheScope}
        insideLink={insideLink}
        onPreviewImage={onPreviewImage}
      />
    );
  }

  if (resolved.kind === 'desktop-image') {
    return (
      <DesktopMarkdownImage
        fetchUrl={resolved.fetchUrl}
        previewFetchUrl={resolved.previewFetchUrl}
        autoPreview={resolved.autoPreview}
        alt={altText}
        fileName={resolved.fileName}
        executorId={ctx.executorId}
        executorOnline={ctx.executorOnline}
        visible={visible}
        cacheVersion={cacheScope}
        insideLink={insideLink}
        onPreviewImage={onPreviewImage}
      />
    );
  }

  if (resolved.kind === 'desktop-file') {
    if (insideLink) {
      return (
        <span className="nara-md-image-slot">
          <span className="nara-msg-attach-chip is-fallback">
            <span className="nara-msg-attach-chip-name">{altText.trim() || resolved.fileName}</span>
          </span>
        </span>
      );
    }
    if (resolved.mediaKind === 'video') {
      return (
        <span className="nara-md-image-slot">
          <DesktopVideoPreview
            executorId={ctx.executorId}
            executorOnline={ctx.executorOnline}
            fetchUrl={resolved.fetchUrl}
            fileName={resolved.fileName}
            label={altText.trim() || resolved.fileName}
            visible={visible}
            cacheVersion={cacheScope}
          />
        </span>
      );
    }
    const previewTarget = onPreviewFile ? resolveLinkedFilePreviewTarget(resolved, ctx) : null;
    if (previewTarget && onPreviewFile) {
      return (
        <span className="nara-md-image-slot">
          <button
            type="button"
            className="nara-msg-attach-chip is-downloadable"
            onClick={() => onPreviewFile(previewTarget)}
            title={resolved.fileName}
          >
            <span className="nara-msg-attach-chip-icon" aria-hidden="true">
              <MediaCategoryIcon
                category={categorizeAttachment(resolved.fileName)}
                mediaKind={resolved.mediaKind}
                fileName={resolved.fileName}
                size={12.5}
              />
            </span>
            <span className="nara-msg-attach-chip-name">{altText.trim() || resolved.fileName}</span>
          </button>
        </span>
      );
    }
    return (
      <span className="nara-md-image-slot">
        <DesktopFileDownloadButton
          executorId={ctx.executorId}
          executorOnline={ctx.executorOnline}
          fetchUrl={resolved.fetchUrl}
          fileName={resolved.fileName}
          mediaKind={resolved.mediaKind}
          variant="chip"
        >
          {altText.trim() || resolved.fileName}
        </DesktopFileDownloadButton>
      </span>
    );
  }

  const label = altText.trim() || rawSrc || '';
  return label ? (
    <span className="nara-md-image-slot">
      <span className="nara-msg-attach-chip is-fallback">
        <ImageIcon size={13} aria-hidden="true" />
        <span className="nara-msg-attach-chip-name">{label}</span>
      </span>
    </span>
  ) : null;
}

export const USER_MARKDOWN_MAX_CHARS = 24_000;
export const USER_MARKDOWN_MAX_LINES = 400;
export const USER_MARKDOWN_MAX_QUOTE_DEPTH = 16;

const BASE_REMARK_PLUGINS = [...MARKDOWN_SYNTAX_PLUGINS, remarkMarkOpenSvgFences];
const DESKTOP_SAFE_REMARK_PLUGINS = [
  ...MARKDOWN_SYNTAX_PLUGINS,
  remarkMarkOpenSvgFences,
  remarkPreserveDesktopDestinations,
];
const DESKTOP_REMARK_PLUGINS = [
  ...MARKDOWN_SYNTAX_PLUGINS,
  remarkMarkOpenSvgFences,
  remarkSessionLinks,
  remarkPreserveDesktopDestinations,
];

const SvgPreviewContext = createContext(false);
const InsideCarouselContext = createContext(false);
const MarkdownSlideRenderContext = createContext<((slideMarkdown: string) => ReactNode) | null>(null);

/** The text is still being written: a diagram in it waits until its source stops changing. */
const MarkdownWritingContext = createContext(false);

/**
 * Called when a block changes height on its own, after the text was drawn: a diagram taking the
 * place of its source. It is given the block and how much taller it became, in px (negative when
 * shorter), before the change is painted. A transcript uses it to keep the reader where they are.
 */
export const MarkdownResizedContext = createContext<((block: HTMLElement, grewBy: number) => void) | null>(null);

/** How long a diagram's source must stay unchanged, in a text being written, before it is drawn. */
const DIAGRAM_SETTLE_MS = 400;

const isDiagramFence = (lang: string): boolean => /^(?:mermaid|mmd)$/i.test(lang);
const isSvgFence = (lang: string): boolean => lang.toLowerCase() === 'svg';

function CodeFrame({ lang, source, busy = false, extraActions, frameRef, children }: {
  lang: string;
  source: string;
  busy?: boolean;
  extraActions?: ReactNode;
  frameRef?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(source).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div ref={frameRef} className="nara-code-block">
      <div className="nara-code-head">
        <span className="nara-code-lang">
          {lang}
          {busy && (
            <Spinner size={11} />
          )}
        </span>
        <div className="nara-code-actions">
          {extraActions}
          <button type="button" className="nara-code-copy" onClick={handleCopy}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? t('codeBlock.copied') : t('codeBlock.copy')}</span>
          </button>
        </div>
      </div>
      {children}
    </div>
  );
}

/** One line of a code block. A line whose text and colours are unchanged is not drawn again. */
const CodeLine = memo(function CodeLine({ text, colored, first }: {
  text: string;
  colored: ColoredLine | undefined;
  first: boolean;
}) {
  return (
    <>
      {first ? null : '\n'}
      {colored && colored.text === text ? sourceTokenNodes(colored.tokens) : text}
    </>
  );
});

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

/** Lines of a code block that are coloured; a longer block is plain after them, as one run of text. */
const CODE_BLOCK_COLOR_MAX_LINES = 2_000;

function SourceCodeBody({ className, lang, source }: { className?: string; lang: string; source: string }) {
  const language = useMemo(() => languageForFence(lang), [lang]);
  const split = useMemo(() => {
    const all = source.split('\n');
    if (all.length <= CODE_BLOCK_COLOR_MAX_LINES) return { lines: all, rest: '' };
    return {
      lines: all.slice(0, CODE_BLOCK_COLOR_MAX_LINES),
      rest: `\n${all.slice(CODE_BLOCK_COLOR_MAX_LINES).join('\n')}`,
    };
  }, [source]);
  const linesRef = useRef(split.lines);
  if (
    linesRef.current !== split.lines &&
    !(split.rest && sameLines(linesRef.current, split.lines))
  ) {
    linesRef.current = split.lines;
  }
  const lines = linesRef.current;
  const { rest } = split;
  const colored = useSourceColors(lines, language);
  return (
    <div className="nara-code-body">
      <pre>
        <code className={className}>
          {language ? (
            <>
              {lines.map((line, index) => (
                <CodeLine key={index} text={line} colored={colored[index]} first={index === 0} />
              ))}
              {rest}
            </>
          ) : (
            source
          )}
        </code>
      </pre>
    </div>
  );
}

function SourceBlock({ className, lang, source }: { className?: string; lang: string; source: string }) {
  return (
    <CodeFrame lang={lang} source={source}>
      <SourceCodeBody className={className} lang={lang} source={source} />
    </CodeFrame>
  );
}

function DiagramBlock({ className, lang, source }: { className?: string; lang: string; source: string }) {
  const { t } = useI18n();
  const writing = useContext(MarkdownWritingContext);
  const visible = useContext(MarkdownVisibleContext);
  const { svg, busy } = useMermaidSvg(source, writing ? DIAGRAM_SETTLE_MS : 0);
  const [viewerOpen, setViewerOpen] = useState(false);
  const width = useMemo(() => (svg ? mermaidNaturalWidth(svg) : null), [svg]);
  const resized = useContext(MarkdownResizedContext);
  const frameRef = useRef<HTMLDivElement>(null);
  const heightRef = useRef<number | null>(null);
  const reportedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!visible) setViewerOpen(false);
  }, [visible]);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const height = frame.offsetHeight;
    const before = heightRef.current;
    heightRef.current = height;
    if (svg === reportedRef.current) return;
    reportedRef.current = svg;
    if (svg) resized?.(frame, before === null ? 0 : height - before);
  });
  const openLightbox = () => {
    if (!svg) return;
    const selected = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
    if (selected && selected.trim().length > 0) return;
    setViewerOpen(true);
  };
  return (
    <>
      <CodeFrame
        lang={lang}
        source={source}
        busy={busy}
        frameRef={frameRef}
        extraActions={
          svg ? (
            <button
              type="button"
              className="nara-code-icon-btn"
              onClick={() => setViewerOpen(true)}
              aria-label={t('mermaidLightbox.expand')}
              title={t('mermaidLightbox.expand')}
            >
              <Maximize2 size={12} aria-hidden="true" />
            </button>
          ) : undefined
        }
      >
        {svg ? (
          <div
            className="nara-code-diagram is-zoomable"
            data-diagram-source={source}
            role="button"
            tabIndex={0}
            aria-label={t('mermaidLightbox.expand')}
            style={width ? ({ '--nara-diagram-width': `${width}px` } as CSSProperties) : undefined}
            onClick={openLightbox}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                setViewerOpen(true);
              }
            }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        ) : (
          <div className="nara-code-body">
            <pre>
              <code className={className}>{source}</code>
            </pre>
          </div>
        )}
      </CodeFrame>
      {viewerOpen && visible && svg && (
        <MermaidLightbox svg={svg} source={source} onClose={() => setViewerOpen(false)} />
      )}
    </>
  );
}

function CodeBlock({ className, diagrams = true, svgOpen = false, children }: {
  className?: string;
  diagrams?: boolean;
  svgOpen?: boolean;
  children: string;
}) {
  const svgPreview = useContext(SvgPreviewContext);
  const visible = useContext(MarkdownVisibleContext);
  const executorId = useContext(MarkdownExecutorIdContext);
  const allowPrivilegedLinks = useContext(MarkdownPrivilegedLinksContext);
  const resized = useContext(MarkdownResizedContext);
  const insideCarousel = useContext(InsideCarouselContext);
  const renderCarouselSlide = useContext(MarkdownSlideRenderContext);
  const lang = /language-([^\s]+)/.exec(className || '')?.[1] || 'text';
  if (diagrams && !insideCarousel && renderCarouselSlide && isCarouselFenceLanguage(lang)) {
    return (
      <MarkdownCarouselBlock
        raw={children}
        renderSlide={(slide) => renderCarouselSlide(slide)}
        fallback={<SourceBlock className={className} lang={lang} source={children} />}
      />
    );
  }
  if (allowPrivilegedLinks && lang.toLowerCase() === 'cindy-handoff') {
    const handoffCard = parseHandoffFence(children);
    if (handoffCard) {
      return <SessionHandoffCard card={handoffCard} deviceId={executorId} />;
    }
  }
  if (diagrams && svgPreview && isSvgFence(lang)) {
    return (
      <MarkdownSvgBlock
        lang={lang}
        source={children}
        open={svgOpen}
        visible={visible}
        onResized={resized}
        sourceBody={<SourceCodeBody className={className} lang={lang} source={children} />}
      />
    );
  }
  const Block = diagrams && isDiagramFence(lang) ? DiagramBlock : SourceBlock;
  return <Block className={className} lang={lang} source={children} />;
}

function mathKind(className: string | undefined): 'inline' | 'display' | null {
  const classes = className?.split(/\s+/) ?? [];
  if (classes.includes('math-inline')) return 'inline';
  return classes.includes('language-math') ? 'display' : null;
}

function MarkdownMathNode({ tex, display }: { tex: string; display: boolean }) {
  const writing = useContext(MarkdownWritingContext);
  const resized = useContext(MarkdownResizedContext);
  return <MarkdownMath tex={tex} display={display} writing={writing} onResized={resized} />;
}

const BASE_MARKDOWN_COMPONENTS: Components = {
  pre({ children }) {
    return <>{children}</>;
  },
  code({ className, children, node: _node, ...rest }) {
    const raw = String(children ?? '');
    const math = mathKind(className);
    if (math) return <MarkdownMathNode tex={raw.replace(/\n$/, '')} display={math === 'display'} />;
    const isBlock = Boolean(className) || raw.includes('\n');
    if (isBlock) {
      const svgOpen = (rest as Record<string, unknown>)[RAW_NARA_SVG_OPEN_PROP] === 'true';
      return (
        <CodeBlock className={className} svgOpen={svgOpen}>
          {raw.replace(/\n$/, '')}
        </CodeBlock>
      );
    }
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    );
  },
  table({ children, node }) {
    return <MarkdownTable node={node}>{children}</MarkdownTable>;
  },
  th({ children, node, style }) {
    return <th className={tableCellClass(node)} style={style}>{children}</th>;
  },
  td({ children, node, style }) {
    return <td className={tableCellClass(node)} style={style}>{children}</td>;
  },
  a({ href, children, node }) {
    return hasEmbeddedImage(node) ? (
      <NaraLink href={href}>{children}</NaraLink>
    ) : (
      <InlineNaraLink href={href}>{children}</InlineNaraLink>
    );
  },
  img({ src, alt }) {
    if (!src) {
      return alt ? (
        <span className="nara-msg-attach-chip is-fallback">
          <ImageIcon size={13} aria-hidden="true" />
          <span className="nara-msg-attach-chip-name">{alt}</span>
        </span>
      ) : null;
    }
    return <img src={src} alt={alt ?? ''} loading="lazy" referrerPolicy="no-referrer" />;
  },
};

const MarkdownBlockView = memo(function MarkdownBlockView({
  text,
  writing = false,
  desktop,
  allowPrivilegedLinks = true,
  components,
}: {
  text: string;
  writing?: boolean;
  desktop: boolean;
  allowPrivilegedLinks?: boolean;
  components: Components;
}) {
  const source = useMemo(() => normalizeMarkdownMath(text), [text]);
  return (
    <MarkdownWrittenLengthContext.Provider value={writing ? source.trimEnd().length : null}>
      <ReactMarkdown
        remarkPlugins={
          desktop
            ? allowPrivilegedLinks
              ? DESKTOP_REMARK_PLUGINS
              : DESKTOP_SAFE_REMARK_PLUGINS
            : BASE_REMARK_PLUGINS
        }
        components={components}
        urlTransform={desktop ? desktopMediaUrlTransform : undefined}
      >
        {source}
      </ReactMarkdown>
    </MarkdownWrittenLengthContext.Provider>
  );
});

const SAFE_EXTERNAL_HREF_RE = /^(?:https?:|mailto:|tel:|#|\/\/[^/\\])/i;

const RESTRICTED_BASE_MARKDOWN_COMPONENTS: Components = {
  ...BASE_MARKDOWN_COMPONENTS,
  a({ href, children, node }) {
    if (!href || !SAFE_EXTERNAL_HREF_RE.test(href) || resolveInternalNaraLink(href)) {
      return <>{children}</>;
    }
    return hasEmbeddedImage(node) ? (
      <NaraLink href={href}>{children}</NaraLink>
    ) : (
      <InlineNaraLink href={href}>{children}</InlineNaraLink>
    );
  },
};

function useMarkdownComponents(
  mediaContext: MarkdownMediaContext | undefined,
  allowPrivilegedLinks = true,
): Components {
  const executorId = mediaContext?.executorId ?? '';
  const executorOnline = mediaContext?.executorOnline ?? false;
  const workingDir = mediaContext?.workingDir ?? null;
  const projectDir = mediaContext?.projectDir ?? null;
  const sessionId = mediaContext?.sessionId ?? null;
  const remoteHostId = mediaContext?.remoteHostId ?? null;
  const relativeBaseDir = mediaContext?.relativeBaseDir ?? null;
  const cacheScope = mediaContext?.cacheScope;
  const onPreviewImage = mediaContext?.onPreviewImage;
  const onPreviewFile = mediaContext?.onPreviewFile;
  const onOpenSettingsLink = mediaContext?.onOpenSettingsLink;

  const components = useMemo<Components>(() => {
    if (!executorId) {
      return allowPrivilegedLinks ? BASE_MARKDOWN_COMPONENTS : RESTRICTED_BASE_MARKDOWN_COMPONENTS;
    }
    const ctx: DesktopMediaContext = {
      executorId,
      executorOnline,
      workingDir,
      projectDir,
      sessionId,
      remoteHostId,
      relativeBaseDir,
    };

    return {
      ...BASE_MARKDOWN_COMPONENTS,
      img({ src, alt, node: _node, ...rest }) {
        const rawSrcProp = (rest as Record<string, unknown>)[RAW_NARA_IMAGE_SRC_PROP];
        const rawSrc = typeof rawSrcProp === 'string' && rawSrcProp ? rawSrcProp : src;
        const altText = typeof alt === 'string' ? alt : '';
        if (!allowPrivilegedLinks) {
          const resolved = resolveDesktopMediaTarget(rawSrc, ctx, { kindHint: 'image', fromMarkdown: true });
          if (resolved.kind !== 'direct-image') {
            const label = altText.trim() || rawSrc || '';
            return label ? (
              <span className="nara-md-image-slot">
                <span className="nara-msg-attach-chip is-fallback">
                  <ImageIcon size={13} aria-hidden="true" />
                  <span className="nara-msg-attach-chip-name">{label}</span>
                </span>
              </span>
            ) : null;
          }
        }
        return (
          <MarkdownDesktopImageNode
            rawSrc={rawSrc}
            altText={altText}
            ctx={ctx}
            cacheScope={cacheScope}
            onPreviewImage={onPreviewImage}
            onPreviewFile={onPreviewFile}
          />
        );
      },
      a({ href, children, node, ...rest }) {
        const rawHrefProp = (rest as Record<string, unknown>)[RAW_NARA_LINK_HREF_PROP];
        const rawHref = typeof rawHrefProp === 'string' && rawHrefProp ? rawHrefProp : href;
        const containsImage = hasEmbeddedImage(node);
        const renderInlineLink = (targetHref: string | undefined) => {
          if (containsImage) {
            return <NaraLink href={targetHref}>{linkChildren}</NaraLink>;
          }
          const canonicalHref = targetHref ? resolveInternalNaraLink(targetHref)?.href : undefined;
          const bare = targetHref
            ? isBareInternalLinkLabel(children, targetHref, rawHref, canonicalHref)
            : false;
          return (
            <InlineNaraLink href={targetHref} rawHref={rawHref} bare={bare}>
              {linkChildren}
            </InlineNaraLink>
          );
        };
        const linkChildren = (
          <InsideMarkdownLinkContext.Provider value={true}>
            {children}
          </InsideMarkdownLinkContext.Provider>
        );

        const settingsTarget = rawHref ? parseSettingsNavigationUrl(rawHref) : null;
        if (settingsTarget) {
          if (!allowPrivilegedLinks) return <>{children}</>;
          return onOpenSettingsLink ? (
            <SettingsLinkButton target={settingsTarget} onOpen={onOpenSettingsLink}>
              {linkChildren}
            </SettingsLinkButton>
          ) : (
            <>{children}</>
          );
        }
        const sessionCard = rawHref ? parseSessionCardDeepLink(rawHref) : null;
        if (rawHref && sessionCard) {
          if (!allowPrivilegedLinks) return <>{children}</>;
          return <SessionHandoffCard card={sessionCard} deviceId={executorId} />;
        }
        const sessionLink = rawHref ? parseSessionDeepLink(rawHref) : null;
        if (rawHref && sessionLink) {
          if (!allowPrivilegedLinks) return <>{children}</>;
          const bare = !containsImage && isBareInternalLinkLabel(children, rawHref, href);
          return (
            <TaskLink link={sessionLink} rawHref={rawHref} deviceId={executorId} bare={bare} plain={containsImage}>
              {linkChildren}
            </TaskLink>
          );
        }

        const looksLikeRootFilePath = (() => {
          const trimmed = splitLocalLineSuffix(rawHref ?? '').href;
          if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return false;
          const pathname = trimmed.split(/[?#]/, 1)[0] ?? '';
          const rawLastSeg = pathname.split('/').filter(Boolean).pop() ?? '';
          let lastSeg = rawLastSeg;
          try {
            lastSeg = decodeURIComponent(rawLastSeg);
          } catch {
          }
          return /\.[a-z0-9]{1,10}$/i.test(lastSeg);
        })();
        if (rawHref && !looksLikeRootFilePath && resolveInternalNaraLink(rawHref)) {
          if (!allowPrivilegedLinks) return <>{children}</>;
          return renderInlineLink(rawHref);
        }

        const resolved = resolveDesktopMediaTarget(rawHref, ctx, { kindHint: 'file', fromMarkdown: true });

        if (resolved.kind === 'external-link') {
          if (
            !allowPrivilegedLinks &&
            (!SAFE_EXTERNAL_HREF_RE.test(resolved.url) || resolveInternalNaraLink(resolved.url))
          ) {
            return <>{children}</>;
          }
          return renderInlineLink(resolved.url);
        }

        if (!allowPrivilegedLinks) {
          if (href && SAFE_EXTERNAL_HREF_RE.test(href) && !resolveInternalNaraLink(href)) {
            return renderInlineLink(href);
          }
          return <>{children}</>;
        }

        if (resolved.kind === 'desktop-image') {
          if (onPreviewImage) {
            return (
              <button
                type="button"
                className="nara-md-file-link"
                disabled={!executorOnline}
                onClick={() =>
                  onPreviewImage({
                    url: resolved.fetchUrl,
                    name: resolved.fileName,
                    executorId,
                    executorOnline,
                    isLocalPreview: false,
                  })
                }
                title={resolved.fileName}
              >
                <span className="nara-md-file-link-icon" aria-hidden="true">
                  <ImageIcon size={12.5} />
                </span>
                <span className="nara-md-file-link-text">{linkChildren}</span>
              </button>
            );
          }
          return (
            <DesktopFileDownloadButton
              executorId={executorId}
              executorOnline={executorOnline}
              fetchUrl={resolved.fetchUrl}
              fileName={resolved.fileName}
              variant="inline-link"
            >
              {linkChildren}
            </DesktopFileDownloadButton>
          );
        }

        if (resolved.kind === 'desktop-file') {
          const previewTarget = onPreviewFile ? resolveLinkedFilePreviewTarget(resolved, ctx) : null;
          if (previewTarget && onPreviewFile) {
            return (
              <button
                type="button"
                className="nara-md-file-link"
                onClick={() => onPreviewFile(previewTarget)}
                title={resolved.fileName}
              >
                <span className="nara-md-file-link-icon" aria-hidden="true">
                  <MediaCategoryIcon
                    category={categorizeAttachment(resolved.fileName)}
                    mediaKind={resolved.mediaKind}
                    fileName={resolved.fileName}
                    size={12.5}
                  />
                </span>
                <span className="nara-md-file-link-text">{linkChildren}</span>
              </button>
            );
          }
          return (
            <DesktopFileDownloadButton
              executorId={executorId}
              executorOnline={executorOnline}
              fetchUrl={resolved.fetchUrl}
              fileName={resolved.fileName}
              mediaKind={resolved.mediaKind}
              variant="inline-link"
            >
              {linkChildren}
            </DesktopFileDownloadButton>
          );
        }

        if (href && SAFE_EXTERNAL_HREF_RE.test(href)) {
          return renderInlineLink(href);
        }
        return <>{children}</>;
      },
    };
  }, [
    allowPrivilegedLinks,
    executorId,
    executorOnline,
    workingDir,
    projectDir,
    sessionId,
    remoteHostId,
    relativeBaseDir,
    cacheScope,
    onPreviewImage,
    onPreviewFile,
    onOpenSettingsLink,
  ]);
  return components;
}

function MarkdownReferenceLink({
  href,
  mediaContext,
  children,
}: {
  href: string;
  mediaContext?: MarkdownMediaContext;
  children: ReactNode;
}) {
  const Link = useMarkdownComponents(mediaContext && { ...mediaContext, cacheScope: undefined }).a!;
  return <Link href={href}>{children}</Link>;
}

const QuestionReferenceContext = createContext<{ mediaContext?: MarkdownMediaContext } | null>(null);

const QUESTION_MARKDOWN_LINK_RE = /^\[([^\]\n]+)\]\((?:<([^>\n]+)>|([^\s()]+(?:\([^\n()]*\)[^\s()]*)?))\)/;
const QUESTION_MARKDOWN_IMAGE_RE = /!\[[^\]\n]*\]\([^)\n]*\)/g;

type LocalLinkFilter = ((url: string) => boolean) | null;

function isInternalQuestionRoute(href: string): boolean {
  const rawLastSegment = splitLocalLineSuffix(href).href.split(/[?#]/, 1)[0]!.split('/').pop() ?? '';
  let lastSegment = rawLastSegment;
  try {
    lastSegment = decodeURIComponent(rawLastSegment);
  } catch {
    lastSegment = rawLastSegment;
  }
  if (resolveInternalNaraLink(href) === null) return false;
  if (/[?#&](?:msg|tab|line|worker|archived)=/.test(href) || !/\.[a-z0-9]{1,10}$/i.test(lastSegment)) return true;
  return categorizeAttachment(lastSegment) === 'file';
}

const QUESTION_WEB_LINK_RE = /^(?:https?:\/\/|\/\/[^/\\]|#|mailto:|tel:)/i;

function isProseLookalike(text: string): boolean {
  return (
    /^v?\d+(?:\.\d+)+$/i.test(text) ||
    /^[^\s/\\@]+@[^\s/\\@]+\.[a-z]{2,}$/i.test(text) ||
    /[*?{}]|\[[^\]]*\]/.test(text)
  );
}

function isQuestionReference(destination: string): boolean {
  const parts = splitQuestionReferences(`\u0060${destination}\u0060`);
  return parts.length === 1 && parts[0]!.href !== undefined;
}

const QUESTION_REFERENCE_SCAN_MAX_CHARS = 4_000;

function routeSafeFileUrl(resolved: { fetchUrl: string; line?: number }): string {
  let absPath = '';
  try {
    absPath = new URL(resolved.fetchUrl).searchParams.get('path') ?? '';
  } catch {
    absPath = '';
  }
  if (!absPath.startsWith('/')) return resolved.fetchUrl;
  const fileUrl = `file://${absPath.split('/').map(encodeURIComponent).join('/')}`;
  return resolved.line !== undefined ? `${fileUrl}:${resolved.line}` : fileUrl;
}

function questionLinkNode(
  key: string | undefined,
  href: string,
  encoded: boolean,
  label: ReactNode,
  fallback: ReactNode,
  mediaContext: MarkdownMediaContext | undefined,
): ReactNode {
  if (QUESTION_WEB_LINK_RE.test(href)) {
    return (
      <InlineNaraLink key={key} href={href}>
        {label}
      </InlineNaraLink>
    );
  }
  if (encoded && isInternalQuestionRoute(href)) {
    return (
      <InlineNaraLink key={key} href={href}>
        {label}
      </InlineNaraLink>
    );
  }
  if (!mediaContext?.executorId) return <Fragment key={key}>{fallback}</Fragment>;
  const fileUrl = /^file:\/\//i.test(href);
  const devicePath = fileUrl ? href : toDevicePath(href, mediaContext);
  const destination = encoded || fileUrl ? devicePath : devicePath.replace(/%/g, '%25');
  const resolved = resolveDesktopMediaTarget(destination, mediaContext, { kindHint: 'file', fromMarkdown: true });
  if (resolved.kind === 'unresolvable') return <Fragment key={key}>{fallback}</Fragment>;
  const routeShadowed =
    !encoded &&
    (resolved.kind === 'desktop-file' || resolved.kind === 'desktop-image') &&
    resolveInternalNaraLink(destination) !== null;
  const fileTarget = routeShadowed ? routeSafeFileUrl(resolved) : destination;
  return (
    <MarkdownReferenceLink key={key} href={fileTarget} mediaContext={mediaContext}>
      {label}
    </MarkdownReferenceLink>
  );
}

function fileReferenceNodes(
  text: string,
  mediaContext: MarkdownMediaContext | undefined,
  keyPrefix: string,
): ReactNode[] {
  let cursor = 0;
  return splitQuestionReferences(text).map((part, idx) => {
    const key = `${keyPrefix}-r${idx}`;
    if (!part.href) {
      cursor += part.text.length;
      return <Fragment key={key}>{part.text}</Fragment>;
    }
    const markdownLink = QUESTION_MARKDOWN_LINK_RE.exec(text.slice(cursor));
    const encoded = markdownLink !== null && markdownLink[1] === part.text;
    const raw = encoded
      ? markdownLink[0]
      : text.startsWith(`\u0060${part.text}\u0060`, cursor)
        ? `\u0060${part.text}\u0060`
        : part.text;
    cursor += raw.length;
    if (raw === part.text && isProseLookalike(part.href)) return <Fragment key={key}>{raw}</Fragment>;
    return questionLinkNode(key, part.href, encoded, part.text, raw, mediaContext);
  });
}

function urlAndFileReferenceNodes(
  text: string,
  offset: number,
  mediaContext: MarkdownMediaContext | undefined,
  keyPrefix: string,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let from = 0;
  const bareUrl = new RegExp(BARE_HTTP_URL_RE_SOURCE, 'gi');
  let match: RegExpExecArray | null;
  while ((match = bareUrl.exec(text)) !== null) {
    const start = match.index;
    const url = clipBareHttpAutolinkText(match[0], { prefix: text.slice(0, start) });
    if (!url) continue;
    nodes.push(...fileReferenceNodes(text.slice(from, start), mediaContext, `${keyPrefix}-${offset + from}`));
    nodes.push(
      <InlineNaraLink key={`${keyPrefix}-u${offset + start}`} href={url} bare>
        {url}
      </InlineNaraLink>,
    );
    from = start + url.length;
    bareUrl.lastIndex = from;
  }
  nodes.push(...fileReferenceNodes(text.slice(from), mediaContext, `${keyPrefix}-${offset + from}`));
  return nodes;
}

function questionReferenceNodes(
  text: string,
  mediaContext: MarkdownMediaContext | undefined,
  keyPrefix: string,
): ReactNode {
  if (text.length > QUESTION_REFERENCE_SCAN_MAX_CHARS) return linkifyBareUrls(text, keyPrefix);
  const nodes: ReactNode[] = [];
  let from = 0;
  for (const image of text.matchAll(QUESTION_MARKDOWN_IMAGE_RE)) {
    nodes.push(...urlAndFileReferenceNodes(text.slice(from, image.index), from, mediaContext, keyPrefix));
    nodes.push(<Fragment key={`${keyPrefix}-i${image.index}`}>{image[0]}</Fragment>);
    from = image.index! + image[0].length;
  }
  nodes.push(...urlAndFileReferenceNodes(text.slice(from), from, mediaContext, keyPrefix));
  return nodes;
}

function QuestionMarkdownLink({
  href,
  closeText,
  children,
}: {
  href: string;
  closeText: string;
  children: ReactNode;
}) {
  const references = useContext(QuestionReferenceContext);
  const fallback = (
    <>
      [{children}
      {closeText}
    </>
  );
  return <>{questionLinkNode(undefined, href, true, children, fallback, references?.mediaContext)}</>;
}

function InlineTextRun({ text, keyPrefix }: { text: string; keyPrefix: string }) {
  const references = useContext(QuestionReferenceContext);
  return (
    <>
      {references
        ? questionReferenceNodes(text, references.mediaContext, keyPrefix)
        : linkifyBareUrls(text, keyPrefix)}
    </>
  );
}

function InlineCodeRun({ text }: { text: string }) {
  const references = useContext(QuestionReferenceContext);
  const code = <code>{text}</code>;
  if (references && /^https?:\/\//i.test(text) && isQuestionReference(text)) {
    return <>{questionLinkNode(undefined, text, false, text, code, references.mediaContext)}</>;
  }
  const path = splitLocalLineSuffix(text).href;
  const [head = '', ...rest] = path.trim().split(/\s+/);
  const commandLike =
    rest.length > 0 &&
    (!/^[A-Za-z]:[\\/]/.test(head) ||
      rest.some((token) => token.startsWith('-') || /^(?:\/|[A-Za-z]:[\\/])/.test(token)));
  if (!references || commandLike || isProseLookalike(path) || !isQuestionReference(path)) return code;
  return <>{questionLinkNode(undefined, text, false, text, code, references.mediaContext)}</>;
}

export function MarkdownProse({
  text,
  streaming = false,
  mediaContext,
  svgPreview = true,
  allowPrivilegedLinks = true,
}: {
  text: string;
  streaming?: boolean;
  mediaContext?: MarkdownMediaContext;
  svgPreview?: boolean;
  allowPrivilegedLinks?: boolean;
}) {
  const components = useMarkdownComponents(mediaContext, allowPrivilegedLinks);

  const splitRef = useRef<MarkdownStreamSplit | null>(null);
  splitRef.current = streaming
    ? advanceMarkdownStreamSplit(splitRef.current, text)
    : settleMarkdownStreamSplit(splitRef.current, text);
  const blocks = splitRef.current ? joinBlocksAcrossDisplayMath(markdownStreamBlocks(splitRef.current)) : [{ start: 0, text }];

  const desktop = Boolean(mediaContext?.executorId);
  const renderCarouselSlide = useCallback(
    (slideMarkdown: string) => (
      <InsideCarouselContext.Provider value={true}>
        <MarkdownBlockView
          text={slideMarkdown}
          desktop={desktop}
          allowPrivilegedLinks={allowPrivilegedLinks}
          components={components}
        />
      </InsideCarouselContext.Provider>
    ),
    [desktop, allowPrivilegedLinks, components],
  );

  return (
    <div className="nara-prose">
      <MarkdownVisibleContext.Provider value={mediaContext?.visible ?? true}>
        <MarkdownExecutorIdContext.Provider value={mediaContext?.executorId ?? ''}>
          <MarkdownPrivilegedLinksContext.Provider value={allowPrivilegedLinks}>
            <MarkdownWritingContext.Provider value={streaming}>
              <SvgPreviewContext.Provider value={svgPreview}>
                <MarkdownSlideRenderContext.Provider value={renderCarouselSlide}>
                  {blocks.map((block, index) => (
                    <Fragment key={block.start}>
                      {index > 0 ? '\n' : null}
                      <MarkdownBlockView
                        text={block.text}
                        writing={streaming && index === blocks.length - 1}
                        desktop={desktop}
                        allowPrivilegedLinks={allowPrivilegedLinks}
                        components={components}
                      />
                    </Fragment>
                  ))}
                </MarkdownSlideRenderContext.Provider>
              </SvgPreviewContext.Provider>
            </MarkdownWritingContext.Provider>
          </MarkdownPrivilegedLinksContext.Provider>
        </MarkdownExecutorIdContext.Provider>
      </MarkdownVisibleContext.Provider>
    </div>
  );
}

// ─── Sent User Message Markdown (shared grammar with MarkdownComposer) ──────

let cachedUserMarkdownSchema: Schema | null = null;
function getUserMarkdownSchema(): Schema {
  if (!cachedUserMarkdownSchema) {
    cachedUserMarkdownSchema = getSchema(createMarkdownComposerExtensions(''));
  }
  return cachedUserMarkdownSchema;
}

function exceedsUserMarkdownBudget(text: string): boolean {
  if (text.length > USER_MARKDOWN_MAX_CHARS) return true;
  let lineBreaks = 0;
  let atLineStart = true;
  let quoteDepth = 0;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) {
      lineBreaks += 1;
      if (lineBreaks > USER_MARKDOWN_MAX_LINES) return true;
      if (code === 13 && text.charCodeAt(i + 1) === 10) i += 1;
      atLineStart = true;
      quoteDepth = 0;
      continue;
    }
    if (atLineStart) {
      if (code === 32 || code === 9) continue;
      if (code === 62 /* '>' */) {
        quoteDepth += 1;
        if (quoteDepth > USER_MARKDOWN_MAX_QUOTE_DEPTH) return true;
        continue;
      }
      atLineStart = false;
    }
  }
  return false;
}

// Stop bare URLs before whitespace, HTML/quote delimiters, or CJK/full-width punctuation
// (keeping full-width letters/digits U+FF10-FF19, U+FF21-FF3A, U+FF41-FF5A, and half-width kana).
const BARE_URL_CHARS =
  '[^\\s<>\'"\\u3000-\\u3002\\u3008-\\u3011\\u3014-\\u301f\\u2018-\\u201f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65]';
const BARE_URL_RE = new RegExp(`https?:\\/\\/${BARE_URL_CHARS}+`, 'g');
const MD_LINK_CLOSE_RE = /^\]\((https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)\)/;
const MD_LOCAL_LINK_CLOSE_RE = /^\]\((?:<([^>\n]+)>|([^\s()]+(?:\([^\n()]*\)[^\s()]*)?))(?:\s+"[^"\n]*")?\)/;

/** Check in O(distance since lastIndex) whether a URL at `start` is the destination of an inert `![alt](url)`. */
function isInertMarkdownImageUrl(
  text: string,
  start: number,
  minScanIndex: number,
  trailing: string,
): boolean {
  if (start < 3 || text[start - 1] !== '(' || text[start - 2] !== ']') return false;
  if (!trailing.startsWith(')')) return false;
  for (let i = start - 3; i >= minScanIndex; i -= 1) {
    const ch = text[i];
    if (ch === '\n' || ch === ']') return false;
    if (ch === '[') {
      return i > 0 && text[i - 1] === '!';
    }
  }
  return false;
}

export function linkifyBareUrls(text: string, keyPrefix: string): ReactNode {
  if (!text.includes('http://') && !text.includes('https://')) {
    return text;
  }
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let partIdx = 0;
  BARE_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_URL_RE.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    const { url, trailing } = trimBareUrl(raw);
    if (isInertMarkdownImageUrl(text, start, lastIndex, trailing)) {
      // Inert Markdown image syntax: keep literal text, never emit <img> or auto-link its URL.
      parts.push(text.slice(lastIndex, start + raw.length));
      lastIndex = start + raw.length;
      continue;
    }
    if (start > lastIndex) {
      parts.push(text.slice(lastIndex, start));
    }
    if (url) {
      parts.push(
        <InlineNaraLink key={`${keyPrefix}-u${partIdx++}`} href={url} bare>
          {url}
        </InlineNaraLink>,
      );
    }
    if (trailing) {
      parts.push(trailing);
    }
    lastIndex = start + raw.length;
  }
  if (lastIndex === 0) return text;
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

interface InlineMarks {
  bold: boolean;
  italic: boolean;
  strike: boolean;
}

type InlinePart =
  | { kind: 'text'; text: string; marks: InlineMarks }
  | { kind: 'code'; text: string }
  | { kind: 'break' };

function wrapMarks(content: ReactNode, marks: InlineMarks): ReactNode {
  let out = content;
  if (marks.strike) out = <del>{out}</del>;
  if (marks.italic) out = <em>{out}</em>;
  if (marks.bold) out = <strong>{out}</strong>;
  return out;
}

function renderInlinePart(part: InlinePart, key: string, linkify: boolean): ReactNode {
  if (part.kind === 'break') return <br key={key} />;
  if (part.kind === 'code') {
    return linkify ? <InlineCodeRun key={key} text={part.text} /> : <code key={key}>{part.text}</code>;
  }
  const content = linkify ? <InlineTextRun text={part.text} keyPrefix={key} /> : part.text;
  return <Fragment key={key}>{wrapMarks(content, part.marks)}</Fragment>;
}

function collectInlineParts(parent: PMNode): InlinePart[] {
  const parts: InlinePart[] = [];
  for (let i = 0; i < parent.childCount; i += 1) {
    const child = parent.child(i);
    if (child.type.name === 'hardBreak') {
      parts.push({ kind: 'break' });
      continue;
    }
    if (!child.isText) continue;
    const text = child.text ?? '';
    const hasMark = (name: string) => child.marks.some((m) => m.type.name === name);
    if (hasMark('code')) {
      parts.push({ kind: 'code', text });
    } else {
      parts.push({
        kind: 'text',
        text,
        marks: {
          bold: hasMark('bold'),
          italic: hasMark('italic'),
          strike: hasMark('strike'),
        },
      });
    }
  }
  return parts;
}

interface ResolvedLinkSpan {
  startPart: number;
  startOffset: number;
  endPart: number;
  endOffset: number;
  url: string;
  closeLength: number;
  local: boolean;
  image: boolean;
  closeText: string;
}

function charBeforeOpenBracket(
  parts: readonly InlinePart[],
  partIdx: number,
  offset: number,
): string | undefined {
  if (offset > 0) {
    const current = parts[partIdx]!;
    return current.kind === 'text' ? current.text[offset - 1] : undefined;
  }
  if (partIdx > 0) {
    const prev = parts[partIdx - 1]!;
    return prev.kind === 'text' && prev.text.length > 0 ? prev.text[prev.text.length - 1] : undefined;
  }
  return undefined;
}

/**
 * Single-pass O(N) Markdown link finder across inline mark runs.
 * Avoids quadratic re-scanning on paragraphs with many unmatched `[` characters.
 */
function findExplicitLinkSpans(parts: readonly InlinePart[], acceptLocalLink: LocalLinkFilter = null): ResolvedLinkSpan[] {
  let hasCloseCandidate = false;
  for (const part of parts) {
    if (
      part.kind === 'text' &&
      (part.text.includes('](http://') ||
        part.text.includes('](https://') ||
        (acceptLocalLink !== null && part.text.includes('](')))
    ) {
      hasCloseCandidate = true;
      break;
    }
  }
  if (!hasCloseCandidate) return [];

  const spans: ResolvedLinkSpan[] = [];
  const openStack: Array<{ partIdx: number; offset: number; isImage: boolean }> = [];

  for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
    const part = parts[pIdx]!;
    if (part.kind === 'break') {
      openStack.length = 0;
      continue;
    }
    if (part.kind !== 'text') continue;

    for (let c = 0; c < part.text.length; c += 1) {
      const ch = part.text[c]!;
      if (ch === '[') {
        openStack.push({
          partIdx: pIdx,
          offset: c,
          isImage: charBeforeOpenBracket(parts, pIdx, c) === '!',
        });
      } else if (ch === ']' && openStack.length > 0) {
        const opener = openStack.pop()!;
        if (opener.isImage && (!acceptLocalLink || openStack.length > 0)) continue;
        const webMatch = MD_LINK_CLOSE_RE.exec(part.text.slice(c));
        const localMatch = !webMatch && acceptLocalLink ? MD_LOCAL_LINK_CLOSE_RE.exec(part.text.slice(c)) : null;
        const localUrl = localMatch ? (localMatch[1] ?? localMatch[2]!).trim() : null;
        const closeMatch =
          webMatch ?? (localUrl && (opener.isImage || acceptLocalLink?.(localUrl)) ? localMatch : null);
        if (!closeMatch) continue;
        const hasLabel = opener.partIdx !== pIdx || c > opener.offset + 1;
        if (!hasLabel) continue;
        spans.push({
          startPart: opener.partIdx,
          startOffset: opener.offset,
          endPart: pIdx,
          endOffset: c + closeMatch[0].length,
          url: webMatch ? webMatch[1]! : localUrl!,
          closeLength: closeMatch[0].length,
          local: !webMatch,
          image: opener.isImage,
          closeText: closeMatch[0],
        });
        openStack.length = 0;
        c += closeMatch[0].length - 1;
      }
    }
  }

  return spans;
}

function sliceInlineParts(
  parts: readonly InlinePart[],
  startPart: number,
  startOffset: number,
  endPart: number,
  endOffset: number,
): InlinePart[] {
  const sliced: InlinePart[] = [];
  for (let pIdx = startPart; pIdx <= endPart; pIdx += 1) {
    const part = parts[pIdx]!;
    if (part.kind !== 'text') {
      sliced.push(part);
      continue;
    }
    const from = pIdx === startPart ? startOffset : 0;
    const to = pIdx === endPart ? endOffset : part.text.length;
    if (to > from) {
      sliced.push({ kind: 'text', text: part.text.slice(from, to), marks: part.marks });
    }
  }
  return sliced;
}

/** Render inline children of a paragraph/heading, supporting `[formatted **label**](https://...)` in O(N). */
function renderInlineChildren(parent: PMNode, keyPrefix: string, acceptLocalLink: LocalLinkFilter): ReactNode[] {
  const parts = collectInlineParts(parent);
  const linkSpans = findExplicitLinkSpans(parts, acceptLocalLink);
  if (linkSpans.length === 0) {
    return parts.map((part, idx) => renderInlinePart(part, `${keyPrefix}-${idx}`, true));
  }

  const out: ReactNode[] = [];
  let keyCounter = 0;
  let curPart = 0;
  let curOffset = 0;

  const emitRange = (endPart: number, endOffset: number) => {
    const rangeParts = sliceInlineParts(parts, curPart, curOffset, endPart, endOffset);
    for (const rp of rangeParts) {
      out.push(renderInlinePart(rp, `${keyPrefix}-${keyCounter++}`, true));
    }
  };

  for (const span of linkSpans) {
    emitRange(span.startPart, span.startOffset);
    const closeBracketOffset = span.endOffset - span.closeLength;
    const labelParts = sliceInlineParts(
      parts,
      span.startPart,
      span.startOffset + 1,
      span.endPart,
      closeBracketOffset,
    );
    const linkKey = `${keyPrefix}-l${keyCounter++}`;
    const label = labelParts.map((lp, idx) => renderInlinePart(lp, `${linkKey}-${idx}`, false));
    out.push(
      span.image ? (
        <Fragment key={linkKey}>
          [{label}
          {span.closeText}
        </Fragment>
      ) : span.local ? (
        <QuestionMarkdownLink key={linkKey} href={span.url} closeText={span.closeText}>
          {label}
        </QuestionMarkdownLink>
      ) : (
        <InlineNaraLink key={linkKey} href={span.url}>
          {label}
        </InlineNaraLink>
      ),
    );
    curPart = span.endPart;
    curOffset = span.endOffset;
    const endPartNode = parts[curPart];
    if (endPartNode && endPartNode.kind === 'text' && curOffset >= endPartNode.text.length) {
      curPart += 1;
      curOffset = 0;
    }
  }

  if (curPart < parts.length) {
    const lastPartIdx = parts.length - 1;
    const lastPart = parts[lastPartIdx]!;
    emitRange(lastPartIdx, lastPart.kind === 'text' ? lastPart.text.length : 0);
  }

  return out;
}

function renderComposerChildren(parent: PMNode, keyPrefix: string, acceptLocalLink: LocalLinkFilter): ReactNode[] {
  const nodes: ReactNode[] = [];
  for (let i = 0; i < parent.childCount; i += 1) {
    nodes.push(renderComposerNode(parent.child(i), `${keyPrefix}-${i}`, acceptLocalLink));
  }
  return nodes;
}

function renderComposerNode(node: PMNode, key: string, acceptLocalLink: LocalLinkFilter): ReactNode {
  switch (node.type.name) {
    case 'paragraph':
      if (node.childCount === 0) {
        return (
          <p key={key} className="nara-prose-user-empty">
            <br />
          </p>
        );
      }
      return <p key={key}>{renderInlineChildren(node, key, acceptLocalLink)}</p>;
    case 'heading': {
      const level = Math.min(3, Math.max(1, Number(node.attrs.level) || 1));
      const children = renderInlineChildren(node, key, acceptLocalLink);
      if (level === 1) return <h1 key={key}>{children}</h1>;
      if (level === 2) return <h2 key={key}>{children}</h2>;
      return <h3 key={key}>{children}</h3>;
    }
    case 'bulletList':
      return <ul key={key}>{renderComposerChildren(node, key, acceptLocalLink)}</ul>;
    case 'orderedList': {
      const start = Number(node.attrs.start);
      return (
        <ol key={key} start={Number.isInteger(start) && start > 1 ? start : undefined}>
          {renderComposerChildren(node, key, acceptLocalLink)}
        </ol>
      );
    }
    case 'listItem':
      return <li key={key}>{renderComposerChildren(node, key, acceptLocalLink)}</li>;
    case 'blockquote':
      return <blockquote key={key}>{renderComposerChildren(node, key, acceptLocalLink)}</blockquote>;
    case 'codeBlock': {
      const language = typeof node.attrs.language === 'string' ? node.attrs.language.trim() : '';
      const langToken = language.split(/\s+/)[0] ?? '';
      return (
        <CodeBlock key={key} className={langToken ? `language-${langToken}` : undefined} diagrams={false}>
          {node.textContent}
        </CodeBlock>
      );
    }
    default:
      return <p key={key}>{node.textContent}</p>;
  }
}

export function UserMessageMarkdown({ text }: { text: string }) {
  const references = useContext(QuestionReferenceContext);
  const acceptLocalLink = useMemo<LocalLinkFilter>(() => {
    if (!references) return null;
    const mediaContext = references.mediaContext;
    return (url) =>
      QUESTION_WEB_LINK_RE.test(url) ||
      isInternalQuestionRoute(url) ||
      (Boolean(mediaContext?.executorId) &&
        (isQuestionReference(url) ||
          resolveDesktopMediaTarget(url, mediaContext, { kindHint: 'file', fromMarkdown: true }).kind !==
            'unresolvable'));
  }, [references]);
  const doc = useMemo(() => {
    if (exceedsUserMarkdownBudget(text)) return null;
    try {
      return parseMarkdownToDoc(text, getUserMarkdownSchema(), { preserveUrls: true });
    } catch {
      return null;
    }
  }, [text]);

  if (!doc) {
    return <div className="nara-msg-user-plain">{text}</div>;
  }

  return <div className="nara-prose nara-prose-user">{renderComposerChildren(doc, 'u', acceptLocalLink)}</div>;
}

export function QuestionMarkdown({ text, mediaContext }: { text: string; mediaContext?: MarkdownMediaContext }) {
  const references = useMemo(() => ({ mediaContext }), [mediaContext]);
  return (
    <QuestionReferenceContext.Provider value={references}>
      <UserMessageMarkdown text={text} />
    </QuestionReferenceContext.Provider>
  );
}
