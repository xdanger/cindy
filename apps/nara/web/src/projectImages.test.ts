// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：`loadProjectImage` 是项目自定义图标的唯一读取入口，决定同一图标向
 *   设备读几次、标签页里留多少张、换账号后是否还留着上一个账号的图。
 * - Bug／规则依据：缓存必须有上限并按账号隔离；读失败的图标下次显示时要能重读。
 * - 现有覆盖缺口：新模块。
 * - 最小失败输入：见各用例。
 * - tier：unit
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
    configurable: true,
  });
});

import { api } from './api';
import { clearProjectImages, loadProjectImage } from './projectImages';

describe('project icon images', () => {
  afterEach(() => {
    clearProjectImages();
    vi.restoreAllMocks();
  });

  it('reads an icon once, again after a failure, and again for another account', async () => {
    const read = vi
      .spyOn(api, 'getRunnerProjectIconImage')
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue('data:image/png;base64,AAAA');
    const load = () => loadProjectImage('dev-1', '/work/app', 'cindy-media://blobs/a.png');

    expect(await load()).toBeNull();
    expect(await load()).toBe('data:image/png;base64,AAAA');
    expect(await load()).toBe('data:image/png;base64,AAAA');
    expect(read).toHaveBeenCalledTimes(2);

    clearProjectImages();
    await load();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('keeps only the most recently used images', async () => {
    const read = vi.spyOn(api, 'getRunnerProjectIconImage').mockResolvedValue('data:image/png;base64,AAAA');
    const load = (index: number) => loadProjectImage('dev-1', `/work/p${index}`, 'cindy-media://blobs/a.png');
    for (let index = 0; index < 48; index += 1) await load(index);
    // The first one is used again, so the second is now the oldest and makes room for a new one.
    await load(0);
    await load(48);
    expect(read).toHaveBeenCalledTimes(49);
    await load(0);
    expect(read).toHaveBeenCalledTimes(49);
    await load(1);
    expect(read).toHaveBeenCalledTimes(50);
  });
});
