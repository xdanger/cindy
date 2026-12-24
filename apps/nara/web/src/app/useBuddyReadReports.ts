import { useEffect, useLayoutEffect } from 'react';
import { buddyReadReports } from '../buddyReadReports';
import type { BuddyProfile } from '../types';

export function useBuddyReadReports(
  accountScope: string,
  buddies: readonly BuddyProfile[],
  onlineDeviceIds: ReadonlySet<string>,
): void {
  useLayoutEffect(() => {
    buddyReadReports.setScope(accountScope);
  }, [accountScope]);
  useEffect(() => {
    buddyReadReports.sync(
      buddies.flatMap((buddy) => buddy.readMarks ?? []),
      onlineDeviceIds,
    );
  }, [accountScope, buddies, onlineDeviceIds]);
}
