---
title: Group Unread Jump, Smart @ Mentions, DeepSeek Balance & Plugin Task Status
summary: RunCindy Web now opens group chats at the first unread message and marks read only after you reach the end, disambiguates same-named group members with pinyin and nickname search for up to 1,000 members, displays official DeepSeek balances in Settings → Usage, and adds live plugin-task activity, origin group labels, smart group choice routing, and clear attachment refusal notices.
---

RunCindy Web delivers six updates across group chats, mentions, task status, usage visibility, and clearer error guidance:

- **Open group chats at the first unread message**:
  - Opening a group chat with unread messages now stops at the first unread message under a **New messages** divider instead of jumping straight to the bottom and marking everything read immediately (when unreads predate the loaded history, it lands on the oldest loaded message with the divider above it—open the desktop app for earlier backlog; the divider is omitted only when there is no earlier history and the entire group is unread; chats with nothing unread still open at the bottom). Late images and incoming messages keep your reading position steady until you scroll, jump, or send.
  - Read state is reported only once the host returns fresh data, the bottom is visible, and the tab is in the foreground (no scrolling needed when unreads fit in one screen). Cached chats re-position cleanly once fresh data arrives, failed chat loads retry automatically, and messages you sent from other devices no longer appear unread.
- **Disambiguate same-named group members and search @ mentions faster**:
  - Group `@` pickers, member lists, and message authors now show effective group names—appending the member name to tell same-named buddies apart and showing group nicknames with original names beside them in the picker.
  - `@` search matches pinyin, group nicknames, original names, and buddy members; typing `@` alone suggests recent participants first and labels **My buddy** and **Recent**. Keyboard navigation scrolls with your selection and stays on the same member if live messages reorder the list, while the mentionable member cap rises from 16 to 1,000 with lazy-loaded avatars for long lists.
- **Live plugin-page task status and origin group labels**:
  - Plugin-page tasks no longer appear stuck idle—they now display accurate **Running** and **Need you** states across the task list, Home, Projects, and filters, and count toward the app icon badge when waiting for you (running tasks do not add to the badge; running status clears while offline and refreshes on reconnect, while keeping running plugin-page tasks archivable and movable).
  - Tasks started by a buddy from a group chat now show their origin **Group** on hover cards, narrow-screen hints, and directly inside that buddy’s task list so same-named tasks from different groups are easy to tell apart.
- **Show official DeepSeek balances in Settings → Usage**:
  - Settings → Usage now displays official DeepSeek balances per currency (without converting or combining across currencies), showing which computer reported the balance and when, cached across reloads and switching to an offline icon if older than 15 minutes.
  - Accounts using only DeepSeek no longer see **No subscription accounts**, and when subscriptions run out while a positive balance was fetched within the last 15 minutes, the verdict now reads **Subscriptions are used up** instead of **Everything is used up** (older cached balances do not override the verdict).
- **Route group answer choices to the buddy that offered them**:
  - Clicking an answer option offered by a buddy in a group chat now addresses that buddy automatically—avoiding silent no-ops in mention-only groups and waking every buddy in all-reply groups.
  - Options that already name another member, everyone, an ambiguous name, or a disabled/departed member are left untouched.
- **Clear localized reasons when attachments, images, or a busy computer stop a send**:
  - Attachment transfer failures (covering eight specific failure modes—timeouts, HTTP 403/503, integrity checks, refused requests, unavailable sources, computer storage errors, and missing files—plus a general fallback), sending too many or oversized images at once, and shared computers still handling the previous message or stopping before send now show clear localized explanations stating that the message was not sent, why, and what to try next where applicable.
