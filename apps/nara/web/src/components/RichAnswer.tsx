/**
 * DOM renderer for `cindy-ui` answer components, ported from Cindy Desktop
 * (`apps/desktop/src/renderer/components/chat/RichAnswer.tsx`). Parsing, expressions and
 * state rules come from `@cindy/maker-shared/rich-answer`; only the controls, copy and
 * theme tokens are Nara's. Class names match Desktop so `rich-answer.css` stays comparable.
 */
import {
  CalendarDays,
  ChartColumn,
  Check,
  Clock,
  Coffee,
  CornerDownLeft,
  ExternalLink,
  Folder,
  Image as ImageIcon,
  Info,
  Loader2,
  Mail,
  MapPin,
  Play,
  Plus,
  Star,
  Users,
  X,
} from 'lucide-react';
import {
  Fragment,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  RICH_EXPRESSION_ARGUMENT_LIMIT,
  RICH_WIDTH,
  RichAnswerStream,
  richAction,
  richAwaitedResults,
  richCalculationUnavailable,
  richCallOptions,
  richCallPreview,
  richChart,
  richColor,
  richDisplay,
  richEvaluate,
  richHidden,
  richLabel,
  richLaidOut,
  richLinePlot,
  richMarkdown,
  richMarksValue,
  richMediaSource,
  richNumber,
  richNumberInput,
  richOpenTarget,
  richOptions,
  richRange,
  richReadsAwaited,
  richRepeat,
  richRepeatScope,
  richResolvedValues,
  richSafeUrl,
  richSendPreview,
  richShownLayout,
  richSteps,
  richString,
  richTableColumns,
  richTableRows,
  richVisualStyle,
  richWithWidth,
  youtubeVideo,
  type RichCallIssue,
  type RichCallRequest,
  type RichData,
  type RichNode,
  type RichSendIssue,
  type RichStepStatus,
  type RichValues,
} from '@cindy/maker-shared/rich-answer';
import { resolveDesktopMediaTarget } from '../desktopMedia';
import { useI18n, type MessageKey } from '../i18n';
import {
  NARA_HASH_ANCHOR_JUMP_EVENT,
  isHashOnlyHref,
  resolveInternalNaraLink,
} from '../router';
import { NaraLink, useHashLinkNavigator, useInternalLinkNavigator } from './NaraLink';
import {
  adoptRichAnswerReceipt,
  richAnswerCallReceipts,
  richAnswerCalls,
  richAnswerMemory,
  richAnswerStillSignedIn,
  richAnswerSubmissions,
  useRichAnswerHost,
} from '../richAnswerHost';
import { MarkdownProse, type MarkdownMediaContext } from './MarkdownProse';
import { RichAnnotate } from './RichAnnotate';
import { RichDeviceMedia, RichDiagram, RichExpandable, RichMath } from './RichAnswerParts';
import { RICH_ANSWER_PALETTE, RichVectorSvg } from './RichVectorSvg';
import '../rich-answer.css';

/**
 * A component image whose cindy-media address is a placeholder or truncated: it shows the
 * invalid-image status instead of an image, since reloading it cannot recover the picture.
 */
export function isInvalidRichImageSource(source: string): boolean {
  return /^cindy-media:/i.test(source)
    && !/^cindy-media:\/\/blobs\/[a-f0-9]{64}\.[a-zA-Z0-9]+$/.test(source)
    && !/^cindy-media:\/\/client-wallpaper\/[a-f0-9]{64}\.(webp|mp4)$/.test(source);
}

/** Answer colors are Nara theme tokens, so they follow the mode without re-rendering. */
const palette = RICH_ANSWER_PALETTE;

const answerIcons = {
  mail: Mail,
  calendar: CalendarDays,
  folder: Folder,
  chart: ChartColumn,
  check: Check,
  info: Info,
  clock: Clock,
  location: MapPin,
  coffee: Coffee,
  image: ImageIcon,
  users: Users,
  star: Star,
};

const STEP_ICONS: Record<RichStepStatus, ReactNode> = {
  done: <Check size={12} strokeWidth={2.25} aria-hidden="true" />,
  current: <span className="rich-answer-step-dot" aria-hidden="true" />,
  pending: null,
  failed: <X size={12} strokeWidth={2.25} aria-hidden="true" />,
};

const STEP_LABEL_KEYS: Record<RichStepStatus, MessageKey> = {
  done: 'richAnswer.step.done',
  current: 'richAnswer.step.current',
  pending: 'richAnswer.step.pending',
  failed: 'richAnswer.step.failed',
};

const ISSUE_KEYS: Record<RichSendIssue | RichCallIssue, MessageKey> = {
  sendTooManyArguments: 'richAnswer.sendTooManyArguments',
  sendValueUnavailable: 'richAnswer.sendValueUnavailable',
  sendTextUnavailable: 'richAnswer.sendTextUnavailable',
  callUnavailable: 'richAnswer.callUnavailable',
};

const REJECTION_REASON_KEYS: Record<'invalid' | 'missing' | 'limit' | 'duplicate', MessageKey> = {
  invalid: 'richAnswer.rejection.invalid',
  missing: 'richAnswer.rejection.missing',
  limit: 'richAnswer.rejection.limit',
  duplicate: 'richAnswer.rejection.duplicate',
};

const SHOWN_LAYOUT_KINDS = new Set(['stack', 'row', 'grid', 'group', 'tabs']);

function RichButton({
  quiet = false,
  busy = false,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { quiet?: boolean; busy?: boolean }) {
  return (
    <button
      type="button"
      aria-busy={busy || undefined}
      {...rest}
      className={`rich-answer-btn${quiet ? ' is-quiet' : ''}${className ? ` ${className}` : ''}`}
    >
      {busy && (
        <span className="nara-spin" aria-hidden="true">
          <Loader2 size={13} />
        </span>
      )}
      {children}
    </button>
  );
}

function observeSizeEachFrame(element: Element, measure: (entry?: ResizeObserverEntry) => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {};
  let frame: number | null = null;
  let latest: ResizeObserverEntry | undefined;
  const observer = new ResizeObserver((entries) => {
    latest = entries[0];
    if (typeof requestAnimationFrame === 'undefined') {
      measure(latest);
      return;
    }
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      measure(latest);
    });
  });
  observer.observe(element);
  return () => {
    observer.disconnect();
    if (frame !== null) cancelAnimationFrame(frame);
  };
}

