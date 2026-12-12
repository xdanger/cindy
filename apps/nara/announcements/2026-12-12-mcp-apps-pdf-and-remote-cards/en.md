---
title: Interactive MCP Apps, Inline PDFs and Remote Action Cards
summary: Run interactive MCP Apps in an isolated sandbox, preview PDFs up to 30 MiB inline, and complete feedback, input handoff and plugin setup cards on the web.
---

RunCindy Web adds three major interactive capabilities along with smoother tool previews and reconnect recovery:

- **Interactive MCP Apps and plugin pages**: MCP App cards and full-page plugin views now run directly inside an isolated, cookie-less sandbox with live theme syncing, fullscreen mode and reload, rather than showing a text-only fallback. Shared tasks stay read-only for non-owners, and older desktop hosts prompt you to update Cindy Desktop.
- **Inline PDF preview**: PDF files up to 30 MiB now open directly in file preview tabs—including PDF chips from message attachments and tool outputs—with page controls, zoom, **Fit width** and **Fit page**, selectable text, password unlock for encrypted files, and instant download.
- **Remote interactive cards**: When the host computer supports them, three interactive cards can now be completed right in RunCindy Web (with clear handoff to Cindy Desktop when needed):
  - **Public feedback confirmation**: Edit the draft, switch attribution identity and confirm submission with drafts preserved.
  - **Remote input handoff**: Submit credentials or verification codes over end-to-end encrypted forms, copy or open device codes, tap and type on target window screenshots, scan QR codes, or open live view when enabled, leaving a completion record in the conversation.
  - **Plugin setup**: Submit secrets, connection fields and OAuth device or browser flows over end-to-end encryption, while desktop-only steps and local loopback callbacks still guide you to Cindy Desktop.
- **Inline expansion for collapsed live tool calls**: While a task is running, clicking a tool call shown in the collapsed live-preview strip now expands its details right in place (loading them on demand when needed) without opening the entire work fold.
- **Reconnect recovery and Agent-Net guidance**: Reconnecting to a computer now refreshes stale model catalogs and capabilities automatically so the model picker recovers cleanly. When a browser’s Agent-Net identity conflicts with the cloud record, a clear banner explains how to rejoin or remove the older browser entry in **My Devices** on another device.
