---
title: Live PR Sync, Mark as Unread, Instant Usage, and Smoother Management
summary: Mark active threads as unread from the context menu and keep inline and sidebar PR cards in real-time sync; open Usage instantly from background cache with folded low-quota pools, simplify buddy deletion, edit MCP URLs, and enjoy smoother video playback and tool progress.
---

RunCindy Web brings faster state syncing, instant Usage views, streamlined management, and more resilient media playback:

- **Mark as unread & live PR sync**:
  - **Mark as unread**: Right-click a completed, read active thread on an online device to **Mark as unread**. Marking the thread you are currently viewing holds its unread state while you stay on it, then clears automatically once you leave and return or send a message; threads marked unread on desktop also sync and clear cleanly on the web.
  - **Real-time PR sync**: Inline PR cards, the **Thread details** sidebar PR section, and its collapsed attention dot now stay in live two-way sync whenever a PR merges, checks change, or new PRs are linked.
- **Instant Usage & cleaner account pools**:
  - **Background cache**: Usage data warms silently in the background (isolated per account) so opening or reloading **Usage** renders right away without waiting on cold loads.
  - **Folded low-quota pools**: Collapsed multi-account provider groups now keep low-quota and exhausted accounts tucked inside the compact provider row—click the row whenever you want to expand every account.
- **Simpler buddy deletion & editable MCP URLs**:
  - **Streamlined buddy deletion**: Deleting an online buddy in **Buddy settings → Manage** no longer requires typing its full name; use the inline confirmation instead, and on updated hosts optionally check **Keep local project folder and automations** to retain its folder and automations as a regular project.
  - **Edit MCP server URLs**: In **Settings → MCP**, you can now edit the URL of an existing custom MCP server directly. If credentials are saved, RunCindy Web prompts you to remove the token and headers first, then confirms via **Change URL** before saving; switching accounts clears unsaved credential and URL drafts automatically.
- **Work progress, model switching, and resilient media**:
  - **Running background tools & video settlement**: Unfinished background tools stay visible outside collapsed work folds with the waiting tool name; on desktop widths, collapsed scheduled automation origins merge onto one line with adjacent collapsed work folds; video-generation replies now display **Video settlement pending**, **Video charge**, or **Video settled** in the message action bar with per-model hover details.
  - **Localized effort & clearer model errors**: Added localized labels for the **Persistent** reasoning effort tier and clear localized reasons when a route has no available sources (such as hitting its minimum quota reserve). When a plugin engine did not offer the selected model or an engine does not support per-message permission prompts, RunCindy Web explains why and offers a **Choose another model** shortcut when an eligible alternative is available (and hides dead retry buttons on incompatible permission policies).
  - **Safer model switching & transcript fixes**: Switching models right before sending no longer sends to the previous model, and superseded switches reconcile with a clear notice; opening the model picker quietly refreshes the available catalog, and fresh tasks default to a recommended model and effort level. Narrow-screen interactive cards no longer overlap when wrapping, image-only answered question cards restore properly from history, and team check-script follow-up summaries render safely as plain text.
  - **WebM playback & auto-recovery**: Browsers without native WebM support (such as Safari) can now play `.webm` video previews via on-demand MP4 transcoding while keeping original `.webm` downloads; remote images and videos fall back automatically on stalled transfers and retry on transient failures, returning to the tab, or coming back online, alongside steadier wake-from-sleep recovery and archived-thread follow-ups.
