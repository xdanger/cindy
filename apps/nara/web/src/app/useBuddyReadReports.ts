import { useEffect } from 'react';
import { buddyReadReports } from '../buddyReadReports';
import type { BuddyProfile } from '../types';

export function useBuddyReadReports(
  cacheScope: string,
  buddies: readonly BuddyProfile[],
  onlineDeviceIds: ReadonlySet<string>,
): void {
  useEffect(() => {
    if (!cacheScope) return;
    buddyReadReports.sync(
      buddies.flatMap((buddy) => buddy.readMarks ?? []),
      onlineDeviceIds,
    );
  }, [cacheScope, buddies, onlineDeviceIds]);
}
