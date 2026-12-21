---
title: Calmer Thread Reading, Steady Replies & Instant Buddy Avatars
summary: RunCindy Web now collapses messages from other threads to a single line with a bounded scrollable reading box, eliminates flicker and scroll jumps when replies finish streaming, and shows cached custom buddy avatars right away across reloads.
---

RunCindy Web brings three refinements for calmer reading and snappier reloads:

- **Collapsible messages from other threads with a bounded reading box**:
  - Messages from collaborating teammates (Lead / Worker) or another thread now collapse by default to a single line showing the sender icon, name, status indicator, and a button to open the source thread—keeping long handoffs from stretching the conversation.
  - Expanding a message opens it inside a rounded, height-bounded scroll box. Scrolling inside the box does not accidentally trigger loading older history, and manual expansion brings the box into view while keeping the outer thread scroll steady.
  - Collapsed messages automatically expand when matched by in-page search (`Ctrl/⌘+F` in supported browsers) or opened via a message link. Attachments stay visible while collapsed, while inline images load on demand once expanded.
- **Flicker-free, steady replies when streaming finishes**:
  - When a reply finishes streaming and settles into thread history, the text and expanded content no longer blink out or re-render.
  - Whether you are following the bottom of the thread or reading partway up a long reply, your scroll position stays steady with no sudden jump at the end of a turn.
- **Instant custom buddy avatars across reloads**:
  - Custom buddy avatars are now stored in your browser's local cache, so reloading the page, reopening the installed app window, or viewing buddies whose device is temporarily offline shows their avatars immediately—without flashing an initial placeholder first.
  - Updated avatars fetch and refresh automatically, and cached avatars are cleared when you sign out, switch accounts, or remove a device.
