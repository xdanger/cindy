import { Square } from 'lucide-react';
import {
  canStopBotGroupSpeaker,
  type BotGroupRemoteChatData,
  type BotGroupSpeaker,
} from '@cindy/maker-shared/botGroupChat';
import { chatGroupHumanDisplayName } from '@cindy/maker-shared/botGroupPresentation';
import { useI18n } from '../../i18n';
import { BotIdentityAvatar } from '../BuddyAvatar';

function speakerStatusText(
  speaker: BotGroupSpeaker,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (speaker.executionStatus === 'queued') return t('botGroup.status.queued');
  if (speaker.executionStatus === 'needs_input') return t('botGroup.status.waitingInput');
  if (speaker.activity === 'planning') return t('botGroup.status.planning');
  if (speaker.activity === 'step') return t('botGroup.status.working');
  return t('botGroup.status.replyingOne');
}

export function canStopBotGroupRound(group: BotGroupRemoteChatData): boolean {
  if (group.round.status !== 'running' || group.supportsGroupExecution === false) return false;
  if (group.round.canStop === false) return false;
  if (group.round.canStop === true) return true;
  return group.round.speakers.some((speaker) => canStopBotGroupSpeaker(group, speaker));
}

export function BotGroupLiveStrip({
  group,
  executorId,
  hostOnline,
  busyAction,
  onStop,
}: {
  group: BotGroupRemoteChatData;
  executorId: string | null;
  hostOnline: boolean;
  busyAction: string | null;
  onStop: () => void;
}) {
  const { t } = useI18n();
  if (group.round.speakers.length === 0) return null;

  const memberById = new Map(group.members.map((member) => [member.botId, member]));
  const canStop = hostOnline && canStopBotGroupRound(group);
  const allStopping = group.round.speakers.every((speaker) => speaker.stopping === true);

  return (
    <div className="nara-bg-live-strip" role="status" aria-live="polite">
      <div className="nara-bg-live-speakers">
        {group.round.speakers.map((speaker, idx) => {
          const member = memberById.get(speaker.botId);
          const name = (member && chatGroupHumanDisplayName(member)) || speaker.botId;
          return (
            <div key={`${speaker.botId}:${speaker.executionId ?? idx}`} className="nara-bg-speaker-row">
              <BotIdentityAvatar
                identity={{
                  name,
                  avatar: member?.avatar,
                  avatarUrl: member?.avatarUrl,
                  avatarColor: member?.avatarColor,
                  executorId: member?.homeDeviceId || executorId,
                  executorOnline: hostOnline,
                }}
                size={24}
              />
              <span className="nara-bg-speaker-name">{name}</span>
              <span className="nara-bg-live-dot" aria-hidden="true" />
              <span className="nara-bg-speaker-phase">{speakerStatusText(speaker, t)}</span>
            </div>
          );
        })}
        {canStop && (
          <button
            type="button"
            className="nara-bg-btn-quiet nara-bg-btn-xs"
            disabled={busyAction !== null || allStopping}
            onClick={onStop}
            title={t('botGroup.composer.stop')}
          >
            <Square size={10} fill="currentColor" />
            <span>{t('botGroup.composer.stop')}</span>
          </button>
        )}
      </div>
    </div>
  );
}
