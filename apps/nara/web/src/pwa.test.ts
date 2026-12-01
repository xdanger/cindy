import { describe, expect, it, vi } from 'vitest';
import {
  ThreadNotificationTracker,
  classifyActivityPhase,
  closeThreadNotifications,
  detectPwaEnvironment,
  getNotificationCapability,
  resolveInstallHintKind,
  sanitizeNotificationTargetUrl,
  shouldDispatchNotificationForThread,
  showNaraNotification,
  supportsStandaloneWindowShortcuts,
  type NotificationDispatchContext,
} from './pwa';

function makeContext(overrides: Partial<NotificationDispatchContext> = {}): NotificationDispatchContext {
  return {
    enabled: true,
    permission: 'granted',
    tabLeadership: 'leader',
    isVisible: false,
    hasFocus: false,
    viewedThreadId: null,
    ...overrides,
  };
}

describe('PWA environment & capability detection', () => {
  it('detects iOS Safari browser vs iOS standalone Home Screen Web App', () => {
    const iosBrowser = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
      platform: 'iPhone',
      maxTouchPoints: 5,
      standaloneMatch: false,
      navigatorStandalone: false,
      isSecureContext: true,
    });
    expect(iosBrowser.isIos).toBe(true);
    expect(iosBrowser.isSafari).toBe(true);
    expect(iosBrowser.isStandalone).toBe(false);
    expect(resolveInstallHintKind(iosBrowser, false)).toBe('ios-safari');
    expect(getNotificationCapability(iosBrowser, { permission: 'default' })).toBe('ios-install-required');

    const iosStandalone = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
      platform: 'iPhone',
      maxTouchPoints: 5,
      standaloneMatch: true,
      navigatorStandalone: true,
      isSecureContext: true,
    });
    expect(iosStandalone.isStandalone).toBe(true);
    expect(resolveInstallHintKind(iosStandalone, false)).toBe('installed');
    expect(getNotificationCapability(iosStandalone, { permission: 'default' })).toBe('default');
  });

  it('detects iPadOS desktop-class UA as iOS and macOS Safari as Add-to-Dock', () => {
    const ipadBrowser = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
      standaloneMatch: false,
      navigatorStandalone: false,
      isSecureContext: true,
    });
    expect(ipadBrowser.isIos).toBe(true);
    expect(ipadBrowser.isMac).toBe(false);
    expect(resolveInstallHintKind(ipadBrowser, false)).toBe('ios-safari');

    const macSafari = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      standaloneMatch: false,
      navigatorStandalone: false,
      isSecureContext: true,
    });
    expect(macSafari.isMac).toBe(true);
    expect(macSafari.isSafari).toBe(true);
    expect(resolveInstallHintKind(macSafari, false)).toBe('macos-safari');
  });

  it('prefers native install prompt when Chromium beforeinstallprompt is captured', () => {
    const chromeDesktop = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      standaloneMatch: false,
      navigatorStandalone: false,
      isSecureContext: true,
    });
    expect(chromeDesktop.isSafari).toBe(false);
    expect(resolveInstallHintKind(chromeDesktop, true)).toBe('prompt');
    expect(resolveInstallHintKind(chromeDesktop, false)).toBe('browser-menu');
    expect(supportsStandaloneWindowShortcuts(chromeDesktop)).toBe(false);
  });

  it('enables standalone window shortcut aliases only in desktop non-Safari standalone PWAs', () => {
    const chromeMacStandalone = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      standaloneMatch: true,
      navigatorStandalone: false,
      isSecureContext: true,
    });
    expect(supportsStandaloneWindowShortcuts(chromeMacStandalone)).toBe(true);

    const edgeWinStandalone = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      platform: 'Win32',
      maxTouchPoints: 0,
      standaloneMatch: true,
      navigatorStandalone: false,
      isSecureContext: true,
    });
    expect(supportsStandaloneWindowShortcuts(edgeWinStandalone)).toBe(true);

    const chromeLinuxStandalone = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
      maxTouchPoints: 0,
      standaloneMatch: true,
      navigatorStandalone: false,
      isSecureContext: true,
    });
    expect(supportsStandaloneWindowShortcuts(chromeLinuxStandalone)).toBe(true);

    const androidPhoneStandalone = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      standaloneMatch: true,
      navigatorStandalone: false,
      isSecureContext: true,
    });
    expect(androidPhoneStandalone.isAndroid).toBe(true);
    expect(androidPhoneStandalone.isDesktop).toBe(false);
    expect(supportsStandaloneWindowShortcuts(androidPhoneStandalone)).toBe(false);

    const androidTabletStandalone = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      standaloneMatch: true,
      navigatorStandalone: false,
      isSecureContext: true,
    });
    expect(androidTabletStandalone.isAndroid).toBe(true);
    expect(androidTabletStandalone.isDesktop).toBe(false);
    expect(supportsStandaloneWindowShortcuts(androidTabletStandalone)).toBe(false);

    const safariMacStandalone = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      standaloneMatch: true,
      navigatorStandalone: false,
      isSecureContext: true,
    });
    expect(supportsStandaloneWindowShortcuts(safariMacStandalone)).toBe(false);

    const ipadStandalone = detectPwaEnvironment({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
      standaloneMatch: true,
      navigatorStandalone: true,
      isSecureContext: true,
    });
    expect(supportsStandaloneWindowShortcuts(ipadStandalone)).toBe(false);
  });

  it('sanitizes notification target URLs and classifies activity phases strictly', () => {
    expect(sanitizeNotificationTargetUrl('/threads/dev-1/sess-2')).toBe('/threads/dev-1/sess-2');
    expect(sanitizeNotificationTargetUrl('https://evil.example/phish')).toBe('/');
    expect(sanitizeNotificationTargetUrl('//evil.example/phish')).toBe('/');
    expect(sanitizeNotificationTargetUrl(null)).toBe('/');

    expect(classifyActivityPhase('running')).toBe('running');
    expect(classifyActivityPhase('needs-interaction')).toBe('interaction');
    expect(classifyActivityPhase('waiting_approval')).toBe('interaction');
    expect(classifyActivityPhase('completed')).toBe('completed');
    expect(classifyActivityPhase('error')).toBe('error');
  });
});

