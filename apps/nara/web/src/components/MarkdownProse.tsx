import { useState, type ComponentPropsWithoutRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly';
import { Check, Copy } from 'lucide-react';
import { useI18n } from '../i18n';

function CodeBlock({ className, children }: { className?: string; children: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const langMatch = /language-([^\s]+)/.exec(className || '');
  const lang = langMatch?.[1] || 'text';

  const handleCopy = () => {
    void navigator.clipboard?.writeText(children).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="nara-code-block">
      <div className="nara-code-head">
        <span>{lang}</span>
        <button type="button" className="nara-code-copy" onClick={handleCopy}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? t('markdown.copied') : t('markdown.copy')}</span>
        </button>
      </div>
      <div className="nara-code-body">
        <pre>
          <code className={className}>{children}</code>
        </pre>
      </div>
    </div>
  );
}

export function MarkdownProse({ text }: { text: string }) {
  return (
    <div className="nara-prose">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkCjkFriendly]}
        components={{
          pre({ children }) {
            return <>{children}</>;
          },
          code(props: ComponentPropsWithoutRef<'code'>) {
            const { className, children, ...rest } = props;
            const raw = String(children ?? '');
            const isBlock = Boolean(className) || raw.includes('\n');
            if (isBlock) {
              return <CodeBlock className={className}>{raw.replace(/\n$/, '')}</CodeBlock>;
            }
            return (
              <code className={className} {...rest}>
                {children}
              </code>
            );
          },
          table({ children }) {
            return (
              <div className="nara-table-wrap">
                <table>{children}</table>
              </div>
            );
          },
          a({ href, children }) {
            return (
              <a href={href} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
