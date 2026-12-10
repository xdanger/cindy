// @vitest-environment jsdom
import { act, type DragEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFileDropZone, type FileDropZoneResult } from './useFileDropZone';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDragEvent(types: string[], files: File[] = []) {
  const preventDefault = vi.fn();
  const fileList = Object.assign([...files], {
    item: (index: number) => files[index] ?? null,
  }) as unknown as FileList;
  const dataTransfer = {
    types,
    files: fileList,
    dropEffect: 'none',
  } as unknown as DataTransfer;
  return {
    event: { preventDefault, dataTransfer } as unknown as DragEvent<HTMLElement>,
    preventDefault,
    dataTransfer,
  };
}

describe('useFileDropZone', () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: FileDropZoneResult;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function Harness({
    enabled,
    onDropFiles,
  }: {
    enabled: boolean;
    onDropFiles: (files: FileList) => void;
  }) {
    latest = useFileDropZone({ enabled, onDropFiles });
    return null;
  }

  function renderHook(enabled: boolean, onDropFiles: (files: FileList) => void) {
    act(() => root.render(<Harness enabled={enabled} onDropFiles={onDropFiles} />));
  }

  it('tracks nested file drag depth, sets copy dropEffect, and emits dropped files', () => {
    const onDropFiles = vi.fn();
    renderHook(true, onDropFiles);
    expect(latest.isDragOver).toBe(false);

    const enter1 = makeDragEvent(['Files']);
    const enter2 = makeDragEvent(['Files']);
    act(() => {
      latest.handlers.onDragEnter(enter1.event);
      latest.handlers.onDragEnter(enter2.event);
    });
    expect(enter1.preventDefault).toHaveBeenCalledTimes(1);
    expect(latest.isDragOver).toBe(true);

    const over = makeDragEvent(['Files']);
    act(() => latest.handlers.onDragOver(over.event));
    expect(over.preventDefault).toHaveBeenCalledTimes(1);
    expect(over.dataTransfer.dropEffect).toBe('copy');

    act(() => latest.handlers.onDragLeave(makeDragEvent(['Files']).event));
    expect(latest.isDragOver).toBe(true);

    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    const drop = makeDragEvent(['Files'], [file]);
    act(() => latest.handlers.onDrop(drop.event));
    expect(drop.preventDefault).toHaveBeenCalledTimes(1);
    expect(latest.isDragOver).toBe(false);
    expect(onDropFiles).toHaveBeenCalledTimes(1);
    expect(onDropFiles.mock.calls[0]![0]).toHaveLength(1);
  });

  it('ignores non-file drags and clears highlight when leaving outermost element', () => {
    const onDropFiles = vi.fn();
    renderHook(true, onDropFiles);

    const textDrag = makeDragEvent(['text/plain']);
    act(() => {
      latest.handlers.onDragEnter(textDrag.event);
      latest.handlers.onDragOver(textDrag.event);
      latest.handlers.onDrop(textDrag.event);
    });
    expect(textDrag.preventDefault).not.toHaveBeenCalled();
    expect(latest.isDragOver).toBe(false);
    expect(onDropFiles).not.toHaveBeenCalled();

    act(() => latest.handlers.onDragEnter(makeDragEvent(['Files']).event));
    expect(latest.isDragOver).toBe(true);
    act(() => latest.handlers.onDragLeave(makeDragEvent(['Files']).event));
    expect(latest.isDragOver).toBe(false);
  });

  it('clears active drag state when disabled and ignores dropped files while disabled', () => {
    const onDropFiles = vi.fn();
    renderHook(true, onDropFiles);

    act(() => latest.handlers.onDragEnter(makeDragEvent(['Files']).event));
    expect(latest.isDragOver).toBe(true);

    renderHook(false, onDropFiles);
    expect(latest.isDragOver).toBe(false);

    const file = new File(['x'], 'a.txt', { type: 'text/plain' });
    const drop = makeDragEvent(['Files'], [file]);
    act(() => {
      latest.handlers.onDragEnter(makeDragEvent(['Files']).event);
      latest.handlers.onDrop(drop.event);
    });
    expect(latest.isDragOver).toBe(false);
    expect(drop.preventDefault).toHaveBeenCalledTimes(1);
    expect(onDropFiles).not.toHaveBeenCalled();
  });
});
