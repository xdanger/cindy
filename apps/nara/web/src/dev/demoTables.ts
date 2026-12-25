import type { RawMessage } from '../types';
import type { DemoThreadRecord } from './demoSeed';

const SESSION_ID = 'sess-tables';
const MINUTE = 60_000;

const HANDOVER = `### 还剩 5 步，约 5 分钟

权限保持**完全访问**，继续用这个任务：

| | 谁 | 做什么 | 应该看到 |
| --- | --- | --- | --- |
| 1 | 你 | 发 \`hello\` | 正常回答，**上次就是坏在这里** |
| 2 | 你 | 发 \`answer slowly\`，会回答约 30 秒 | 正常说完 |
| | 同事 | 趁它还在回答时发 \`hello\` | 被拒绝，提示可能晚一点出现 |
| 3 | 你 | 退出 Cindy，再打开这个任务 | 之前的对话还在 |
| | 同事 | 先发 \`hello\` | 被拒绝 |
| | 你 | 再发 \`hello\` | 正常回答 |
| 4 | 你 | 取消共享，再发 \`hello\` | 正常回答 |
| 5 | 你 | 在「自动化」里新建一条，模型选 \`ruk\`，内容写 \`hello\`，点「立即运行」 | 得到一句 “Hello…” |

做完把第 2 步和第 5 步的结果告诉我。`;

const NARROW = `两种方式都能用，差别只在速度：

| 方式 | 耗时 |
| --- | ---: |
| 直连 | 38 ms |
| 中转 | 112 ms |

建议默认直连，连不上时再走中转。`;

const REGIONS = `各区域本周的中转情况如下，新加坡需要先处理：

| 区域 | 状态 | 负责人 | 请求量 | 成功率 | p50 | p95 | p99 | 重连次数 | 带宽峰值 | 部署版本 | 上次发布 | 备注 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |
| 东京 | 正常 | Clara | 1,284,310 | 99.98% | 21 ms | 64 ms | 118 ms | 312 | 4.2 Gbps | \`2026.12.3\` | 12 月 21 日 | 无 |
| 新加坡 | 降级 | Dash | 986,204 | 98.71% | 48 ms | 231 ms | 640 ms | 4,870 | 3.1 Gbps | \`2026.12.1\` | 12 月 14 日 | 上游线路丢包，已切换一半流量到东京，等运营商回复后再切回 |
| 法兰克福 | 正常 | Unity | 742,918 | 99.95% | 26 ms | 71 ms | 133 ms | 401 | 2.7 Gbps | \`2026.12.3\` | 12 月 21 日 | 无 |
| 弗吉尼亚 | 正常 | Clara | 2,031,557 | 99.97% | 19 ms | 58 ms | 109 ms | 528 | 6.8 Gbps | \`2026.12.3\` | 12 月 22 日 | 周三扩容一次 |
| 圣保罗 | 观察 | Dash | 318,406 | 99.42% | 63 ms | 188 ms | 402 ms | 1,206 | 1.1 Gbps | \`2026.12.2\` | 12 月 18 日 | 晚高峰延迟偏高 |

新加坡恢复前，先不要发布新版本。`;

const NESTED = `1. 列表里的表格留在列表的宽度内：

   | 区域 | 状态 | 负责人 | 请求量 | 成功率 | p95 | 带宽峰值 | 部署版本 | 上次发布 |
   | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |
   | 新加坡 | 降级 | Dash | 986,204 | 98.71% | 231 ms | 3.1 Gbps | \`2026.12.1\` | 12 月 14 日 |

> 引用里的也一样：
>
> | 方式 | 耗时 |
> | --- | ---: |
> | 直连 | 38 ms |`;

/** Tables of every width a reply holds: a few short columns, a full row of text, more than fits. */
export function buildDemoTablesRecord(now: number, online: boolean): DemoThreadRecord {
  const at = now - 9 * 60 * MINUTE;
  let seq = 0;
  const row = (message: Omit<RawMessage, 'id' | 'createdAt'>): RawMessage => {
    seq += 1;
    return { ...message, id: `m-tb-${seq}`, clientId: `m-tb-${seq}`, createdAt: at + seq * 30_000 };
  };
  const answer = (content: string) => row({ role: 'assistant', content, agentMeta: { turnCompleted: true } });
  return {
    thread: {
      id: `runner-studio::${SESSION_ID}`,
      sessionId: SESSION_ID,
      executorId: 'runner-studio',
      executorName: 'MacBook Pro · Studio',
      executorOnline: online,
      title: 'Relay regions and handover steps',
      preview: '新加坡恢复前，先不要发布新版本。',
      workingDir: '/workspace/atlas',
      projectDir: '/workspace/atlas',
      projectName: 'atlas',
      agentKind: 'cc',
      model: 'claude-opus-5-6',
      providerId: 'anthropic',
      effort: 'high',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: at,
      updatedAt: at + 10 * MINUTE,
    },
    inTurn: false,
    pendingInteractions: [],
    messages: [
      row({ role: 'user', content: '共享任务还要验证哪几步？' }),
      answer(HANDOVER),
      row({ role: 'user', content: '直连和中转差多少？' }),
      answer(NARROW),
      row({ role: 'user', content: '列一下各区域这周的情况。' }),
      answer(REGIONS),
      row({ role: 'user', content: '只看新加坡。' }),
      answer(NESTED),
    ],
  };
}