describe('ThreadNotificationTracker', () => {
  it('suppresses notifications only when actively viewing the exact thread on screen', () => {
    expect(
      shouldDispatchNotificationForThread(makeContext({ tabLeadership: 'standby' }), 'd1::s1'),
    ).toBe(false);
    expect(
      shouldDispatchNotificationForThread(
        makeContext({ isVisible: true, hasFocus: true, viewedThreadId: 'd1::s1' }),
        'd1::s1',
      ),
    ).toBe(false);
    // Viewing Settings/Status (`viewedThreadId: null`) still notifies.
    expect(
      shouldDispatchNotificationForThread(
        makeContext({ isVisible: true, hasFocus: true, viewedThreadId: null }),
        'd1::s1',
      ),
    ).toBe(true);
    // Viewing a different thread while visible still notifies for background thread events.
    expect(
      shouldDispatchNotificationForThread(
        makeContext({ isVisible: true, hasFocus: true, viewedThreadId: 'd1::other' }),
        'd1::s1',
      ),
    ).toBe(true);
    // Window unfocused still notifies even when that thread is selected.
    expect(
      shouldDispatchNotificationForThread(
        makeContext({ isVisible: true, hasFocus: false, viewedThreadId: 'd1::s1' }),
        'd1::s1',
      ),
    ).toBe(true);
  });

  it('treats attention:true on completed/error as terminal alerts and attention:false as clear frames', () => {
    let clock = 1_000;
    const tracker = new ThreadNotificationTracker({ now: () => clock });
    tracker.seedThreads([{ id: 'd1::s1', running: true, needsYou: false }]);

    // Clear frame (`completed` with `attention: false`) never fires a false Finished alert.
    const cleared = tracker.recordActivityPhase({
      threadId: 'd1::s1',
      phase: 'completed',
      attention: false,
      title: 'Fix build',
      completedBody: 'All tests passed',
      errorBody: 'Error',
      interactionBody: 'Waiting for your input',
      url: '/threads/d1/s1',
      accountScope: 'global:u1:',
      context: makeContext(),
    });
    expect(cleared.descriptor).toBeNull();
    expect(cleared.shouldCloseExisting).toBe(true);

    // Running -> completed with `attention: true` fires completed (NOT interaction).
    clock += 10_000;
    tracker.markRunning('d1::s1');
    const completed = tracker.recordActivityPhase({
      threadId: 'd1::s1',
      phase: 'completed',
      attention: true,
      completionToken: 'tok-1',
      title: 'Fix build',
      completedBody: 'All tests passed',
      errorBody: 'Error',
      interactionBody: 'Waiting for your input',
      url: '/threads/d1/s1',
      accountScope: 'global:u1:',
      context: makeContext(),
    });
    expect(completed.descriptor).toEqual({
      kind: 'completed',
      threadId: 'd1::s1',
      url: '/threads/d1/s1',
      title: 'Fix build',
      body: 'All tests passed',
      tag: 'nara-thread:d1::s1',
      requireInteraction: false,
      accountScope: 'global:u1:',
    });

    // Running -> error with `attention: true` fires error (NOT interaction).
    clock += 10_000;
    tracker.markRunning('d1::s1');
    const errored = tracker.recordActivityPhase({
      threadId: 'd1::s1',
      phase: 'error',
      attention: true,
      title: 'Fix build',
      completedBody: 'Done',
      errorBody: 'Command exited with code 1',
      interactionBody: 'Waiting for your input',
      url: '/threads/d1/s1',
      accountScope: 'global:u1:',
      context: makeContext(),
    });
    expect(errored.descriptor?.kind).toBe('error');
    expect(errored.descriptor?.body).toBe('Command exited with code 1');
  });

  it('honors completionNotification silent, teammate, and pending -> resolved transitions', () => {
    let clock = 2_000;
    const tracker = new ThreadNotificationTracker({ now: () => clock });
    tracker.markRunning('d1::s1');

    // `silent` suppresses notification.
    expect(
      tracker.recordActivityPhase({
        threadId: 'd1::s1',
        phase: 'completed',
        attention: true,
        completionNotification: 'silent',
        title: 'Task',
        completedBody: 'Done',
        errorBody: 'Error',
        interactionBody: 'Input',
        url: '/threads/d1/s1',
        context: makeContext(),
      }).descriptor,
    ).toBeNull();

    // `teammate` suppresses notification.
    clock += 10_000;
    tracker.markRunning('d1::s1');
    expect(
      tracker.recordActivityPhase({
        threadId: 'd1::s1',
        phase: 'completed',
        attention: true,
        completionNotification: 'teammate',
        title: 'Task',
        completedBody: 'Done',
        errorBody: 'Error',
        interactionBody: 'Input',
        url: '/threads/d1/s1',
        context: makeContext(),
      }).descriptor,
    ).toBeNull();

    // `pending` defers notification until the follow-up resolved completed frame arrives.
    clock += 10_000;
    tracker.markRunning('d1::s1');
    expect(
      tracker.recordActivityPhase({
        threadId: 'd1::s1',
        phase: 'completed',
        attention: true,
        completionNotification: 'pending',
        title: 'Task',
        completedBody: 'Done',
        errorBody: 'Error',
        interactionBody: 'Input',
        url: '/threads/d1/s1',
        context: makeContext(),
      }).descriptor,
    ).toBeNull();

    clock += 500;
    const resolved = tracker.recordActivityPhase({
      threadId: 'd1::s1',
      phase: 'completed',
      attention: true,
      title: 'Task',
      completedBody: 'Resolved summary',
      errorBody: 'Error',
      interactionBody: 'Input',
      url: '/threads/d1/s1',
      context: makeContext(),
    });
    expect(resolved.descriptor?.kind).toBe('completed');
    expect(resolved.descriptor?.body).toBe('Resolved summary');
  });

  it('retires approval alerts on resume and notifies a distinct second approval immediately', () => {
    let clock = 5_000;
    const tracker = new ThreadNotificationTracker({ now: () => clock });
    tracker.seedThreads([{ id: 'd1::s2', running: true, needsYou: false }]);

    const first = tracker.recordInteractionRequest({
      threadId: 'd1::s2',
      requestId: 'req-1',
      title: 'Deploy worker',
      body: 'Approval required: bash',
      url: '/threads/d1/s2',
      accountScope: 'global:u1:',
      context: makeContext(),
    });
    expect(first?.kind).toBe('interaction');
    expect(first?.requireInteraction).toBe(true);

    // Accompanying activity frame for the same approval -> suppressed.
    clock += 200;
    expect(
      tracker.recordActivityPhase({
        threadId: 'd1::s2',
        phase: 'needs-interaction',
        attention: true,
        title: 'Deploy worker',
        completedBody: 'Done',
        errorBody: 'Error',
        interactionBody: 'Waiting for your input',
        url: '/threads/d1/s2',
        accountScope: 'global:u1:',
        context: makeContext(),
      }).descriptor,
    ).toBeNull();

    // Runner resumes running -> signals closing existing approval notification & resets dedupe.
    clock += 1_000;
    const resumed = tracker.recordActivityPhase({
      threadId: 'd1::s2',
      phase: 'running',
      title: 'Deploy worker',
      completedBody: 'Done',
      errorBody: 'Error',
      interactionBody: 'Waiting for your input',
      url: '/threads/d1/s2',
      accountScope: 'global:u1:',
      context: makeContext(),
    });
    expect(resumed.descriptor).toBeNull();
    expect(resumed.shouldCloseExisting).toBe(true);

    // Distinct second approval 1s later -> NOT suppressed!
    clock += 1_000;
    const second = tracker.recordActivityPhase({
      threadId: 'd1::s2',
      phase: 'needs-interaction',
      attention: true,
      title: 'Deploy worker',
      completedBody: 'Done',
      errorBody: 'Error',
      interactionBody: 'Approval required: deploy',
      url: '/threads/d1/s2',
      accountScope: 'global:u1:',
      context: makeContext(),
    });
    expect(second.descriptor?.kind).toBe('interaction');
    expect(second.descriptor?.body).toBe('Approval required: deploy');

    // Terminal completion overtakes throttled running frame right after interaction -> still notifies!
    clock += 500;
    const fastComplete = tracker.recordActivityPhase({
      threadId: 'd1::s2',
      phase: 'completed',
      attention: true,
      completionToken: 'tok-fast',
      title: 'Deploy worker',
      completedBody: 'Deployed',
      errorBody: 'Error',
      interactionBody: 'Input',
      url: '/threads/d1/s2',
      accountScope: 'global:u1:',
      context: makeContext(),
    });
    expect(fastComplete.descriptor?.kind).toBe('completed');
    expect(fastComplete.descriptor?.body).toBe('Deployed');
  });

  it('deduplicates tokenized completions by token and does not block fast distinct turns', () => {
    let clock = 10_000;
    const tracker = new ThreadNotificationTracker({ now: () => clock });
    tracker.markRunning('d1::s3');

    const first = tracker.recordActivityPhase({
      threadId: 'd1::s3',
      phase: 'completed',
      attention: true,
      completionToken: 'tok-a',
      title: 'Quick task',
      completedBody: 'Turn 1 done',
      errorBody: 'Error',
      interactionBody: 'Input',
      url: '/threads/d1/s3',
      context: makeContext(),
    });
    expect(first.descriptor?.body).toBe('Turn 1 done');

    // Second distinct turn finishes 1s later with a different token -> NOT dropped by 5s cooldown.
    clock += 500;
    tracker.markRunning('d1::s3');
    clock += 500;
    const second = tracker.recordActivityPhase({
      threadId: 'd1::s3',
      phase: 'completed',
      attention: true,
      completionToken: 'tok-b',
      title: 'Quick task',
      completedBody: 'Turn 2 done',
      errorBody: 'Error',
      interactionBody: 'Input',
      url: '/threads/d1/s3',
      context: makeContext(),
    });
    expect(second.descriptor?.body).toBe('Turn 2 done');

    // Same token replayed -> suppressed.
    clock += 200;
    tracker.markRunning('d1::s3');
    expect(
      tracker.recordActivityPhase({
        threadId: 'd1::s3',
        phase: 'completed',
        attention: true,
        completionToken: 'tok-b',
        title: 'Quick task',
        completedBody: 'Turn 2 done',
        errorBody: 'Error',
        interactionBody: 'Input',
        url: '/threads/d1/s3',
        context: makeContext(),
      }).descriptor,
    ).toBeNull();

    // Short turn on another client finishes with a brand-new token without an intermediate running frame -> alerts!
    clock += 800;
    const shortFollowUp = tracker.recordActivityPhase({
      threadId: 'd1::s3',
      phase: 'completed',
      attention: true,
      completionToken: 'tok-c',
      title: 'Quick task',
      completedBody: 'Short turn 3 done',
      errorBody: 'Error',
      interactionBody: 'Input',
      url: '/threads/d1/s3',
      context: makeContext(),
    });
    expect(shortFollowUp.descriptor?.kind).toBe('completed');
    expect(shortFollowUp.descriptor?.body).toBe('Short turn 3 done');

    // Initial baseline replay on an idle seeded thread with no prior token stays suppressed.
    tracker.seedThreads([{ id: 'd1::replayed', running: false, needsYou: true }]);
    expect(
      tracker.recordActivityPhase({
        threadId: 'd1::replayed',
        phase: 'completed',
        attention: true,
        completionToken: 'tok-replay',
        title: 'Old task',
        completedBody: 'Replayed',
        errorBody: 'Error',
        interactionBody: 'Input',
        url: '/threads/d1/replayed',
        context: makeContext(),
      }).descriptor,
    ).toBeNull();
  });

  it('cancels an in-flight showNaraNotification when closeThreadNotifications runs before SW resolves', async () => {
    let resolveReady!: (reg: ServiceWorkerRegistration) => void;
    const readyPromise = new Promise<ServiceWorkerRegistration>((resolve) => {
      resolveReady = resolve;
    });
    const showNotification = vi.fn(async () => undefined);
    const getNotifications = vi.fn(async () => []);
    const fakeReg = {
      showNotification,
      getNotifications,
    } as unknown as ServiceWorkerRegistration;

    const origWindow = globalThis.window;
    const origNavigator = globalThis.navigator;
    const origNotification = globalThis.Notification;
    try {
      Object.defineProperty(globalThis, 'window', { value: {}, configurable: true });
      Object.defineProperty(globalThis, 'navigator', {
        value: { serviceWorker: { ready: readyPromise } },
        configurable: true,
      });
      Object.defineProperty(globalThis, 'Notification', {
        value: { permission: 'granted' },
        configurable: true,
      });

      const showPromise = showNaraNotification({
        kind: 'interaction',
        threadId: 'd1::race',
        url: '/threads/d1/race',
        title: 'Approve',
        body: 'Approval required: bash',
        tag: 'nara-thread:d1::race',
        requireInteraction: true,
        requestId: 'req-race-1',
      });

      const closePromise = closeThreadNotifications('d1::race', 'req-race-1');
      resolveReady(fakeReg);

      const shown = await showPromise;
      await closePromise;
      expect(shown).toBe(false);
      expect(showNotification).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
      Object.defineProperty(globalThis, 'navigator', { value: origNavigator, configurable: true });
      Object.defineProperty(globalThis, 'Notification', { value: origNotification, configurable: true });
    }
  });
});
