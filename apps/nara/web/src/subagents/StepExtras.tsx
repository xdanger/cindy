import { useContext, useState } from 'react';
import { ArrowUpRight, RotateCw } from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { MessageToolsContext } from '../messageTools/messageTools';
import type { ActivityStep } from '../transcriptModel';
import { SubagentStatusDot } from './SubagentStatusDot';
import { subagentTab } from './subagentModel';
import { useSubagentRunFor } from './useSubagentRuns';

function SubagentLink({ threadId, toolUseId }: { threadId: string; toolUseId: string }) {
  const { t } = useI18n();
  const { online, openTab } = useContext(MessageToolsContext);
  const run = useSubagentRunFor(threadId, toolUseId, online);
  if (!run || !openTab) return null;
  return (
    <button
      type="button"
      className="nara-step-extra nara-m-pop"
      onClick={() => openTab(subagentTab(run))}
    >
      <SubagentStatusDot tone={run.status} />
      <span>{t('subagents.open')}</span>
      <ArrowUpRight size={12} aria-hidden="true" />
    </button>
  );
}

function ImageDeliveryRetry({ threadId, imageId }: { threadId: string; imageId: string }) {
  const { t } = useI18n();
  const { online } = useContext(MessageToolsContext);
  const [state, setState] = useState<'idle' | 'busy' | 'sent' | 'failed'>('idle');
  if (state === 'sent') return null;
  return (
    <button
      type="button"
      className={`nara-step-extra${state === 'busy' ? ' is-busy' : ''}`}
      disabled={!online || state === 'busy'}
      onClick={() => {
        setState('busy');
        api.retryImageDelivery(threadId, imageId).then(
          () => setState('sent'),
          () => setState('failed'),
        );
      }}
    >
      <RotateCw size={12} aria-hidden="true" />
      <span>{t(state === 'failed' ? 'imageRetry.failed' : 'imageRetry.action')}</span>
    </button>
  );
}

export function StepExtras({ step }: { step: ActivityStep }) {
  const { threadId } = useContext(MessageToolsContext);
  if (!threadId) return null;
  if (step.failedImageId) {
    return <ImageDeliveryRetry threadId={threadId} imageId={step.failedImageId} />;
  }
  return step.toolUseId && step.category === 'other' ? (
    <SubagentLink threadId={threadId} toolUseId={step.toolUseId} />
  ) : null;
}
