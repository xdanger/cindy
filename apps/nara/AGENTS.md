# Nara (`apps/nara`) 开发与 UI 准则

## UI 设计原则

### 简洁
1. **减法与合并**：能没有的元素就不要；能合并的入口或页面不要拆分（如状态与调试统一收口到 `Status` 的多 Tab 页，设置项收口到 `/settings/*`）。
2. **图标优先**：能用图标表达清楚的控件不配文字，使用图标 + `hover` tooltip（如外观切换仅保留 3 个图标按钮，不加文案和多余外框）。
3. **文案最精简**：必须出现文案时只保留核心词，不写解释性长句或重复说明。

### 质感
1. **进度动效**：任何有进度、运行中或后台处理的状态，都要配克制的小动画（并兼容 `prefers-reduced-motion`）。
2. **信息可视化**：复杂状态与诊断数据（设备拓扑、延迟、同步趋势、调用过程等）优先用可视化结构呈现，而不是堆纯文本。

## 产品与工程不变量

- **设备无关的任务列表**：任务列表不按 Runner 筛选、分组或折叠；仅在新建任务选择执行设备时列出在线设备；没有任何设备在线时改为列出已知设备，任务等设备恢复后开始。
- **静默后台刷新**：不暴露面向用户的手动刷新按钮；刷新全部静默进行，诊断细节收口到 `Status → Sync`。
- **全站 URL 路由**：每个页面、Buddy、会话、Status Tab 与设置分区都必须对应独立可分享的 URL（[router.ts](web/src/router.ts)），刷新保持原位。
- **多语言与术语一致**：所有 UI 文案通过 [i18n](web/src/i18n/index.tsx) 落地，默认匹配浏览器语言，未匹配回退英文（`en`），禁止中英混杂。
- **可扩展快捷键**：所有全局快捷键统一在 [shortcuts.ts](web/src/shortcuts.ts) 声明并暴露到 `/settings/shortcuts`。
- **答案组件跟随桌面端**：`cindy-ui` 的解析与求值只用 `@cindy/maker-shared/rich-answer`；[RichAnswer.tsx](web/src/components/RichAnswer.tsx) 与 [rich-answer.css](web/src/rich-answer.css) 移植自桌面端 `apps/desktop/src/renderer/components/chat/` 下的同名文件，合并 upstream 后对照桌面端的改动同步过来。
- **更新公告**：按 [announcements/README.md](announcements/README.md) 的目录制多语言格式编写；封面图跨语言共用，禁止嵌入内容型文字（仅允许美术性装饰文字）。

## 部署配置

- 站点和沙箱域名只来自 Wrangler 配置里的 `PUBLIC_ORIGIN` 与 `SANDBOX_ORIGIN`（由 [deployment.ts](worker/deployment.ts) 校验），Worker、网页包和 `_headers` 共用；代码里不写死官方域名。两者必须是不同主机名，否则沙箱失去隔离。
- `wrangler.runcindy.jsonc` 是官方站点，`wrangler.jsonc` 是给自部署的模板，绑定和迁移必须一致（有测试把关），新增时两份一起改。
- 本地构建用 `pnpm --filter @cindy/nara build --local`；对官方站点构建、试部署或部署时设 `NARA_WRANGLER_CONFIG=wrangler.runcindy.jsonc`，所有 `cf:*` 命令都认这个变量，`cf:deploy` 会先重新构建，避免网页包和 Worker 用到不同配置。缺少域名时，构建失败，线上页面和健康检查返回 503 并说明缺什么。

## 演示模式

- 开发服务器（`pnpm --filter @cindy/nara dev:web`）的地址加 `?demo=1` 时，由 [demoRuntime.ts](web/src/dev/demoRuntime.ts) 代替真实宿主；实例挂在 `window.__naraDemo`，浏览器脚本可用它的 `emit()` 推送宿主事件，用 `setOnline(false)` / `setOnline(true)`（或开发者工具的离线开关）断开和恢复连接，用 `withdrawQuestion(requestId, reason)` 撤回待答问题。发送内容含 `#offline` 时首次投递会断线重试，含 `#refused` 时首次投递会被拒绝。
- 新增运行时方法时，同时在 demoRuntime 与 [browserRuntime.ts](web/src/net/browserRuntime.ts) 的跟随标签页代理里实现，并补上能展示新界面的演示数据。
- 界面改动在开 PR 前，于演示模式的真实浏览器里检查浅色与深色、桌面宽度与约 380px 窄屏。

## Branch and Merge Workflow

- Keep `main` and `origin/main` as `--ff-only` mirrors of `upstream/main`; never commit directly.
- Use `nara` / `origin/nara` as the long-lived dev trunk. Sync upstream via `git merge --signoff upstream/main` (prefer a sync PR into `origin/nara` with a merge commit so `nara-ci` runs before `nara-deploy` deploys production); never rebase or force-push `nara`.
- Branch short-lived work off `origin/nara` in dedicated `.worktrees/<name>` worktrees and merge via PR into `origin/nara`.
- After finishing a Nara change (unless told to stop locally), ship end to end without waiting for approval:
  1. Run local `codex review` and fix valid findings.
  2. Open a ready-for-review PR into `origin/nara`.
  3. Shepherd the PR (`pr-shepherd`) through CI, review comments, merge, and cleanup of the feature branch/worktree without switching other worktrees onto `nara`.
  4. Verify deployment: merging to `origin/nara` triggers `nara-deploy` (`runcindy.com`); wait for it to pass and confirm `https://runcindy.com/proxy/health` succeeds.
  5. Update local `nara` in whichever worktree has it checked out (`git pull --ff-only origin nara`), skipping if dirty or unable to fast-forward.
- Upstream shared changes (`apps/desktop`, `packages/*`) early from `upstream/main`; once confirmed landed and superseded upstream, take `--theirs` on those files during `nara` merges, otherwise reconcile both sides.
- For graduation, run a final merge sync with `upstream/main`, then open an upstream PR either directly from `nara` (squash) or from a clean topic branch branched off `upstream/main`.
