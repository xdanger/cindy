---
title: Interactive Plugin Cards and Per-Turn Change Summaries
summary: Plugin results now render as live interactive cards, each turn summarizes file diffs and generated files inline, and system, message-origin, and session control cards arrive on the web.
---

RunCindy Web now brings native plugin cards, per-turn file summaries, and structured system and session cards right into your conversations:

- **Native interactive plugin cards**: Plugin tool results now render as native structured cards instead of plain text—covering GitHub Actions runs, pull request status and follow-up settings, email previews with send countdowns, form summaries, and spawned child cards. Visible cards sync silently in the background and support toggles, segmented choices, confirmation dialogs, text prompts, model selection, links, and one-click copy (copy and links remain available while offline, while host-backed actions lock until the computer reconnects).
- **Per-turn file changes and generated files**:
  - **File changes summary**: Completed turns that edit files now display a collapsible summary with file counts and added/removed line stats; expand it to inspect inline diffs with line numbers or open modified and added files directly in a preview tab.
  - **Generated files strip**: Files produced during a turn appear as a compact row of clickable chips for instant preview.
- **Structured system, message-origin, and handoff cards**:
  - **System cards**: Slash-command outputs (`/help`, `/cost`, `/context`, `/status`, `/pwd`, `/cmd`), code review statuses, voice call records, bot and companion tasks or direct messages, authorization notices, and Cindy Make check and build results now render as structured cards.
  - **External origin and plugin directives**: Messages arriving from external chat platforms such as Slack, Feishu/Lark, Discord, WeChat, or Telegram display a source header with expandable reply, group, or thread context, while plugin command and mention directives collapse into expandable pills.
  - **Session handoff cards**: Cross-session handoffs and session links render as clickable cards showing whether the target session was created, resumed, or already active alongside its last active time.
- **Session control cards above the composer**: Active tasks with remote session controls now surface status and action cards right above the composer, supporting inline confirmations for sensitive actions and links to related sessions while syncing silently in the background and keeping **Stop** accessible whenever the composer is locked.
