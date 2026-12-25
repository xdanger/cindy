import type { MessageKey } from './i18n';

export type ListReadState = 'loading' | 'failed' | 'loaded';

export const DEVICE_LIST_EMPTY_KEYS: Readonly<Record<ListReadState, MessageKey>> = {
  loading: 'status.devices.loading',
  failed: 'status.devices.loadFailed',
  loaded: 'status.devices.empty',
};

export const AUTOMATION_LIST_EMPTY_KEYS: Readonly<Record<ListReadState, MessageKey>> = {
  loading: 'automations.loading',
  failed: 'automations.loadFailed',
  loaded: 'automations.empty',
};