/** The width an answer actually has, kept current as the window or split view changes
 * size; answers read it as `$width`. */
function useAnswerWidth(): [number | undefined, (element: HTMLDivElement | null) => void] {
  const [width, setWidth] = useState<number>();
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setWidth(element.clientWidth || undefined);
    measure();
    return observeSizeEachFrame(element, measure);
  }, [element]);
  return [width, setElement];
}

/** Plugin call button: runs only on click, under the thread's own permissions. Where the
 * thread offers no caller the button stays visible but disabled, like send. */
function RichCallAction({ node, request, issue, stateKey, receiptKey, ready }: {
  node: RichNode; request?: RichCallRequest; issue?: RichCallIssue; stateKey: string; receiptKey: string; ready: boolean;
}) {
  const { t } = useI18n();
  const caller = useRichAnswerHost().callPlugin;
  const state = useSyncExternalStore(richAnswerCalls.subscribe, () => richAnswerCalls.state(receiptKey, request));
  const saved = useSyncExternalStore(richAnswerCallReceipts.subscribe, () => richAnswerCallReceipts.state(receiptKey, request));
  const { result, once } = richCallOptions(node);
  const busy = state.status === 'calling';
  // A once button is spent when its call was accepted here or, from the same button, in another
  // tab of this browser. A button that may run again is never spent: its last attempt decides.
  const spent = once && (state.status === 'done' || saved.status === 'done');
  const disabled = !ready || !caller || !request || busy || spent;
  return (
    <div className="rich-answer-layout rich-answer-stack rich-answer-send">
      <RichButton
        className="rich-answer-button"
        busy={busy}
        disabled={disabled}
        onClick={() => {
          if (disabled || !request || !caller) return;
          adoptRichAnswerReceipt(receiptKey);
          // Another tab's call from this button went through since this tab last looked.
          if (once && richAnswerCallReceipts.state(receiptKey, request).status === 'done') return;
          const stillSignedIn = richAnswerStillSignedIn();
          void richAnswerCalls.call(receiptKey, { stateKey, result, once }, request, async (input) => {
            const outcome = await caller(input, receiptKey);
            // A result that arrives after sign-out is dropped instead of being saved.
            if (!stillSignedIn()) throw new Error('signed out');
            return outcome;
          });
        }}
      >
        {spent ? t('richAnswer.callDone') : richString(node, 'label', richString(node, 'text')) || t('richAnswer.run')}
      </RichButton>
      {ready && caller && issue && (
        <p className="rich-answer-caption" role="status">
          {t(ISSUE_KEYS[issue], { limit: RICH_EXPRESSION_ARGUMENT_LIMIT })}
        </p>
      )}
      {(state.status === 'failed' ? !spent : Boolean(state.errorCode)) && (
        <p className="rich-answer-caption" role="alert">
          {state.error ?? t(state.errorCode === 'resultTooLarge' ? 'richAnswer.resultTooLarge' : 'richAnswer.callFailed')}
        </p>
      )}
    </div>
  );
}

/** Long messages fold to four lines; the full text stays one click away, so the viewer
 * still sees exactly what will be sent. */
function RichSendPreview({ text, id }: { text: string; id?: string }) {
  const { t } = useI18n();
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [foldable, setFoldable] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || open) return;
    const measure = () => setFoldable(element.scrollHeight > element.clientHeight + 1);
    measure();
    return observeSizeEachFrame(element, measure);
  }, [text, open]);
  return (
    <div className="rich-answer-send-preview">
      <p id={id} ref={ref} className="rich-answer-caption" data-folded={open ? undefined : ''}>{text}</p>
      {(foldable || open) && (
        <button type="button" className="rich-answer-more" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? t('richAnswer.showLess') : t('richAnswer.showMore')}
        </button>
      )}
    </div>
  );
}

const SendChoiceGroup = createContext(false);
const CHOICE_LABEL_BREAK_LIMIT = 32;

function ChoiceLabel({ text }: { text: string }) {
  const words = text.split(/(?<=[a-z0-9])(?=[A-Z])/, CHOICE_LABEL_BREAK_LIMIT + 1);
  if (words.length > CHOICE_LABEL_BREAK_LIMIT) return <span className="rich-answer-choice-label">{text}</span>;
  return (
    <span className="rich-answer-choice-label">
      {words.map((word, index) => (
        <Fragment key={index}>{index > 0 && <wbr />}{word}</Fragment>
      ))}
    </span>
  );
}

