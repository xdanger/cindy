---
title: Connecting, Not Offline
summary: When you open RunCindy Web, your tasks show that they are connecting instead of briefly claiming your computer is offline.
---

A few fixes make RunCindy Web calmer right after you open it:

- **Connecting, not offline**: Until a computer's status arrives, its tasks show "Connecting to …" in the message box instead of saying the computer is offline, and their rows in the sidebar no longer turn gray. If no status arrives within about 20 seconds, the computer shows as offline as before.
- **Side chats show only their own messages**: A side chat that moved into your task list now opens with just its own conversation. The parent task's messages no longer appear above it, and loading earlier messages stops where the side chat began.
- **Remote desktop errors stay in their tab**: If the remote desktop tab fails to load, it shows "Couldn't load remote desktop" with **Retry**, and the rest of the thread keeps working.
- **Fewer stalls after reconnecting**: When two connections to a computer start at the same time, the one that gets closed now keeps receiving for a moment, so replies already on their way still arrive and fewer requests hang until they time out.
