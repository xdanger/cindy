import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { useI18n } from '../../i18n';
import { sameToolStepInput } from '../../toolStepInput';
import type { ActivityStep } from '../../transcriptModel';
import { resolveToolStepView, stripAnsi, type ToolStepView } from '../../workspace/toolStepView';
import { ChangeStats, ChangeStatusMark, SplitPath } from './ChangeMarks';
import { DiffLines } from './DiffLines';

export function useToolStepView(step: ActivityStep, enabled: boolean): ToolStepView {
  const { category, toolInput } = step;
  const cacheRef = useRef<{
    category: ActivityStep['category'];
    toolInput: ActivityStep['toolInput'];
    view: ToolStepView;
  } | null>(null);
  return useMemo(() => {
    if (!enabled) return null;
    const cached = cacheRef.current;
    if (cached && cached.category === category && sameToolStepInput(cached.toolInput, toolInput)) {
      return cached.view;
    }
    const view = resolveToolStepView({ category, toolInput });
    cacheRef.current = { category, toolInput, view };
    return view;
  }, [enabled, category, toolInput]);
}

function CopyCommandButton({ command }: { command: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timerRef.current), []);
  const label = copied ? t('thread.sidebar.copied') : t('workspace.tool.copyCommand');
  return (
    <button
      type="button"
      className="nara-icon-btn nara-term-copy"
      title={label}
      aria-label={label}
      onClick={() => {
        navigator.clipboard?.writeText(command).then(
          () => {
            setCopied(true);
            window.clearTimeout(timerRef.current);
            timerRef.current = window.setTimeout(() => setCopied(false), 1500);
          },
          () => undefined,
        );
      }}
    >
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
    </button>
  );
}

export function ToolStepDetail({
  step,
  view,
}: {
  step: ActivityStep;
  view: NonNullable<ToolStepView>;
}) {
  const output = step.outputText ? stripAnsi(step.outputText).trimEnd() : '';
  if (view.kind === 'command') {
    return (
      <div className="nara-term">
        <div className="nara-term-command">
          <span className="nara-term-prompt" title={view.cwd ?? undefined} aria-hidden="true">
            $
          </span>
          <code>{view.command}</code>
          <CopyCommandButton command={view.command} />
        </div>
        {output && (
          <pre className={`nara-term-output${step.isError ? ' is-error' : ''}`} tabIndex={0}>
            {output}
          </pre>
        )}
      </div>
    );
  }
  const single = view.files.length === 1;
  return (
    <div className="nara-tooldiff">
      {view.files.map((file, index) => (
        <div key={`${file.path}:${index}`} className="nara-tooldiff-file">
          {(!single || file.status === 'renamed' || file.status === 'deleted') && (
            <div className="nara-tooldiff-head">
              <ChangeStatusMark status={file.status} />
              <SplitPath
                path={file.movedTo ?? file.path}
                oldPath={file.movedTo ? file.path : null}
              />
              <ChangeStats additions={file.additions} deletions={file.deletions} />
            </div>
          )}
          {file.hunks.length > 0 && (
            <DiffLines
              label={file.path}
              hunks={file.hunks}
              numbered={file.hunks.some((hunk) => hunk.newStart > 0)}
            />
          )}
        </div>
      ))}
      {step.isError && output && (
        <pre className="nara-term-output is-error" tabIndex={0}>
          {output}
        </pre>
      )}
    </div>
  );
}
