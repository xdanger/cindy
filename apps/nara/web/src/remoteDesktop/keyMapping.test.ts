import { describe, expect, it } from 'vitest';
import { browserDesktopPlatform, isCrossPlatformKeyMapping, remoteModifiers } from './keyMapping';

const browser = (platform: string, userAgent: string, maxTouchPoints = 0) =>
  browserDesktopPlatform({ platform, userAgent, maxTouchPoints });

describe('browserDesktopPlatform', () => {
  it('names the desktop system a browser runs on', () => {
    expect(browser('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('darwin');
    expect(browser('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 10)).toBe('win32');
    expect(browser('Linux x86_64', 'Mozilla/5.0 (X11; Linux x86_64)', 10)).toBe('linux');
    expect(browser('Linux aarch64', 'Mozilla/5.0 (X11; Linux aarch64)')).toBe('linux');
    expect(browser('Linux aarch64', 'Mozilla/5.0 (X11; Linux aarch64; rv:140.0)', 10)).toBe('linux');
  });
  it('leaves phones, tablets and unknown systems unnamed', () => {
    expect(browser('iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0) Mobile/15E148', 5)).toBeUndefined();
    expect(browser('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBeUndefined();
    expect(browser('Linux armv81', 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', 5)).toBeUndefined();
    expect(browser('Linux armv81', 'Mozilla/5.0 (X11; Linux x86_64)', 5)).toBeUndefined();
    expect(browser('', '')).toBeUndefined();
  });
});

describe('isCrossPlatformKeyMapping', () => {
  it('applies when exactly one side is a Mac', () => {
    expect(isCrossPlatformKeyMapping('darwin', 'win32')).toBe(true);
    expect(isCrossPlatformKeyMapping('linux', 'darwin')).toBe(true);
    expect(isCrossPlatformKeyMapping('darwin', 'darwin')).toBe(false);
    expect(isCrossPlatformKeyMapping('win32', 'linux')).toBe(false);
  });
  it('never applies to an unknown side', () => {
    expect(isCrossPlatformKeyMapping(undefined, 'darwin')).toBe(false);
    expect(isCrossPlatformKeyMapping('darwin', undefined)).toBe(false);
    expect(isCrossPlatformKeyMapping('darwin', 'android')).toBe(false);
  });
});

describe('remoteModifiers', () => {
  it('names the modifiers the remote computer holds', () => {
    const held = new Set(['MetaLeft', 'ShiftLeft']);
    expect([...remoteModifiers(held, true)]).toEqual(['ControlLeft', 'ShiftLeft']);
    expect([...remoteModifiers(held, false)]).toEqual(['MetaLeft', 'ShiftLeft']);
    expect([...remoteModifiers(new Set(['ControlLeft', 'MetaLeft']), true)]).toEqual(['MetaLeft', 'ControlLeft']);
  });
});
