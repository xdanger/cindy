import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';

export function hasDraggedFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.types) {
    for (let i = 0; i < dataTransfer.types.length; i += 1) {
      if (dataTransfer.types[i] === 'Files') return true;
    }
  }
  return Boolean(dataTransfer.files && dataTransfer.files.length > 0);
}

export interface UseFileDropZoneOptions {
  enabled: boolean;
  onDropFiles: (files: FileList) => void;
}

export interface FileDropZoneResult {
  isDragOver: boolean;
  reset: () => void;
  handlers: {
    onDragEnter: (event: DragEvent<HTMLElement>) => void;
    onDragOver: (event: DragEvent<HTMLElement>) => void;
    onDragLeave: (event: DragEvent<HTMLElement>) => void;
    onDrop: (event: DragEvent<HTMLElement>) => void;
  };
}

export function useFileDropZone({
  enabled,
  onDropFiles,
}: UseFileDropZoneOptions): FileDropZoneResult {
  const [isDragOver, setIsDragOver] = useState(false);
  const depthRef = useRef(0);
  const enabledRef = useRef(enabled);
  const onDropFilesRef = useRef(onDropFiles);
  enabledRef.current = enabled;
  onDropFilesRef.current = onDropFiles;

  const reset = useCallback(() => {
    depthRef.current = 0;
    setIsDragOver(false);
  }, []);

  useEffect(() => {
    if (!enabled) {
      reset();
    }
  }, [enabled, reset]);

  const onDragEnter = useCallback((event: DragEvent<HTMLElement>) => {
    if (!enabledRef.current || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    depthRef.current += 1;
    setIsDragOver(true);
  }, []);

  const onDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (!enabledRef.current || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }, []);

  const onDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    depthRef.current = Math.max(0, depthRef.current - 1);
    if (depthRef.current === 0) {
      setIsDragOver(false);
    }
  }, []);

  const onDrop = useCallback((event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    depthRef.current = 0;
    setIsDragOver(false);
    if (!enabledRef.current) return;
    const dropped = event.dataTransfer.files;
    if (dropped && dropped.length > 0) {
      onDropFilesRef.current(dropped);
    }
  }, []);

  const handlers = useMemo(
    () => ({ onDragEnter, onDragOver, onDragLeave, onDrop }),
    [onDragEnter, onDragOver, onDragLeave, onDrop],
  );

  return { isDragOver, reset, handlers };
}
