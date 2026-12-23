const DESKTOP_PLATFORMS: ReadonlySet<string> = new Set(['darwin', 'win32', 'linux']);

type BrowserIdentity = Pick<Navigator, 'platform' | 'userAgent' | 'maxTouchPoints'>;

export function browserDesktopPlatform(
  browser: BrowserIdentity | undefined = typeof navigator === 'undefined' ? undefined : navigator,
): string | undefined {
  if (!browser) return undefined;
  const { platform, userAgent, maxTouchPoints } = browser;
  if (/Android|Mobile/i.test(userAgent)) return undefined;
  if (/^Mac/.test(platform)) return maxTouchPoints > 1 ? undefined : 'darwin';
  if (/^Win/.test(platform)) return 'win32';
  if (/^Linux/.test(platform)) return /arm|aarch/i.test(platform) && maxTouchPoints > 0 ? undefined : 'linux';
  return undefined;
}

export function isCrossPlatformKeyMapping(viewer: string | undefined, host: string | undefined): boolean {
  return (
    viewer !== undefined &&
    host !== undefined &&
    DESKTOP_PLATFORMS.has(viewer) &&
    DESKTOP_PLATFORMS.has(host) &&
    (viewer === 'darwin') !== (host === 'darwin')
  );
}

const SWAPPED_MODIFIERS: Readonly<Record<string, string>> = {
  ControlLeft: 'MetaLeft',
  MetaLeft: 'ControlLeft',
};

export function remoteModifiers(physical: ReadonlySet<string>, swapCmdCtrl: boolean): ReadonlySet<string> {
  return swapCmdCtrl ? new Set([...physical].map((code) => SWAPPED_MODIFIERS[code] ?? code)) : physical;
}
