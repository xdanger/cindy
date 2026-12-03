import { Component, useMemo, type ReactNode } from 'react';
import { richAnswerText, splitRichAnswer, type RichPart } from '@cindy/maker-shared/rich-answer';
import { MarkdownProse, type MarkdownMediaContext } from './MarkdownProse';
import { RichAnswer } from './RichAnswer';

// A reply without the fence name cannot hold a component block, so it skips the line scan.
const mayHoldComponents = (text: string): boolean => /cindy-ui/i.test(text);

/** What copy and other text-only surfaces get: components read as text, never as operations. */
export function assistantPlainText(text: string): string {
  return mayHoldComponents(text) ? richAnswerText(text) : text;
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
 * An assistant reply: Markdown, with `cindy-ui` blocks drawn as components. Only assistant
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
  if (!parts.some((part) => part.kind === 'rich')) {
    return <MarkdownProse text={text} mediaContext={mediaContext} />;
  }
  return (
    <ComponentFallback fallback={<MarkdownProse text={richAnswerText(text)} mediaContext={mediaContext} />}>
      <div className="rich-answer-body">
        {parts.map((part) =>
          part.kind === 'rich' ? (
            <RichAnswer
              key={part.key}
              source={part.source}
              complete={part.complete || !streaming}
              stateKey={`${messageKey}:${part.key}`}
              mediaContext={mediaContext}
            />
          ) : part.source.trim() ? (
            <MarkdownProse key={part.key} text={part.source} mediaContext={mediaContext} />
          ) : null,
        )}
      </div>
    </ComponentFallback>
  );
}
