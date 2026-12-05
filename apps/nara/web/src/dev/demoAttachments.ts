/**
 * Demo fixtures for messages sent with attachments: screenshots of mixed sizes, files, an image
 * the device cannot serve, and an image outside the project that waits for a click.
 */
import type { RawMessage } from '../types';

export const DEMO_ATTACHMENTS_SESSION_ID = 'sess-attachments';

/** A drawn stand-in for a screenshot, so the demo carries no binary assets. */
function shot(width: number, height: number, dark: boolean, accent: string): string {
  const bg = dark ? '#15171c' : '#f7f7f9';
  const panel = dark ? '#1f232b' : '#ffffff';
  const line = dark ? '#343a46' : '#dcdfe6';
  const bar = Math.max(10, Math.round(height * 0.09));
  const pad = Math.max(6, Math.round(Math.min(width, height) * 0.05));
  const rows: string[] = [];
  const rowH = Math.max(5, Math.round(height * 0.035));
  for (let y = bar + pad * 2, i = 0; y + rowH < height - pad * 2; y += rowH * 2.4, i += 1) {
    const w = (width - pad * 4) * (0.45 + ((i * 37) % 50) / 100);
    rows.push(
      `<rect x="${pad * 2}" y="${Math.round(y)}" width="${Math.round(w)}" height="${rowH}" rx="${rowH / 2}" fill="${i % 4 === 0 ? accent : line}"/>`,
    );
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<rect width="${width}" height="${height}" fill="${bg}"/>` +
    `<rect x="${pad}" y="${bar + pad}" width="${width - pad * 2}" height="${height - bar - pad * 2}" rx="${pad}" fill="${panel}" stroke="${line}"/>` +
    `<rect width="${width}" height="${bar}" fill="${panel}"/>` +
    `<circle cx="${bar * 0.6}" cy="${bar / 2}" r="${bar * 0.18}" fill="${accent}"/>` +
    rows.join('') +
    '</svg>';
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const image = (name: string, width: number, height: number, dark: boolean, accent: string) => ({
  url: shot(width, height, dark, accent),
  originalName: name,
  mimeType: 'image/svg+xml',
});

const file = (name: string, size: number) => ({
  name,
  path: `/workspace/cindy/${name}`,
  size,
});

const user = (
  id: string,
  createdAt: number,
  text: string,
  images: unknown[],
  files: unknown[] = [],
): RawMessage => ({
  id,
  role: 'user',
  content: JSON.stringify({ text, images, files }),
  createdAt,
});

const reply = (id: string, createdAt: number, text: string): RawMessage => ({
  id,
  role: 'assistant',
  content: text,
  createdAt,
});

export function buildDemoAttachmentMessages(now: number): RawMessage[] {
  const at = (minutesAgo: number) => now - minutesAgo * 60 * 1000;
  return [
    user('m-att-1', at(30), '登录页在暗色模式下的按钮对比度不够，看下这张截图。', [
      image('login-dark.png', 1440, 900, true, '#7c6cf0'),
    ]),
    reply('m-att-2', at(29), '看到了，主按钮的文字与底色对比度约 3.1:1，低于 AA 的 4.5:1。'),
    user(
      'm-att-3',
      at(24),
      '看看在网页版的对话界面里，能不能拿到 GitHub CI 更详细的进度信息，比如具体哪些 CI 已经 OK 了哪些还在跑，Comments、Approvals 的情况。',
      [
        image('pr-card.png', 880, 580, true, '#4cc38a'),
        image('github-checks.png', 880, 390, true, '#e2a336'),
      ],
    ),
    reply('m-att-4', at(23), '可以拿到，逐项检查、评论和审批都在同一次读取里。'),
    user(
      'm-att-5',
      at(18),
      '这是这次走查的全部素材，尺寸差异比较大，帮我整理成一份问题清单。',
      [
        image('dashboard.png', 1600, 1000, false, '#3b82f6'),
        image('phone-home.png', 780, 1688, false, '#ec4899'),
        image('app-icon.png', 64, 64, true, '#f59e0b'),
        image('banner-wide.png', 1600, 300, true, '#22c55e'),
        image('avatar.png', 800, 800, false, '#8b5cf6'),
      ],
      [
        file('走查记录.md', 2_133),
        file('issues.csv', 8_204),
        file('architecture.zip', 1_204_480),
      ],
    ),
    reply('m-att-6', at(17), '已整理出 9 条问题，按页面归类。'),
    user('m-att-7', at(12), '', [image('phone-settings.png', 780, 1688, true, '#06b6d4')]),
    reply('m-att-8', at(11), '设置页的分组标题与列表项间距不一致。'),
    user('m-att-9', at(8), '按这份日志排查一下中继的延迟抖动。', [], [file('relay.log', 2_611_200)]),
    reply('m-att-10', at(7), '09:12 前后有一段集中的 WARN。'),
    user(
      'm-att-13',
      at(5),
      '十张逐步操作的截图。',
      Array.from({ length: 10 }, (_, index) =>
        image(
          `step-${index + 1}.png`,
          index % 3 === 0 ? 1440 : index % 3 === 1 ? 780 : 1200,
          index % 3 === 1 ? 1688 : 900,
          index % 2 === 0,
          ['#7c6cf0', '#4cc38a', '#e2a336', '#3b82f6', '#ec4899'][index % 5]!,
        ),
      ),
    ),
    reply('m-att-14', at(4), '第 4 步之后的弹窗没有出现在截图里。'),
    user('m-att-11', at(3), '还有两张图，一张在项目外，一张这台电脑上已经找不到了。', [
      image('flow.png', 1200, 760, false, '#ef4444'),
      { url: '/Users/demo/Desktop/outside-project.png', originalName: 'outside-project.png' },
      { url: '/workspace/cindy/screenshots/removed-long-file-name-final-v2.png', originalName: 'removed-long-file-name-final-v2.png' },
    ]),
    reply('m-att-12', at(2), '第一张已读到，另外两张需要你确认。'),
  ];
}