function RichSendAction({ node, text, issue, receiptKey, ready }: {
  node: RichNode; text?: string; issue?: RichSendIssue; receiptKey: string; ready: boolean;
}) {
  const { t } = useI18n();
  const send = useRichAnswerHost().send;
  const choice = useContext(SendChoiceGroup);
  const previewId = useId();
  const feedbackId = useId();
  const status = useSyncExternalStore(richAnswerSubmissions.subscribe, () => richAnswerSubmissions.status(receiptKey, text));
  const disabled = !ready || !send || !text || status === 'sending' || status === 'sent';
  const preview = text && <RichSendPreview text={text} id={previewId} />;
  const label = richString(node, 'label', richString(node, 'text')) || t('richAnswer.send');
  const feedback = status === 'sending' ? t('richAnswer.sending') : status === 'sent' ? t('richAnswer.sent') : '';
  const messages = (
    <>
      {ready && send && issue && (
        <p className="rich-answer-caption" role="status">
          {t(ISSUE_KEYS[issue], { limit: RICH_EXPRESSION_ARGUMENT_LIMIT })}
        </p>
      )}
      {status === 'failed' && <p className="rich-answer-caption" role="alert">{t('richAnswer.sendFailed')}</p>}
    </>
  );
  return (
    <div className="rich-answer-layout rich-answer-stack rich-answer-send" data-choice={choice || undefined}>
      {!choice && preview}
      <RichButton
        className="rich-answer-button"
        busy={!choice && status === 'sending'}
        aria-busy={status === 'sending' || undefined}
        aria-describedby={choice ? (text ? `${previewId} ${feedbackId}` : feedbackId) : undefined}
        disabled={disabled}
        onClick={() => {
          if (disabled || !text || !send) return;
          adoptRichAnswerReceipt(receiptKey);
          void richAnswerSubmissions.submit(receiptKey, text, (value) => send(value, receiptKey));
        }}
      >
        {choice ? <ChoiceLabel text={label} /> : feedback || label}
        {choice && (status === 'sent'
          ? <Check size={14} aria-hidden="true" />
          : status === 'sending'
            ? <Clock size={14} aria-hidden="true" />
            : <CornerDownLeft size={14} aria-hidden="true" />)}
      </RichButton>
      {choice && <span id={feedbackId} className="rich-answer-sr-only" role="status">{feedback}</span>}
      {choice ? <div className="rich-answer-choice-details">{preview}{messages}</div> : messages}
    </div>
  );
}

/** Site video loads its player only after a click; the original link is always offered. */
function RichSiteVideo({ video, title }: { video: NonNullable<ReturnType<typeof youtubeVideo>>; title: string }) {
  const { t } = useI18n();
  const [active, setActive] = useState(false);
  return (
    <div className="rich-answer-site-video">
      {active ? (
        <iframe
          src={video.embed}
          title={title}
          allow="encrypted-media; picture-in-picture; fullscreen"
          allowFullScreen
          referrerPolicy="strict-origin-when-cross-origin"
        />
      ) : (
        <button type="button" className="rich-answer-site-video-poster" onClick={() => setActive(true)} aria-label={t('richAnswer.playVideo')} title={t('richAnswer.playVideo')}>
          <img src={video.poster} alt={title} loading="lazy" referrerPolicy="no-referrer" />
          <span className="rich-answer-site-video-play" aria-hidden="true"><Play size={18} /></span>
        </button>
      )}
      <a href={video.watch} target="_blank" rel="noreferrer noopener" className="rich-answer-link rich-answer-caption">
        {t('richAnswer.openVideoSource')}
      </a>
    </div>
  );
}

/** Video and audio: web files play in place, files on the device play once fetched on a click. */
function RichPlayableMedia({ kind, src, alt, mediaContext }: {
  kind: 'video' | 'audio'; src: string; alt: string; mediaContext?: MarkdownMediaContext;
}) {
  const site = kind === 'video' ? youtubeVideo(src) : null;
  if (site) return <RichSiteVideo key={site.embed} video={site} title={alt || 'YouTube'} />;
  const resolved = resolveDesktopMediaTarget(src, mediaContext, { kindHint: 'file' });
  if (resolved.kind === 'external-link' && /^https?:\/\//i.test(resolved.url)) {
    return kind === 'audio'
      ? <audio controls preload="none" src={resolved.url} aria-label={alt || undefined} />
      // Nothing is requested from the file's host until the viewer presses play.
      : <video controls playsInline preload="none" src={resolved.url} aria-label={alt || undefined} />;
  }
  if ((resolved.kind === 'desktop-file' || resolved.kind === 'desktop-image') && mediaContext?.executorId) {
    return (
      <RichDeviceMedia
        key={resolved.fetchUrl}
        kind={kind}
        executorId={mediaContext.executorId}
        executorOnline={mediaContext.executorOnline}
        fetchUrl={resolved.fetchUrl}
        fileName={resolved.fileName}
        label={alt || resolved.fileName}
        visible={mediaContext.visible}
        cacheVersion={mediaContext.cacheScope}
      />
    );
  }
  return null;
}

function openExternal(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** Style keys that say how a part sits in its parent, as opposed to how it looks inside. */
const PLACEMENT_KEYS = ['width', 'minWidth', 'maxWidth', 'flexGrow', 'flexShrink', 'marginTop', 'marginBottom'];

/** The answer's own style for a node, as CSS: sizes capped to the column, plus the variables
 * the stylesheet reads for the text inside compound parts. */
function visualStyle(node: RichNode): CSSProperties {
  const visual = richVisualStyle(node, palette);
  if (!Object.keys(visual).length) return {};
  const media = ['image', 'video', 'audio'].includes(node.kind);
  const box = { ...visual };
  if (media) for (const key of ['height', 'minHeight', 'maxHeight']) delete box[key];
  // The same answer is read on phones: fixed widths never exceed the available width.
  if (typeof box.width === 'number' && box.maxWidth === undefined) box.maxWidth = '100%';
  if (typeof box.maxWidth === 'number') box.maxWidth = `min(${box.maxWidth}px, 100%)`;
  if (typeof box.minWidth === 'number') box.minWidth = `min(${box.minWidth}px, 100%)`;
  const variables: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(visual))
    variables[`--rich-${key}`] =
      typeof value === 'number' &&
      !['fontWeight', 'opacity', 'flexGrow', 'flexShrink'].includes(key) &&
      !(key === 'lineHeight' && value <= 4)
        ? `${value}px`
        : value;
  return {
    ...box,
    lineHeight:
      typeof visual.lineHeight === 'number' && visual.lineHeight > 4
        ? `${visual.lineHeight}px`
        : visual.lineHeight,
    ...variables,
  } as CSSProperties;
}

function splitPlacement(style: CSSProperties): { placement: CSSProperties; appearance: CSSProperties } {
  const placement: Record<string, unknown> = {};
  const appearance: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(style)) (PLACEMENT_KEYS.includes(key) ? placement : appearance)[key] = value;
  return { placement: placement as CSSProperties, appearance: appearance as CSSProperties };
}

