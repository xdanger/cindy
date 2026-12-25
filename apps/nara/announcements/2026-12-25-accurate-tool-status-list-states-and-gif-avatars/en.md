---
title: Accurate Tool Status, Honest List States, GIF Avatars & File Search
summary: RunCindy Web now reflects real tool and background command outcomes with exit codes, distinguishes loading, failed, and empty device and automation lists while fixing IME Enter in remote input cards, and adds buddy GIF avatar display plus normalized search for Japanese, Korean, and accented filenames.
---

RunCindy Web brings three accuracy and usability improvements:

- **Reflect real tool-call and background-command outcomes**:
  - Tool calls now trust the actual result recorded by your computer instead of guessing from output text, so successful commands that happen to print `Error:` are no longer flagged red (older hosts without this field keep the previous text fallback).
  - Background commands that exit with a failure are now marked failed with their exit code, while manually stopped commands are not marked failed. Open tasks update live when a command finishes without reopening, and replayed older updates no longer drop known exit codes (folded turn summaries still omit background-command failure status until expanded).
- **Distinguish loading and failed device/automation lists, and fix remote IME Enter**:
  - **Status → Devices**, the Automations sidebar, and the Automations overview now distinguish **Loading devices…** / **Loading automations…**, **Couldn’t load devices** / **Couldn’t load automations**, and truly empty lists instead of reporting no devices or no automations while unread, failed, or when every device is offline. Once a device recovers, the full automation list refreshes automatically to clear the error state, and older responses never overwrite newer results.
  - Pressing Enter to confirm IME composition text in remote input cards no longer submits the card prematurely (including in Safari).
- **Display buddy GIF avatars and match composed/decomposed filenames**:
  - Buddy GIF avatars configured on desktop now display directly in RunCindy Web instead of falling back to initials. GIFs larger than 2 MiB skip offline caching, so reopening while that device is offline still falls back to initials (uploading GIF avatars from the web is not supported yet).
  - `@` file search in the composer and filename search in the Files panel now match Japanese, Korean, and accented filenames regardless of how the filesystem stores composed or decomposed characters (common on macOS), ranking matches to your typed spelling first while inserting the exact path on disk (file content search is unchanged).
