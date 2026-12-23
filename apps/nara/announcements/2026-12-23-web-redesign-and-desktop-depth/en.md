---
title: Redesigned Layout, Home Desk, Workspace Review & Automation Editor
summary: RunCindy Web introduces a unified sidebar, a redesigned Home desk, sharper mobile navigation, and desktop-depth workflows—including Changes and Files review, turn undo, Plan mode, Goals, Rewind, Git worktree launches, detailed PR cards, an automation editor with templates, and safe bulk actions—plus accurate iOS browser device detection.
---

RunCindy Web brings its biggest redesign and capability upgrade yet, closing the gap with the desktop app across navigation, review, session control, and automations (some workspace, rewind, worktree, and automation-editing features require updating Cindy on the connected computer):

- **Unified sidebar, new Home desk & refined mobile layout**:
  - Desktop merges navigation and the thread list into one streamlined sidebar with compact single-line rows and relative ages (plus a **Show previews** toggle when you want excerpts back).
  - The new **Home** desk gathers the quick composer, **Need you** and **Running** task cards (or **Recent** when everything is quiet), an upcoming **Automations** timeline, and **Devices** with live CPU, memory, and disk meters alongside latency bars.
  - On phones, lists open full-screen with a cleaner two-line task header, an overflow menu for secondary actions, and layered Back navigation.
- **Workspace Changes & Files, turn undo, and Git worktree launches**:
  - Open **Changes** (**Uncommitted**, **Branch**, and **Commits** diffs) and **Files** (browse folders, filter **By name** or search **By content**, and preview inline or in a dedicated tab) directly inside a task, alongside cleaner tool diffs and per-turn **Undo changes** / **Reapply changes** once a task stops.
  - Launch new tasks in a fresh Git worktree from a chosen branch (with an initial message), while selected branches and plan mode stay bound to their drafts.
- **Desktop-depth conversation controls, rewind & in-thread navigation**:
  - Toggle **Plan mode** to approve a plan before execution, run multi-turn **Goals** with optional turn limits (pause, resume, wake, or clear), **Steer** into a running turn or **Pause sending**, reference workspace files and folders with `@`, and trigger **Review**, **Compact context**, **Clear context**, or **Continue in a new session**.
  - Use **Rewind to here** (optionally restoring modified files) or edit and resend earlier prompts, jump via **Your messages**, search within the conversation (**Find**), and inspect subagent runs and background commands.
- **Clearer PR signals and expandable PR details**:
  - Compact surfaces—Home cards, sidebar rows, and task headers—prioritize the most urgent PR signal per task (with a count when multiple PRs are linked). Open the right sidebar to see each PR and expand its card for the repository and branch (with one-click copy), individual check runs and durations, comment and unresolved counts, reviewer approvals, and merge or conflict readiness.
- **Automation timeline, web editor, templates & project approval**:
  - Inspect scheduled runs on a visual timeline and run history (**Failures only**, delete individual runs, and **Mark all read**). Create, edit, duplicate, or rename automations directly on the web, start from built-in **Templates**, and review or **Approve** project-defined automations (project-defined, buddy-managed, and script automations stay desktop-edited, and desktop-only triggers such as webhooks or PR triggers are preserved when editing).
- **Projects view, safe bulk task actions & always-visible permission control**:
  - Track project activity and archive finished threads from the **Projects** view. Multi-select threads in the sidebar to **Mark read**, **Pin / Unpin**, **Archive** (with **Undo**), or **Unarchive**; bulk archiving safely skips and explains tasks that are active, queued, waiting, tied to an active automation, or holding uncommitted changes in a managed worktree.
  - The permission control now stays visible even when default auto-approval is on so you can inspect or adjust permissions at any time, and when Auto is the default and supported by the chosen engine, a previously remembered Full Access choice is not applied silently to new threads.
- **Accurate iOS and mobile browser device labels**:
  - Fixes iOS browsers that identify as iPhone, iPad, or iPod being mislabeled as `macOS` in device lists (now accurately shown as `iOS`), and properly recognizes mobile Chrome, Firefox, and Edge.
