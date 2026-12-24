// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { BotGroupMemberView } from '@cindy/maker-shared/botGroupChat';

const load = vi.hoisted(() => ({ attempts: 0 }));
vi.mock('@cindy/maker-shared/botGroupMemberSearch', async (importOriginal) => {
  load.attempts += 1;
  if (load.attempts === 1) throw new TypeError('Failed to fetch dynamically imported module');
  return importOriginal();
});

import { useBotGroupMentionSearch } from './botGroupMentionSearch';

const MEMBERS: BotGroupMemberView[] = [
  { botId: 'zhang', actorKind: 'human', name: '张敏', avatar: '', avatarColor: '', status: 'active' },
  { botId: 'zoe', actorKind: 'human', name: 'Zoe', avatar: '', avatarColor: '', status: 'active' },
];
const NO_CONTEXT: string[] = [];

it('matches plain names while the search chunk is missing and retries on the next mention', async () => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let search: (query: string) => BotGroupMemberView[] = () => [];
  function Probe({ wanted }: { wanted: boolean }) {
    search = useBotGroupMentionSearch(MEMBERS, NO_CONTEXT, wanted);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  onTestFinished(() => act(() => root.unmount()));
  const show = async (wanted: boolean) => {
    await act(async () => {
      root.render(<Probe wanted={wanted} />);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
  const ids = (query: string) => search(query).map((member) => member.botId);

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  onTestFinished(() => warn.mockRestore());
  await show(false);
  expect(load.attempts).toBe(0);
  await show(true);
  await vi.waitFor(() => expect(load.attempts).toBe(1));
  expect(ids('zo')).toEqual(['zoe']);
  expect(ids('zm')).toEqual([]);
  expect(warn).toHaveBeenCalledTimes(1);

  await show(false);
  await show(true);
  await vi.waitFor(() => expect(ids('zm')).toEqual(['zhang']));
});
