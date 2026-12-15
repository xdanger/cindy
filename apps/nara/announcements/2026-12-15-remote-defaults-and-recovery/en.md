---
title: Remote Team Model Defaults, Automatic Queue Unlock Recovery, and Reliable File Transfers
summary: Starting a team or adding a remote member now shows and applies your configured remote default model and reasoning effort; interrupted queue-edit unlocks recover automatically on reconnect; and slow remote file fallback uploads get full transfer timeouts.
---

RunCindy Web improves reliability across cross-device team collaboration, queued message editing, and remote file transfers:

- **Configured defaults for remote team members**:
  - When starting a team or adding a member on another **Device**, the **Model** selector’s default option now displays and applies the configured remote default model and reasoning effort from collaboration settings.
  - Switching between execution devices preserves each device’s manual model choice and handles offline or reconnected devices cleanly.
- **Automatic queue-edit unlock recovery after disconnects**:
  - If your computer goes offline or the connection restarts while you exit editing a queued message, RunCindy Web automatically retries and releases that edit lock once reconnected or synced—even after you leave the thread—so messages stop getting stuck in the queue. Stale locks now abort quietly instead of showing untranslated errors.
- **More reliable slow remote file previews and downloads**:
  - When remote file previews or downloads fall back to upload transfer, RunCindy Web now uses the full transfer timeout (including matching budgets across follower tabs) so slower computers can finish uploading larger files cleanly.
