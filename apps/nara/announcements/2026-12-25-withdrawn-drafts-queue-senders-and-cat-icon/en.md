---
title: Preserved Withdrawn Drafts, Queue Senders, New Cat Icon & Offline Polish
summary: RunCindy Web now keeps in-progress answers when an agent withdraws a question so you can send them as additional information, labels who queued each message with OpenCode Go retry guidance, debuts the new yellow black-cat web app icon, and steadies offline automations and plugin-page activity.
---

RunCindy Web brings four new features and reliability improvements:

- **Keep your draft when a question is withdrawn**:
  - When an agent withdraws an unanswered question while you are still typing, the card no longer disappears along with your text. Instead it switches to **No longer needs an answer**, showing the withdrawal reason, original question, and your saved draft so you can click **Send additional information** or discard it (cards with no text still close immediately).
  - Kept drafts stay put when switching tasks without blocking the composer or Stop button, and they neither count toward **Need you** nor trigger repeat notifications. Withdrawals that happened while offline are recovered from history upon reconnect, and answers refused by your computer no longer drop your text (unsent drafts do not persist across a full page reload or moving the task to another device).
- **Name who queued a message and show OpenCode Go region guidance on retries**:
  - The task queue strip now labels the sender behind queued items (a Buddy, another task, a collaboration Lead or Worker, or an automation name) so they no longer look like messages you typed yourself. Queued Worker reports display their message body cleanly and show a warning icon when a report ended abnormally.
  - While a model request keeps retrying due to an OpenCode Go region restriction, a localized hint appears beneath **Retrying** telling you to select Global in your OpenCode workspace’s Privacy settings, and clears once output resumes.
- **New yellow black-cat web app icon**:
  - RunCindy Web adopts a high-contrast yellow black-cat (`>_`) icon across browser tabs, home-screen and Dock icons, notification icons, and the monochrome badge. The enlarged silhouette stays readable even at 16px tab size and matches neighboring apps in the Dock and circular crops (applies to the web app only; already-installed home-screen icons refresh on the operating system’s schedule and may need to be re-added).
- **Steadier offline automations and plugin-page activity**:
  - Opening an automation detail link while every device is offline no longer falsely reports that the automation was not found, silent background retries on the Automations overview no longer flash a full-page loading state, and signing out or switching accounts clears any stale load-failure state.
  - Plugin-page activity badges now stay accurate across concurrent updates and device offline/online transitions instead of getting stuck or disappearing.
