---
title: Wide Tables in Margin Space, Pinned Buddy Divider & Clearer Errors
summary: RunCindy Web now expands wide reply tables into surrounding margin space with fade-and-arrow paging, separates pinned buddies in the sidebar strip while restoring panel width on cancelled drags, and explains refused model switches plus four more attachment failure reasons in your language.
---

RunCindy Web brings three reading and usability improvements:

- **Wide tables expand into margin space with smooth paging**:
  - Tables in assistant replies keep the text column as their minimum width and automatically expand into the blank space beside the text (first right, then left) whenever more columns need room, adapting live to sidebar, right-panel, and window width changes while keeping room for the jump-to-question rail. While a table is still streaming, its left edge stays steady and expands once when finished.
  - Short cells no longer break mid-word, while longer cells wrap comfortably. When a table still exceeds available width, it scrolls horizontally without a visible scrollbar; any side with hidden columns fades out with **Show earlier columns** / **Show more columns** paging arrows for mouse and touch, plus keyboard arrow-key scrolling when focused. Tables inside lists, blockquotes, collapsible blocks, group bubbles, and file previews stay inside their containers with the same scrolling and cues (tables inside answer components keep desktop styling).
- **Clearer pinned buddies and safer panel-resize drags**:
  - In the sidebar Buddy strip, a subtle vertical divider now separates pinned buddies from unpinned ones (hidden while hover or an open drawer temporarily holds a mixed order), and hover tooltips plus screen-reader labels announce pinned buddies as **Pinned**.
  - If a left or right panel resize drag is cancelled by the system, the panel restores its original width instead of saving the in-progress width.
- **Clearer explanations for refused model switches and attachment failures**:
  - When a model switch is refused because current context usage cannot be verified against the target model, RunCindy Web now explains that the model was not switched and what to do next (including the current and target model names when provided); if a queued model choice is refused, it prompts you to pick a model again before sending.
  - Four additional attachment transfer failures—empty download, download failure, interrupted transfer, and temporarily unavailable attachment service—now display clear localized guidance instead of raw error codes.