function narrowWrappedMinHeight(node: RichNode, visibleCount: number): number | undefined {
  if (node.kind !== 'row' && node.kind !== 'grid') return undefined;
  if (richString(node, 'layout') === 'aside') return undefined;
  const visual = richVisualStyle(node, palette);
  if (
    visual.flexDirection === 'column' ||
    visual.flexDirection === 'column-reverse' ||
    visual.flexWrap === 'nowrap'
  ) {
    return undefined;
  }
  const height = visual.height;
  const minHeight = visual.minHeight ?? 0;
  const maxHeight = visual.maxHeight ?? Infinity;
  if (
    typeof height !== 'number' ||
    height <= 0 ||
    typeof minHeight !== 'number' ||
    typeof maxHeight !== 'number' ||
    Math.max(height, minHeight) > maxHeight
  ) {
    return undefined;
  }
  const weights = Array.isArray(node.props.weights)
    ? node.props.weights.filter((v): v is number => typeof v === 'number' && v > 0)
    : [];
  const isGrid = node.kind === 'grid' || weights.length > 0;
  const wideColumns = isGrid
    ? Math.max(1, Math.round(weights.length || richNumber(node, 'columns', 2)))
    : Math.max(1, visibleCount);
  const narrowColumns = isGrid
    ? Math.max(1, Math.round(richNumber(node, 'mobileColumns', 1)))
    : 1;
  const addsRows = Math.ceil(visibleCount / narrowColumns) > Math.ceil(visibleCount / wideColumns);
  return addsRows ? Math.max(height, minHeight) : undefined;
}

function resolveRenderedVisualStyle(
  node: RichNode,
  content: ReactNode,
  values: RichValues,
): CSSProperties {
  const base = visualStyle(node);
  const width = typeof values.$width === 'number' ? values.$width : undefined;
  if (width === undefined || width <= 0 || width > 600 || !isValidElement(content)) {
    return base;
  }
  const props = content.props as {
    'data-narrow-auto-height'?: string;
    style?: Record<string, unknown>;
  };
  if (props['data-narrow-auto-height'] === undefined) return base;
  const rawMin = props.style?.['--rich-narrow-min-height'];
  if (typeof rawMin !== 'string' || !rawMin) return base;
  return {
    ...base,
    height: 'auto',
    minHeight: rawMin,
  };
}

function withStyle(result: ReactNode, style: CSSProperties): ReactNode {
  if (!isValidElement(result) || !Object.keys(style).length) return result;
  const element = result as ReactElement<{ style?: CSSProperties }>;
  return cloneElement(element, { style: { ...element.props.style, ...style } });
}

/** Component identities and viewer input survive content patches; no generated HTML executes. */
export function RichAnswer({ source, complete, stateKey, mediaContext }: {
  source: string;
  complete: boolean;
  /** Message and fragment identity inside the thread; the host adds account, device and thread. */
  stateKey: string;
  mediaContext?: MarkdownMediaContext;
}) {
  const scope = useRichAnswerHost().stateScope;
  const key = `${scope}:${stateKey}`;
  return <RichAnswerDocument key={key} source={source} complete={complete} stateKey={key} mediaContext={mediaContext} />;
}

function resolveSafeNaraRichHref(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const safe = richSafeUrl(value);
  if (safe) return safe;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (isHashOnlyHref(trimmed)) return trimmed;
  return resolveInternalNaraLink(trimmed) ? trimmed : undefined;
}

