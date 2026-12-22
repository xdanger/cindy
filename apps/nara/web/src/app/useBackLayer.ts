import { useEffect, useRef } from 'react';
import { MOBILE_MEDIA_QUERY } from '../responsive';
import { backLayers } from './backLayers';

function isPhoneLayout(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_MEDIA_QUERY).matches;
}

export function useBackLayer(open: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open || !isPhoneLayout()) return;
    return backLayers().open(() => onCloseRef.current());
  }, [open]);
}
