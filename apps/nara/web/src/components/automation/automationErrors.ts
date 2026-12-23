import {
  ScheduleModelSelectionUnsupportedError,
  SchedulePreRunHookUnsupportedError,
} from '@cindy/maker-shared/schedule-form';
import type { I18nContextValue } from '../../i18n';
import { isUnsupportedChannelError } from '../../net/channelErrors';
import { isStaleRecordError } from '../../scheduleEditing';

export function automationSaveErrorText(
  error: unknown,
  t: I18nContextValue['t'],
  deviceName: string,
): string {
  if (isStaleRecordError(error)) return t('automationEditor.conflict');
  const outdated =
    error instanceof ScheduleModelSelectionUnsupportedError ||
    error instanceof SchedulePreRunHookUnsupportedError ||
    isUnsupportedChannelError(error);
  return outdated
    ? t('automationEditor.needsUpdate', { device: deviceName })
    : t('automationEditor.saveFailed');
}

export function automationActionErrorText(
  error: unknown,
  t: I18nContextValue['t'],
  deviceName?: string,
): string {
  return deviceName && isUnsupportedChannelError(error)
    ? t('automationEditor.needsUpdate', { device: deviceName })
    : t('projects.actionFailed');
}
