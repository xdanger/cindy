// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { PermissionPicker } from './PermissionPicker';
import { SettingsView } from './SettingsView';
import { resolveShortcutBindings } from '../shortcuts';
import type { DefaultPermissionMode, SharedPermissionMode } from '../permissionMode';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('PermissionPicker & SettingsView default permission', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    if (!HTMLElement.prototype.scrollTo) {
      HTMLElement.prototype.scrollTo = () => {};
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  // Test value:
  // - Production entry & observable result: `PermissionPicker` icon trigger, listbox menu, keyboard navigation, and selection callback.
  // - Rule basis: Icon-only trigger shows current permission tooltip/aria-label and opens a compact listbox with concise descriptions.
  // - Coverage gap: New `PermissionPicker` component had no DOM/interaction tests.
  // - Minimal failing input: Clicking the trigger fails to render options or selecting an option fails to emit the chosen mode and close.
  // - Tier: unit
  it('opens the compact permission menu, renders concise options, and selects a mode', () => {
    const onSelect = vi.fn();

    function Harness() {
      const [open, setOpen] = useState(false);
      const [mode, setMode] = useState<SharedPermissionMode>('auto');
      return (
        <I18nProvider>
          <PermissionPicker
            modes={['ask', 'acceptEdits', 'auto', 'plan', 'bypassPermissions']}
            value={mode}
            open={open}
            onOpenChange={setOpen}
            onSelect={(next) => {
              setMode(next);
              onSelect(next);
            }}
          />
        </I18nProvider>
      );
    }

    act(() => {
      root.render(<Harness />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-permission-trigger"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger!.getAttribute('aria-label')).toContain('Auto approval');
    expect(container.querySelector('[data-testid="nara-permission-popover"]')).toBeNull();

    act(() => {
      trigger!.click();
    });

    const popover = container.querySelector('[data-testid="nara-permission-popover"]');
    expect(popover).not.toBeNull();
    const options = Array.from(popover!.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.map((el) => el.dataset.permissionMode)).toEqual([
      'ask',
      'acceptEdits',
      'auto',
      'plan',
      'bypassPermissions',
    ]);

    const fullAccessBtn = options.find((el) => el.dataset.permissionMode === 'bypassPermissions');
    expect(fullAccessBtn).toBeTruthy();
    act(() => {
      fullAccessBtn!.click();
    });

    expect(onSelect).toHaveBeenCalledWith('bypassPermissions');
    expect(container.querySelector('[data-testid="nara-permission-popover"]')).toBeNull();
    expect(trigger!.getAttribute('aria-label')).toContain('Full access');
  });

  // Test value:
  // - Production entry & observable result: `SettingsView` General tab Default permission `<select>` control.
  // - Rule basis: Personal Settings exposes Default permission defaulting to Auto approval with Desktop-aligned options.
  // - Coverage gap: SettingsView default permission selector had no DOM test.
  // - Minimal failing input: Missing `<select>` or missing option values in SettingsView general tab.
  // - Tier: unit
  it('renders Default permission in SettingsView General with Desktop-aligned options', () => {
    const onChangeDefaultPermissionMode = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <SettingsView
            section="general"
            runners={[]}
            onManageDevice={async () => ({ kind: 'page', items: [] })}
            theme="system"
            palette="ocean"
            textSize="default"
            colorBlind={false}
            bindings={resolveShortcutBindings({})}
            overrides={{}}
            allowPwaAliases={false}
            sendMode="multiline-mod-enter"
            defaultPermissionMode="auto"
            notificationsEnabled={false}
            notificationCapability="unsupported"
            autoReloadOnUpdate={false}
            diagnosticsEnabled={false}
            installHintKind="browser"
            onChangeSendMode={vi.fn()}
            onChangeDefaultPermissionMode={onChangeDefaultPermissionMode}
            onThemeChange={vi.fn()}
            onPaletteChange={vi.fn()}
            onTextSizeChange={vi.fn()}
            onColorBlindChange={vi.fn()}
            onToggleNotifications={vi.fn()}
            onTestNotification={vi.fn()}
            onToggleAutoReload={vi.fn()}
            onToggleDiagnostics={vi.fn()}
            onInstallApp={vi.fn()}
            onSectionChange={vi.fn()}
            onUpdateShortcut={vi.fn()}
            onResetShortcut={vi.fn()}
            onResetAllShortcuts={vi.fn()}
            onRecordingChange={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Default permission"]',
    );
    expect(select).not.toBeNull();
    expect(select!.value).toBe('auto');
    expect(Array.from(select!.options).map((o) => o.value)).toEqual([
      'ask',
      'acceptEdits',
      'auto',
      'bypassPermissions',
    ]);

    act(() => {
      select!.value = 'bypassPermissions' as DefaultPermissionMode;
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onChangeDefaultPermissionMode).toHaveBeenCalledWith('bypassPermissions');
  });
});
