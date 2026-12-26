import { Component, Suspense, useMemo, type ReactNode } from 'react';
import { richAnswerText, splitRichAnswer, type RichPart } from '@cindy/maker-shared/rich-answer';
import { lazyPart } from '../lazyView';
import { DraftFrameCard } from './DraftFrameCard';
import { MarkdownProse, type MarkdownMediaContext } from './MarkdownProse';

// Most replies hold no component block, so the component renderer loads as its own chunk the
// first time one does. A chunk that fails to load is handled like a block that fails to draw.
const RichAnswer = lazyPart(
  () => import('./RichAnswer'),
  (mod) => mod.RichAnswer,
);

/** Fetches the component renderer ahead of the first reply that needs it. Never throws. */
export const preloadRichAnswer = RichAnswer.preload;
export const isRichAnswerLoaded = RichAnswer.isLoaded;

// A reply without a fence name cannot hold a component block or a draft, so it skips the line scan.
const mayHoldComponents = (text: string): boolean => /cindy-(?:ui|draft)/i.test(text);

/** What copy and other text-only surfaces get: components read as text, never as operations. */
export function assistantPlainText(text: string): string {
  if (!mayHoldComponents(text)) return text;
  const readable = richAnswerText(text);
  // An excerpt cut to one line reads as an empty draft, since its words follow the fence name.
  if (readable.trim()) return readable;
  return /^\s*(?:`{3,}|~{3,})\s*cindy-draft\s+(.+)$/i.exec(text)?.[1] ?? readable;
}

/** A component block that fails to draw falls back to its readable text for that reply only. */
class ComponentFallback extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/**
 * An assistant reply: Markdown, with `cindy-ui` blocks drawn as components and
 * `cindy-draft` blocks framed as drafts. Only assistant
 * replies go through here; user messages, plans and prompts keep showing such a block as code.
 */
export function AssistantBody({ text, streaming, messageKey, mediaContext }: {
  text: string;
  /** The reply may still grow: an unfinished block keeps waiting for its next line. */
  streaming: boolean;
  /** Stable identity of the message inside its thread, for the viewer's entries. */
  messageKey: string;
  mediaContext?: MarkdownMediaContext;
}) {
  const parts = useMemo<RichPart[]>(() => (mayHoldComponents(text) ? splitRichAnswer(text) : []), [text]);
  if (parts.every((part) => part.kind === 'markdown')) {
    return <MarkdownProse text={text} streaming={streaming} mediaContext={mediaContext} />;
  }
  const body = (
    <div className="rich-answer-body">
      {parts.map((part, index) => {
        if (part.kind === 'rich') {
          return (
            <RichAnswer
              key={part.key}
              source={part.source}
              complete={part.complete || !streaming}
              stateKey={`${messageKey}:${part.key}`}
              mediaContext={mediaContext}
            />
          );
        }
        const prose = part.source.trim() ? (
          <MarkdownProse
            key={part.key}
            text={part.source}
            streaming={streaming && index === parts.length - 1}
            mediaContext={mediaContext}
          />
        ) : null;
        return part.kind === 'draft' ? (
          <DraftFrameCard key={part.key} draft={part.draft} source={part.source}>
            {prose}
          </DraftFrameCard>
        ) : (
          prose
        );
      })}
    </div>
  );
  // The readable text also stands in while the renderer chunk is on its way.
  const readable = <MarkdownProse text={richAnswerText(text)} mediaContext={mediaContext} />;
  return (
    <ComponentFallback fallback={readable}>
      <Suspense fallback={readable}>{body}</Suspense>
    </ComponentFallback>
  );
}
