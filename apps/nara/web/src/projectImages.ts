import { api } from './api';

/** Icons a user uploaded are read from the device once each; only the latest few are kept. */
const MAX_IMAGES = 48;
const images = new Map<string, Promise<string | null>>();

/** The data URL of a project's uploaded icon; null when the device cannot give it. */
export function loadProjectImage(deviceId: string, dir: string, icon: string): Promise<string | null> {
  const key = `${deviceId}\u0000${dir}\u0000${icon}`;
  let pending = images.get(key);
  images.delete(key);
  if (!pending) {
    pending = api.getRunnerProjectIconImage(deviceId, dir).catch(() => {
      // A read that failed is asked again the next time the icon is shown.
      if (images.get(key) === pending) images.delete(key);
      return null;
    });
  }
  // Re-inserting keeps the map ordered by last use, so the oldest entry is the first key.
  images.set(key, pending);
  if (images.size > MAX_IMAGES) images.delete(images.keys().next().value!);
  return pending;
}

/** Another account signed in: nothing read for the last one is kept. */
export function clearProjectImages(): void {
  images.clear();
}
