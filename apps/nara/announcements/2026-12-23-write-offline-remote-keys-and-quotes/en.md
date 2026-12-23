---
title: Write & Send Offline, Remote Desktop Key Swap, Group Quotes & Icon Nav
summary: RunCindy Web now lets you keep typing and sending while offline with automatic ordered delivery and Withdraw, swaps Cmd and Ctrl automatically for cross-OS remote desktop sessions, adds group message selection quotes and clear failure notices, and introduces compact icon navigation, a rounded phone card drawer, broader automation host support, shared-task author labels, and a shield icon for auto-approval.
---

RunCindy Web delivers seven upgrades across offline messaging, remote desktop, group chats, navigation, and reliability:

- **Keep typing and sending while offline**:
  - Across tasks, group chats, and new tasks (including attachments), a dropped connection no longer greys out the composer. Messages that cannot go out yet stay in place with a **Waiting to send** marker, survive page reloads without tabs overwriting each other, and send automatically in order once your computer is reachable.
  - Click the waiting marker beside a message and choose **Withdraw** to bring the message and its attachments back into the composer (in tasks, if it may already have reached your computer, RunCindy Web asks the computer to drop it and alerts you if it was too late; in group chats, where remote cancel is unavailable, it warns when the message may already have arrived).
  - You can also start new tasks offline: when no computer is online, the device picker lists known computers (provided this browser has previously loaded their model list; on a first offline visit, Send unlocks once a computer answers). The new task appears immediately for follow-ups, and withdrawing its only message reopens the form as you left it.
  - Tasks, buddies, and groups with unsent messages show clear marks, and a sidebar counter lets you jump between them. A refusal or five unanswered tries marks a message failed and holds items queued behind it (unanswered worktree creations wait for you to press **Resend** instead of auto-retrying, and slash commands like `/clear` are refused offline rather than queued).
- **Cross-OS Cmd and Ctrl swap in Remote Desktop**:
  - When controlling a remote computer on a different OS where only one side is a Mac (including input handoffs), Cmd and Ctrl now swap automatically so copy, paste, and undo follow local muscle memory (phones, tablets, and unrecognized OSes are untouched, and browser-reserved shortcuts such as `Ctrl+W` remain with the browser).
  - A **Swap Cmd and Ctrl** toolbar toggle appears whenever applicable and is remembered per computer; toggling, disconnecting, losing focus, or resizing leaves no stuck modifiers, while the extra-keys bar keeps sending the remote keys as labeled.
- **Group chat selection quoting and clear failure notices**:
  - Highlight text in any group message and click **Add to chat** to quote it in the composer with author attribution (removable, split by author when spanning multiple senders; long received quotes fold, and quotes restore when editing a failed send). Exceeding the character limit disables Send with a clear notice.
  - Group failure, plan, and capability notices now use localized explanations instead of raw internal codes, pointing to the right settings page when a model is unavailable (plain-text notices supplied directly by the host stay as written).
- **Shared-task author labels and clearer task warnings**:
  - Messages from other members in shared tasks display the sender's name across the transcript, pending queue, and unsent items (omitted when only an internal ID is present) and are excluded from **Your messages** and `↑` prompt history.
  - Deleting a coordinated lead task warns that coordination continues and Workers may keep running (shown alongside worktree warnings when both apply); recovery timeouts, Codex authorization failures during recovery, and Pi exiting before returning a tool result all show clear localized explanations.
- **Compact icon navigation, rounded phone drawer & unified "task" wording**:
  - The desktop sidebar header condenses Tasks and Automations into a compact icon switch (status dots sit beside the glyph and tooltips spell out the status) with **New task** as an adjacent icon button. **Projects** moves into the account menu consistently across desktop, the collapsed rail, and phones (including a fix so Projects opens reliably from the phone account menu).
  - Phones bring back the rounded card drawer with right-side breathing room—dismiss by tapping outside, swiping left, tapping Close, or pressing Back—and buddy filter chips no longer clip **Need you**. Eight non-Chinese UI locales unify "thread" into "task" (while external chat threads and PR review threads keep their original terms).
- **Save automations on every host and readable multi-day schedules**:
  - Standalone hosts that do not support desktop notifications now hide that toggle instead of failing to save (Feishu and WeCom notifications stay unaffected), and hosts without Claude Code probe Claude Code, Codex, and Pi in turn so automations create and edit cleanly.
  - Multi-weekday schedules display in localized readable text in lists instead of raw cron expressions.
- **Shield icon for auto-approval and clock-skew reconnect**:
  - Auto-approval now uses a checked-shield icon in the permission picker and composer toolbar instead of sparkles, making "the agent reviews actions for you" clear at a glance.
  - When a computer's clock is skewed by more than 90 seconds, RunCindy Web now retries connecting once after calibrating clock offset so direct and encrypted connections recover instead of staying stuck on fallback relay.
