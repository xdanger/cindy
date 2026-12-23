import { useEffect, useRef } from 'react';
import { useIsMobileViewport } from '../responsive';
import { backLayers } from './backLayers';

export function useBackLayer(open: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const layered = useIsMobileViewport() && open;
  useEffect(() => {
    if (!layered) return;
    return backLayers().open(() => onCloseRef.current());
  }, [layered]);
}
