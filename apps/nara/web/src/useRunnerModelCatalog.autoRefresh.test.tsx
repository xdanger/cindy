// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
import { useRunnerLiveRefresh } from './components/newThread/useRunnerLiveRefresh';
import type { NewThreadSharedRefs } from './components/newThread/sharedRefs';
import type { NewThreadSetters, OpenComposerPicker } from './components/newThread/types';
import { useRunnerModelCatalog } from './useRunnerModelCatalog';
import type { ModelPickerCatalog } from './modelPicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EMPTY_CATALOG: ModelPickerCatalog = {
  primaryItems: [],
  otherItems: [],
  allItems: [],
  hasPrimarySplit: false,
  availableAgents: [],
};

describe('model picker silent catalog auto-refresh triggers', () => {
  const roots: Root[] = [];
  const containers: HTMLElement[] = [];

  afterEach(() => {
    while (roots.length > 0) {
      const root = roots.pop()!;
      act(() => root.unmount());
    }
    while (containers.length > 0) {
      containers.pop()!.remove();
    }
    vi.restoreAllMocks();
  });

  function mount(element: JSX.Element) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(element));
    return {
      rerender: (next: JSX.Element) => act(() => root.render(next)),
    };
  }

  it('triggers silent autoRefreshRunnerModels when model picker opens in useRunnerModelCatalog and skips when disabled for permission picker', () => {
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      deviceId: 'dev-1',
      meta: { deviceId: 'dev-1', workdirs: [], agents: [], providers: [] },
      primaryLoaded: true,
      coreReady: true,
      primaryLoading: false,
      workdirsLoading: false,
      remoteLoading: false,
      remoteCatalogsFresh: true,
      hasStalePrimary: false,
      hasStaleWorkdirs: false,
      hasStaleProjectAliases: false,
    });
    vi.spyOn(api, 'refreshRunnerPluginsForPicker').mockResolvedValue(undefined);
    const autoRefreshSpy = vi
      .spyOn(api, 'autoRefreshRunnerModels')
      .mockResolvedValue(undefined);

    let observedLoading = false;
    function Harness(props: {
      pickerOpen: boolean;
      autoRefreshModelsOnPickerOpen?: boolean;
    }) {
      const res = useRunnerModelCatalog({
        executorId: 'dev-1',
        enabled: true,
        pickerOpen: props.pickerOpen,
        autoRefreshModelsOnPickerOpen: props.autoRefreshModelsOnPickerOpen,
      });
      observedLoading = res.loading;
      return null;
    }

    const view = mount(<Harness pickerOpen={false} autoRefreshModelsOnPickerOpen={true} />);
    expect(autoRefreshSpy).not.toHaveBeenCalled();

    view.rerender(<Harness pickerOpen={true} autoRefreshModelsOnPickerOpen={false} />);
    expect(autoRefreshSpy).not.toHaveBeenCalled();

    view.rerender(<Harness pickerOpen={true} autoRefreshModelsOnPickerOpen={true} />);
    expect(autoRefreshSpy).toHaveBeenCalledTimes(1);
    expect(autoRefreshSpy).toHaveBeenCalledWith('dev-1', 'model-selector-open');
    expect(observedLoading).toBe(false);
  });

  it('triggers silent autoRefreshRunnerModels in useRunnerLiveRefresh only when model picker opens for a resolved runner', () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      deviceId: 'dev-1',
      meta: { deviceId: 'dev-1', workdirs: [], agents: [], providers: [] },
      primaryLoaded: true,
      coreReady: true,
      primaryLoading: false,
      workdirsLoading: false,
      remoteLoading: false,
      remoteCatalogsFresh: true,
      hasStalePrimary: false,
      hasStaleWorkdirs: false,
      hasStaleProjectAliases: false,
    });
    vi.spyOn(api, 'refreshRunnerPluginsForPicker').mockResolvedValue(undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    const autoRefreshSpy = vi
      .spyOn(api, 'autoRefreshRunnerModels')
      .mockResolvedValue(undefined);

    const refs = {
      openPicker: null,
      loadingRoster: false,
      workingDir: '',
      modelSelection: null,
      desiredSelection: null,
      selectionSource: null,
      draftModelSelection: null,
      onRefreshRunners: vi.fn(),
    } as unknown as NewThreadSharedRefs;
    const setters = {
      setProjectAliases: vi.fn(),
      setLoadingRoster: vi.fn(),
      setModelSelection: vi.fn(),
    } as unknown as NewThreadSetters;

    function Harness(props: { openPicker: OpenComposerPicker; awaitingTargetExecutor: boolean }) {
      useRunnerLiveRefresh({
        open: true,
        openPicker: props.openPicker,
        accountScope: 'global:u1',
        executorId: 'dev-1',
        awaitingTargetExecutor: props.awaitingTargetExecutor,
        threads: [],
        catalog: EMPTY_CATALOG,
        triggerWorkdirRefresh: vi.fn(),
        applyMetaState: vi.fn(),
        refs,
        setters,
      });
      return null;
    }

    const view = mount(<Harness openPicker={null} awaitingTargetExecutor={false} />);
    expect(autoRefreshSpy).not.toHaveBeenCalled();

    view.rerender(<Harness openPicker="workdir" awaitingTargetExecutor={false} />);
    expect(autoRefreshSpy).not.toHaveBeenCalled();

    view.rerender(<Harness openPicker="model" awaitingTargetExecutor={true} />);
    expect(autoRefreshSpy).not.toHaveBeenCalled();

    view.rerender(<Harness openPicker="model" awaitingTargetExecutor={false} />);
    expect(autoRefreshSpy).toHaveBeenCalledTimes(1);
    expect(autoRefreshSpy).toHaveBeenCalledWith('dev-1', 'model-selector-open');
  });
});
