---
title: Steadier Task Lists, Calm Step Reading, Group Polish & Unified Search
summary: RunCindy Web now keeps quietly running automations in place in task lists, refreshes open completed steps in place without layout jumps, hardens group chat switching, scrolling, and mentions, and extends normalized multilingual search across the app with clearer attachment errors.
---

RunCindy Web brings four stability and reading improvements:

- **Keep tasks in place while an automation runs quietly**:
  - When an automation runs silently in the background, its task stays in its existing position with its previous timestamp across the task sidebar, Buddy task lists, and project lists instead of jumping to the top and dropping back afterward. It still shows as running and remains included in Running and time-range filters.
  - Starting a task yourself, sending a follow-up while it runs, or receiving new task activity still moves it to the top. Automatic runs on multi-agent lead tasks still rise to the top, and Home continues showing active runs (some standalone hosts may omit the automatic-run marker on initial list load until the next status update).
- **Keep opened completed steps still while a task runs**:
  - While a task keeps running and writing new messages, completed step groups you already opened no longer reload on unrelated messages or insert and remove the **Loading details…** row underneath what you are reading. The loading row now appears only on a group’s first open, while updates refresh in place.
  - Failed quiet refreshes retry automatically with backoff while the group stays open, the page is visible, and the device is online. Reconnecting or switching tasks resets the retry backoff immediately, and switching accounts clears cached step memory (older desktop hosts still re-read when new messages arrive, though open steps still refresh in place without jumping).
- **Smoother group chat switching, scrolling, join folding, and mentions**:
  - Switching groups or accounts now isolates messages, outbox state, quoted messages, composer drafts and attachments, and slowmode cooldowns so nothing from the previous group or account flashes or carries over.
  - Smooth scrolling after clicking **Jump to latest** and scroll-position clamping when message-list height shrinks no longer falsely trigger manual-scroll state. Consecutive join notices skip deleted entries instead of merging them, and Chinese multi-member join summaries now report the additional member count accurately.
  - `@` mentions sent from interactive answer cards now match against the full group roster before filtering out paused members and yourself, preventing fallback to a shorter matching name or routing to ineligible recipients. Filtering the group member list reveals avatars near the top right away.
- **Unified multilingual name search and clearer attachment errors**:
  - Building on `@` file search and the Files panel, the Command Palette, task and cached conversation search, Automations filtering, project and folder pickers, and Git branch filtering now consistently match composed and decomposed Japanese, Korean, and accented names (with matches to your typed spelling ranked ahead of normalized matches in Command Palette project results and Git branch filtering).
  - When an attachment cannot be read or can no longer be found, RunCindy Web now shows clear localized guidance (such as saving a copy to Downloads or another accessible folder before re-attaching) instead of raw error codes. Failed background commands also keep pull-request status refresh cues working.
