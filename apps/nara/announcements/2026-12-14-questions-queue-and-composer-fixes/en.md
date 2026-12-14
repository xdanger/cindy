---
title: Reliable Pending Questions, Deletable Locked Queue Items, and Composer Formatting Fix
summary: Keep pending questions intact while slow threads load and show HarmonyOS devices properly; allow deleting queued messages left edit-locked by another device; and strip stray closing delimiters from inline Markdown shortcuts in the composer.
---

RunCindy Web fixes several everyday friction points across conversations, queued messages, and the message composer:

- **Reliable pending questions & HarmonyOS device display**:
  - **Questions preserved while loading**: When opening a slow-loading thread, questions asked during the load are no longer dropped, and answered or dismissed questions no longer reappear. Newer revisions update in place while preserving card order so refreshes do not swap out the card you are reading.
  - **Cleaner cancelled downloads & HarmonyOS devices**: Cancelling a file download stops queued read requests from continuing in the background, and device lists now display **HarmonyOS** with a phone icon instead of a raw platform identifier and desktop icon.
- **Delete edit-locked queued messages**:
  - If another device disconnects or closes while holding an edit lock on a queued message, you can now delete that item right from the browser so the rest of the queue can proceed (editing, steering, and reordering remain disabled while locked, and narrow screens open the item menu with deletion enabled).
- **Clean inline Markdown formatting in the composer**:
  - Typing inline code, bold, italic, or strikethrough shortcuts in the message composer no longer leaves a stray closing backtick, asterisk, or tilde inside the formatted text.