function RichAnswerDocument({ source, complete, stateKey, mediaContext }: {
  source: string;
  complete: boolean;
  stateKey: string;
  mediaContext?: MarkdownMediaContext;
}) {
  const { t } = useI18n();
  const navigateInternal = useInternalLinkNavigator();
  const navigateHash = useHashLinkNavigator();
  const openUrl = (url: string) => {
    const internalTarget = resolveInternalNaraLink(url);
    if (internalTarget) {
      if (!internalTarget.requiresReload && navigateInternal) {
        navigateInternal(internalTarget);
      } else if (typeof window !== 'undefined') {
        window.location.assign(internalTarget.href);
      }
      return;
    }
    if (isHashOnlyHref(url) && typeof window !== 'undefined') {
      const trimmedHash = url.trim();
      if (trimmedHash.startsWith('#msg=')) {
        if (navigateHash) {
          navigateHash(trimmedHash);
        } else if (window.location.hash === trimmedHash) {
          window.dispatchEvent(new Event(NARA_HASH_ANCHOR_JUMP_EVENT));
        } else {
          window.location.hash = trimmedHash;
        }
      } else {
        window.location.hash = trimmedHash;
      }
      return;
    }
    openExternal(url);
  };
  const parser = useRef<RichAnswerStream | null>(null);
  parser.current ??= new RichAnswerStream();
  const stream = parser.current;
  const doc = useMemo(() => stream.update(source, complete), [stream, source, complete]);
  const edited = useSyncExternalStore(richAnswerMemory.subscribe, () => richAnswerMemory.get(stateKey));
  useEffect(() => {
    void richAnswerMemory.load();
    const save = () => richAnswerMemory.flushSync();
    window.addEventListener('pagehide', save);
    return () => {
      window.removeEventListener('pagehide', save);
      void richAnswerMemory.flush();
    };
  }, []);
  const mayReadWidth = useMemo(() => source.includes(RICH_WIDTH) || source.includes('\\u'), [source]);
  const [answerWidth, measureAnswer] = useAnswerWidth();
  const rootValues = richResolvedValues(doc, mayReadWidth ? richWithWidth(edited, answerWidth) : edited);
  const change = (key: string, v: RichData) => richAnswerMemory.set(stateKey, { [key]: v });
  // Layout props may depend on $width; a node the answer hides at this width is left out.
  const nodeAt = (id: string, values: RichValues): RichNode | undefined => {
    const found = doc.nodes.get(id);
    return found && richLaidOut(found, values);
  };
  const awaited = richAwaitedResults(doc, rootValues);
  const apply = (node: RichNode, values: RichValues) => richAnswerMemory.set(stateKey, richAction(node, values));
  const ready = complete && !doc.issues;
  const markdown = (text: string) => <MarkdownProse text={text} mediaContext={mediaContext} svgPreview={false} />;
  const render = (id: string, values: RichValues = rootValues, path = ''): ReactNode => {
    const node = nodeAt(id, values);
    if (!node || richHidden(node)) return null;
    const content = renderContent(id, values, path);
    if (node.kind === 'diagram') return content;
    const style = resolveRenderedVisualStyle(node, content, values);
    if (node.props.expand !== true || !isValidElement(content)) {
      return withStyle(content, style);
    }
    const { placement, appearance } = splitPlacement(style);
    return (
      <RichExpandable
        label={richString(node, 'label')}
        style={placement}
        body={(width) => {
          const wide = richWithWidth(values, width);
          const widened = nodeAt(id, wide) ?? node;
          const widenedContent = renderContent(id, wide, path);
          return withStyle(widenedContent, resolveRenderedVisualStyle(widened, widenedContent, wide));
        }}
      >
        {withStyle(content, appearance)}
      </RichExpandable>
    );
  };
  const renderContent = (id: string, values: RichValues, path: string): ReactNode => {
    const found = nodeAt(id, values);
    if (!found || richHidden(found)) return null;
    // Hidden children give up their column, tab and width ratio.
    const node = SHOWN_LAYOUT_KINDS.has(found.kind)
      ? richShownLayout(found, (child) => {
          const shown = nodeAt(child, values);
          return !!shown && richHidden(shown);
        })
      : found;
    const imageSource = node.kind === 'image' ? richString(node, 'src').trim() : '';
    if (isInvalidRichImageSource(imageSource)) {
      const message = t('richAnswer.requestImageAgainMessage', {
        name: JSON.stringify(richString(node, 'alt', id)),
        source: JSON.stringify(imageSource),
      });
      return (
        <div data-rich-node={id} className="rich-answer-layout rich-answer-stack" style={{ overflowWrap: 'anywhere' }}>
          <p className="rich-answer-caption" role="status">{complete ? t('richAnswer.invalidImageReference') : '…'}</p>
          {complete && (
            <RichSendAction
              node={{ ...node, kind: 'button', props: { label: t('richAnswer.requestImageAgain') } }}
              text={message.length <= 16_000 ? message : undefined}
              receiptKey={`${stateKey}:invalid-image:${id}`}
              ready
            />
          )}
          {richString(node, 'caption') && <p className="rich-answer-caption">{richString(node, 'caption')}</p>}
        </div>
      );
    }
    // Parts showing a plugin result appear once the viewer has run its call.
    if (richReadsAwaited(node, awaited)) return null;
    if (richCalculationUnavailable(node, values))
      return (
        <p className="rich-answer-caption" role="status">
          {complete ? t('richAnswer.calculationUnavailable') : '…'}
        </p>
      );
    const bind = richString(node, 'bind', id);
    const label = richString(node, 'label');
    // Built only by the kinds that show their children as-is: tabs and repeats draw them in
    // their own way, and drawing them here as well would double the work at every nesting level.
    const children = () => node.children.map((child) => <Fragment key={child}>{render(child, values, path)}</Fragment>);
    if (node.kind === 'image' || node.kind === 'video' || node.kind === 'audio') {
      // A source read from data (e.g. a plugin's processed image) renders once it resolves.
      const dynamic = node.props.src !== null && typeof node.props.src === 'object';
      const src = dynamic ? richMediaSource(node, values) : richMediaSource(node);
      if (!src) return null;
      const shown = dynamic ? { ...node, props: { ...node.props, src } } : node;
      return (
        <div className="rich-answer-content rich-answer-media">
          {node.kind === 'image'
            ? markdown(richMarkdown(shown) ?? '')
            : <RichPlayableMedia kind={node.kind} src={src} alt={richString(node, 'alt')} mediaContext={mediaContext} />}
          {richString(node, 'caption') && <div className="rich-answer-caption">{richString(node, 'caption')}</div>}
        </div>
      );
    }
    if (node.kind === 'diagram') {
      const text = richString(node, 'text');
      const caption = richString(node, 'caption');
      const nodeStyle = visualStyle(node);
      const expandFallback =
        node.props.expand === true
          ? {
              label: richString(node, 'label'),
              ...splitPlacement(nodeStyle),
            }
          : undefined;
      return (
        <RichDiagram
          nodeId={id}
          text={text}
          caption={caption || undefined}
          style={Object.keys(nodeStyle).length ? nodeStyle : undefined}
          expandFallback={expandFallback}
          visible={mediaContext?.visible !== false}
        />
      );
    }
    if (node.kind === 'math') {
      const text = richString(node, 'text');
      return (
        <div data-rich-node={id} className="rich-answer-content">
          <RichMath text={text} />
          {richString(node, 'caption') && <div className="rich-answer-caption">{richString(node, 'caption')}</div>}
        </div>
      );
    }
    const md = richMarkdown(node);
    if (md !== null)
      return (
        <div data-rich-node={id} className="rich-answer-content">
          {markdown(md)}
          {richString(node, 'caption') && <div className="rich-answer-caption">{richString(node, 'caption')}</div>}
        </div>
      );
    switch (node.kind) {
      case 'svg':
        return <RichVectorSvg node={node} label={label || richString(node, 'alt')} />;
      case 'heading':
        return <h3 className="rich-answer-heading">{richLabel(node, values)}</h3>;
      case 'text':
        return <p className="rich-answer-text">{richLabel(node, values)}</p>;
      case 'icon': {
        const name = richString(node, 'name');
        const Icon = Object.prototype.hasOwnProperty.call(answerIcons, name)
          ? answerIcons[name as keyof typeof answerIcons]
          : Info;
        return (
          <div className="rich-answer-icon-row">
            <Icon size={richNumber(node, 'size', 20)} strokeWidth={richNumber(node, 'strokeWidth', 1.75)} aria-hidden="true" />
            <div>
              <strong>{label || name}</strong>
              {richString(node, 'text') && <p className="rich-answer-text">{richString(node, 'text')}</p>}
            </div>
          </div>
        );
      }
      case 'divider':
        return <hr className="rich-answer-divider" />;
      case 'stack':
      case 'row':
      case 'grid':
      case 'group': {
        const visibleChildren =
          node.kind === 'row' || node.kind === 'grid'
            ? node.children.flatMap((child) => {
                const item = nodeAt(child, values);
                return item && !richReadsAwaited(item, awaited) ? [item] : [];
              })
            : [];
        const choices = visibleChildren.length > 1 && visibleChildren.every((item) =>
          item.kind === 'button' && 'send' in item.props && !('open' in item.props || 'call' in item.props));
        const wrappedMinHeight = narrowWrappedMinHeight(node, visibleChildren.length);
        return (
          <div
            data-rich-node={id}
            data-choice-layout={choices ? (node.props.weights || node.props.layout === 'aside' ? 'fixed' : 'flow') : undefined}
            data-narrow-auto-height={wrappedMinHeight !== undefined ? '' : undefined}
            className={`rich-answer-layout rich-answer-${node.kind}${Array.isArray(node.props.weights) ? ' rich-answer-grid' : ''}${richString(node, 'layout') === 'aside' ? ' rich-answer-aside' : ''}`}
            style={
              {
                '--rich-mobile-columns': richNumber(node, 'mobileColumns', 1),
                '--rich-ratio': Array.isArray(node.props.weights)
                  ? node.props.weights
                      .filter((v) => typeof v === 'number' && v > 0)
                      .map((v) => `minmax(0, ${v}fr)`)
                      .join(' ')
                  : undefined,
                '--rich-columns': Math.round(Math.max(1, richNumber(node, 'columns', 2))),
                ...(wrappedMinHeight !== undefined
                  ? { '--rich-narrow-min-height': `${wrappedMinHeight}px` }
                  : {}),
              } as CSSProperties
            }
          >
            <SendChoiceGroup.Provider value={choices}>{children()}</SendChoiceGroup.Provider>
          </div>
        );
      }
      case 'stat':
        return (
          <div className="rich-answer-stat">
            <div className="rich-answer-caption">{label}</div>
            <output>{richLabel(node, values)}</output>
          </div>
        );
      case 'range': {
        const range = richRange(node, values[bind]);
        return (
          <div className="rich-answer-control">
            <div className="rich-answer-control-label">
              <span>{label}</span>
              <output>
                {range.value}
                {richString(node, 'suffix')}
              </output>
            </div>
            <input
              type="range"
              className="rich-answer-range"
              aria-label={label}
              min={range.min}
              max={range.max}
              step={range.step}
              value={range.value}
              onChange={(event) => change(bind, Number(event.target.value))}
            />
          </div>
        );
      }
      case 'input': {
        const type = richString(node, 'type');
        const current = richDisplayValue(values[bind]);
        return (
          <label className="rich-answer-control">
            {label}
            {type === 'textarea' ? (
              <textarea
                className="rich-answer-input"
                aria-label={label}
                value={current}
                placeholder={richString(node, 'placeholder')}
                maxLength={4096}
                rows={3}
                onChange={(event) => change(bind, event.target.value)}
              />
            ) : (
              <input
                className="rich-answer-input"
                aria-label={label}
                type={type === 'number' || type === 'date' ? type : 'text'}
                value={current}
                placeholder={richString(node, 'placeholder')}
                maxLength={4096}
                onChange={(event) => change(bind, type === 'number' ? richNumberInput(event.target.value) : event.target.value)}
              />
            )}
          </label>
        );
      }
      case 'check':
        return (
          <label className="rich-answer-check">
            <input type="checkbox" checked={Boolean(values[bind])} onChange={(event) => change(bind, event.target.checked)} />
            <span>{label || richString(node, 'text')}</span>
          </label>
        );
      case 'select':
        return (
          <label className="rich-answer-control">
            {label}
            <select className="rich-answer-select" value={String(values[bind] ?? '')} onChange={(event) => change(bind, event.target.value)}>
              {/* An "" option (e.g. "All" for a filter) is a real choice, so no placeholder then. */}
              {!richOptions(node).some((option) => option.value === '') && (
                <option value="" disabled>
                  {richString(node, 'placeholder', label)}
                </option>
              )}
              {richOptions(node).map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        );
      case 'button':
        if (Object.prototype.hasOwnProperty.call(node.props, 'open')) {
          const url =
            richOpenTarget(node, values) ??
            (node.props.open !== undefined
              ? resolveSafeNaraRichHref(richEvaluate(node.props.open, values))
              : undefined);
          const isInternal = url ? isHashOnlyHref(url) || resolveInternalNaraLink(url) !== null : false;
          return (
            <RichButton quiet className="rich-answer-button" disabled={!url} title={url} onClick={() => { if (url) openUrl(url); }}>
              <span className="rich-answer-button-label">{label || richString(node, 'text')}</span>
              {!isInternal && <ExternalLink size={14} aria-hidden="true" />}
            </RichButton>
          );
        }
        if (Object.prototype.hasOwnProperty.call(node.props, 'call'))
          return <RichCallAction node={node} {...richCallPreview(node, values)} stateKey={stateKey} receiptKey={`${stateKey}:call:${id}${path}`} ready={ready} />;
        if (Object.prototype.hasOwnProperty.call(node.props, 'send'))
          return <RichSendAction node={node} {...richSendPreview(node, values)} receiptKey={`${stateKey}:sent:${id}${path}`} ready={ready} />;
        return (
          <RichButton quiet className="rich-answer-button" onClick={() => apply(node, values)}>
            {label || richString(node, 'text')}
          </RichButton>
        );
      case 'form':
        if (Object.prototype.hasOwnProperty.call(node.props, 'call'))
          return <div className="rich-answer-layout rich-answer-stack">{children()}<RichCallAction node={node} {...richCallPreview(node, values)} stateKey={stateKey} receiptKey={`${stateKey}:call:${id}${path}`} ready={ready} /></div>;
        if (Object.prototype.hasOwnProperty.call(node.props, 'send'))
          return <div className="rich-answer-layout rich-answer-stack">{children()}<RichSendAction node={node} {...richSendPreview(node, values)} receiptKey={`${stateKey}:sent:${id}${path}`} ready={ready} /></div>;
        return (
          <form
            className="rich-answer-layout rich-answer-stack"
            onSubmit={(event) => {
              event.preventDefault();
              apply(node, values);
            }}
          >
            {children()}
            {label && <RichButton type="submit" className="rich-answer-button">{label}</RichButton>}
          </form>
        );
      case 'details':
        return (
          <details
            open={Boolean(values[bind])}
            onToggle={(event) => {
              if (Boolean(values[bind]) !== event.currentTarget.open) change(bind, event.currentTarget.open);
            }}
          >
            <summary>{label}</summary>
            <div className="rich-answer-layout rich-answer-stack">{children()}</div>
          </details>
        );
      case 'tabs': {
        const selected = node.children.includes(String(values[bind])) ? String(values[bind]) : node.children[0];
        return (
          <div>
            <div className="rich-answer-tabs" role="tablist" aria-label={label}>
              {node.children.map((child) => (
                <RichButton key={child} quiet className="rich-answer-button" role="tab" aria-selected={selected === child} onClick={() => change(bind, child)}>
                  {richString(doc.nodes.get(child)!, 'label', child)}
                </RichButton>
              ))}
            </div>
            {node.children.map((child) => (
              <div key={child} role="tabpanel" hidden={selected !== child}>
                {render(child, values, path)}
              </div>
            ))}
          </div>
        );
      }
      case 'repeat': {
        const { items, as } = richRepeat(node, values);
        if (!items.length) return label ? <p className="rich-answer-caption">{richString(node, 'empty') || label}</p> : null;
        return (
          <div data-rich-node={id} className="rich-answer-layout rich-answer-stack rich-answer-repeat">
            {label && <div className="rich-answer-caption">{label}</div>}
            {items.map((item, index) => {
              const scope = richRepeatScope(values, as, item, index, items.length);
              return (
                <div key={index} className="rich-answer-layout rich-answer-stack rich-answer-repeat-item">
                  {node.children.map((child) => <Fragment key={child}>{render(child, scope, `${path}#${index}`)}</Fragment>)}
                </div>
              );
            })}
          </div>
        );
      }
      case 'annotate':
        // The shell is what carries the node's own style; the canvas itself takes none.
        return (
          <div data-rich-node={id} className="rich-answer-content">
            <RichAnnotate node={node} src={richMediaSource(node, values)} value={values[bind]} mediaContext={mediaContext}
              onChange={(marks) => change(bind, richMarksValue(marks))} />
          </div>
        );
      case 'badge':
        return <span className="nara-badge rich-answer-badge">{richLabel(node, values)}</span>;
      case 'steps': {
        const steps = richSteps(node, values);
        return (
          <figure className="rich-answer-steps-figure">
            {label && <figcaption>{label}</figcaption>}
            <ol className="rich-answer-steps" data-direction={richString(node, 'direction') === 'row' ? 'row' : undefined}>
              {steps.map((step, index) => (
                <li key={index} data-status={step.status} aria-current={step.status === 'current' ? 'step' : undefined}>
                  <span className="rich-answer-step-mark">{STEP_ICONS[step.status]}</span>
                  <div className="rich-answer-step-body">
                    <span className="rich-answer-step-label">
                      {step.label}
                      <span className="rich-answer-sr-only">{`, ${t(STEP_LABEL_KEYS[step.status])}`}</span>
                    </span>
                    {step.detail && <span className="rich-answer-caption">{step.detail}</span>}
                  </div>
                </li>
              ))}
            </ol>
          </figure>
        );
      }
      case 'table': {
        const columns = richTableColumns(node);
        const rows = richTableRows(node, values);
        const editable = typeof node.props.bind === 'string';
        const computed = new Set(columns.filter((column) => column.value !== undefined).map((column) => column.key));
        // Numbers align right only where they are read; an input fills its cell, so its header starts left.
        const numeric = new Set(columns.filter((column) => !(editable && column.input) &&
          rows.length > 0 && rows.every((row) => typeof cellOf(row, column.key) === 'number' || cellOf(row, column.key) === undefined)).map((column) => column.key));
        // Edits keep the rows the viewer typed; calculated columns are always recomputed.
        const raw = () => rows.map((row) => Object.fromEntries(Object.entries(row as Record<string, RichData>).filter(([key]) => !computed.has(key))));
        const setCell = (index: number, key: string, v: RichData) =>
          change(bind, raw().map((row, i) => (i === index ? { ...row, [key]: v } : row)));
        return (
          <div className="rich-answer-table-block">
            {label && <div className="rich-answer-caption">{label}</div>}
            <table className="rich-answer-table" data-editable={editable || undefined}>
              <thead>
                <tr>
                  {columns.map((column) => <th key={column.key} data-numeric={numeric.has(column.key) || undefined} scope="col">{column.label}</th>)}
                  {editable && <th aria-hidden="true" />}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr key={index}>
                    {columns.map((column) => {
                      const cell = cellOf(row, column.key);
                      const input = editable && column.input && !computed.has(column.key);
                      const href = !input && column.link ? resolveSafeNaraRichHref(cellOf(row, column.link)) : undefined;
                      return (
                        <td key={column.key} data-label={column.label} data-numeric={numeric.has(column.key) || undefined}>
                          {!input ? (href
                            ? <NaraLink href={href} className="rich-answer-link">{richDisplay(cell) || href}</NaraLink>
                            : richDisplay(cell)) : column.input === 'select' ? (
                            <select className="rich-answer-select" aria-label={column.label} value={richDisplayValue(cell)}
                              onChange={(event) => setCell(index, column.key, event.target.value)}>
                              <option value="" disabled>{column.label}</option>
                              {column.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                            </select>
                          ) : (
                            <input className="rich-answer-input is-compact" aria-label={column.label}
                              type={column.input === 'number' || column.input === 'date' ? column.input : 'text'}
                              value={richDisplayValue(cell)} maxLength={1024}
                              onChange={(event) => setCell(index, column.key, column.input === 'number' ? richNumberInput(event.target.value) : event.target.value)} />
                          )}
                        </td>
                      );
                    })}
                    {editable && (
                      <td className="rich-answer-table-action">
                        <RichButton quiet className="is-icon" aria-label={t('richAnswer.removeRow')} title={t('richAnswer.removeRow')}
                          onClick={() => change(bind, raw().filter((_, i) => i !== index))}>
                          <X size={14} aria-hidden="true" />
                        </RichButton>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
            {editable && rows.length < 200 && (
              <RichButton quiet className="rich-answer-button rich-answer-table-add" onClick={() => change(bind, [...raw(), {}])}>
                <Plus size={14} aria-hidden="true" />
                <span className="rich-answer-button-label">{richString(node, 'addLabel') || t('richAnswer.addRow')}</span>
              </RichButton>
            )}
          </div>
        );
      }
      case 'chart': {
        const data = richChart(node, values);
        const min = Math.min(0, ...data.map((item) => item.value));
        const max = Math.max(0, ...data.map((item) => item.value));
        const span = max - min || 1;
        const line = richString(node, 'variant') === 'line';
        return (
          <figure className="rich-answer-chart">
            <figcaption>{label}</figcaption>
            {line ? (
              <AnswerLineChart data={data} label={label} node={node} color={richColor(node.props.color, palette)} />
            ) : (
              <dl>
                {data.map((item, i) => (
                  <div key={i}>
                    <div className="rich-answer-control-label">
                      <dt>{item.label}</dt>
                      <dd>{item.value}</dd>
                    </div>
                    <div className="rich-answer-track">
                      <div
                        style={{
                          backgroundColor:
                            richColor((node.props.colors as unknown[])?.[i], palette) ??
                            richColor(node.props.color, palette),
                          marginLeft: `${((Math.min(0, item.value) - min) / span) * 100}%`,
                          width: `${(Math.abs(item.value) / span) * 100}%`,
                        }}
                      />
                    </div>
                  </div>
                ))}
              </dl>
            )}
          </figure>
        );
      }
      default:
        // A component this renderer has not caught up with yet is reported, never shown as source.
        return <p className="rich-answer-caption" role="status">{complete ? t('richAnswer.incomplete') : '…'}</p>;
    }
  };
  return (
    <div ref={mayReadWidth ? measureAnswer : undefined} className="rich-answer" data-rich-answer>
      {doc.roots.map((id) => (
        <Fragment key={id}>{render(id)}</Fragment>
      ))}
      {doc.issues > 0 && (
        <div className="rich-answer-caption" role="status">
          {t('richAnswer.incomplete')}
          {doc.rejectedLines.map(({ line, seq, id, reason, field }, index) => (
            <div key={index}>
              {[
                t('richAnswer.rejection.line', { line }),
                seq !== undefined && `seq=${seq}`,
                id && `id=${id}`,
                t(REJECTION_REASON_KEYS[reason], { field }),
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          ))}
          {doc.rejectedCount > doc.rejectedLines.length && (
            <div>{t('richAnswer.rejection.more', { count: doc.rejectedCount - doc.rejectedLines.length })}</div>
          )}
        </div>
      )}
    </div>
  );
}

function AnswerLineChart({ data, label, node, color = 'currentColor' }: {
  data: { label: string; value: number }[];
  label: string;
  node: RichNode;
  color?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(480);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    return observeSizeEachFrame(element, (entry) => setWidth(entry?.contentRect.width ?? element.clientWidth));
  }, []);
  const plot = richLinePlot(data, width, node.props);
  return (
    <div ref={ref}>
      <svg
        role="img"
        aria-label={`${label}. ${data.map((item) => `${item.label}: ${item.value}`).join(', ')}`}
        viewBox={`0 0 ${plot.width} ${plot.height}`}
        style={{ height: plot.height, maxHeight: 'none' }}
      >
        {plot.ticks.map((tick) => (
          <Fragment key={tick.value}>
            {node.props.showGrid !== false && (
              <line x1={plot.left} x2={plot.width - plot.right} y1={tick.y} y2={tick.y} className="rich-answer-chart-guide" />
            )}
            <text x={plot.left - 6} y={tick.y + 4} textAnchor="end" className="rich-answer-chart-axis">
              {tick.label}
            </text>
          </Fragment>
        ))}
        <polyline
          style={{ fill: 'none', stroke: color }}
          strokeWidth={richNumber(node, 'strokeWidth', 2)}
          points={plot.points.map((p) => `${p.x},${p.y}`).join(' ')}
        />
        {plot.labels.map((tick, i) => (
          <text key={`label-${i}`} x={tick.x} y={plot.labelY} textAnchor="middle" className="rich-answer-chart-axis">
            {tick.label}
          </text>
        ))}
        {plot.points.map((p, i) => (
          <Fragment key={i}>
            {node.props.showPoints !== false && (
              <circle cx={p.x} cy={p.y} r={richNumber(node, 'pointRadius', 3)} style={{ fill: color }} />
            )}
            {plot.showValues && (
              <text x={p.x} y={p.y - 10} textAnchor="middle" className="rich-answer-chart-value">
                {p.value}
              </text>
            )}
          </Fragment>
        ))}
      </svg>
    </div>
  );
}

function cellOf(row: RichData, key: string): RichData | undefined {
  return row && typeof row === 'object' && !Array.isArray(row) && Object.prototype.hasOwnProperty.call(row, key)
    ? (row as Record<string, RichData>)[key] : undefined;
}

/** Controls show scalars as typed; lists and objects are data, not field text. */
function richDisplayValue(v: RichData | undefined): string {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
}
