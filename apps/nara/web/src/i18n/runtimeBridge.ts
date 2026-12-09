/**
 * Lightweight runtime i18n bridge so Nara's persistent Thin Shell (`browserAuth`,
 * `browserController`, `browserRuntime`, `modelPicker`) can translate runtime errors
 * using the active UI bundle's loaded locale catalog without bundling React or `i18n/en.ts`.
 *
 * Keeping React and UI copy out of the Thin Shell ensures UI-only / copy-only / i18n deploys
 * never change `runtimeVersion` and always hot-swap with zero connection drop.
 */
import type { MessageKey } from './en';

export interface RuntimeI18nBridge {
  getActiveLocale(): string;
  translate(locale: string, key: MessageKey, params?: Record<string, string | number>): string;
}

interface BridgeGlobalScope {
  __NARA_I18N_BRIDGE__?: RuntimeI18nBridge;
}

const FALLBACK_RUNTIME_MESSAGES: Partial<Record<MessageKey, string>> = {
  'modelPicker.harness.plugin': 'Plugin',
  'modelPicker.permission.default': 'Default permissions',
  'modelPicker.permission.fullAccess': 'Full access',
  'login.provider.email': 'Email sign-in',
  'login.provider.phone': 'Phone sign-in',
  'login.provider.wechat': 'WeChat',
  'login.errEnterEmail': 'Enter your email address',
  'login.errEnterPhone': 'Enter your phone number',
  'login.errEnterOrg': 'Enter an organization name or domain',
  'login.errBindingRequired':
    'This account is not bound to a Cindy account yet. Complete binding in Cindy Desktop first.',
  'login.errBindTypeRequired': 'Complete {bindType} binding in Cindy Desktop first.',
  'login.errCaptcha':
    'Verification incomplete ({code}). You can also try Google, Apple, or WeChat sign-in above.',
  'login.errSsoNotFound': 'Selected SSO connection was not found ({options}).',
  'login.errSsoTimeout': 'Authorization timed out. Try again.',
  'login.errSsoFailed': 'Authorization failed: {error}',
  'login.errAuthExpired': 'Authorization expired. Start signing in again.',
  'login.errSessionExpired': 'Sign-in session expired. Sign in again.',
  'login.errVerifyExpired': 'Verification session expired. Sign in again.',
  'login.errUnsupportedOutcome': 'Unsupported sign-in status: {status}',
  'runtime.errSessionExpired': 'Session expired. Sign in again.',
  'runtime.errSelectDevice': 'Choose a device to run this thread.',
  'runtime.errEmptyMessage': 'Message cannot be empty.',
  'runtime.errNotSignedIn': 'Not signed in.',
  'runtime.errControllerNotStarted': 'Remote client is not ready yet. Sign in first.',
  'runtime.errWorkdirInvalid':
    'The remote project path is invalid. Choose the project directory again.',
  'runtime.errWorkdirNotFound':
    'The remote project directory does not exist. Choose it again.',
  'runtime.errWorkdirNotDirectory':
    'The remote project path is not a folder. Choose a project directory.',
  'runtime.errWorkdirUnavailable':
    'The remote project directory is unavailable. Reconnect the network drive and try again.',
  'runtime.errInvalidDeviceList': 'Invalid device list response.',
};

export function registerRuntimeI18nBridge(bridge: RuntimeI18nBridge): void {
  const scope = globalThis as BridgeGlobalScope;
  scope.__NARA_I18N_BRIDGE__ = bridge;
}

export function readRuntimeLocale(): string | null {
  return (globalThis as BridgeGlobalScope).__NARA_I18N_BRIDGE__?.getActiveLocale() ?? null;
}

export function translateRuntime(
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  const bridge = (globalThis as BridgeGlobalScope).__NARA_I18N_BRIDGE__;
  if (bridge) {
    return bridge.translate(bridge.getActiveLocale(), key, params);
  }
  const template = FALLBACK_RUNTIME_MESSAGES[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = params[name];
    return value === undefined || value === null ? '' : String(value);
  });
}
