---
title: In-Place Resend, Steady Voice Dictation & Smarter Relays
summary: RunCindy Web now keeps failed messages in place with Resend, Edit, and Delete actions, fixes cursor jumps during voice dictation and streaming IME input, improves restricted-network fallback, and distinguishes Relay · TURN from Relay · WS in device status.
---

RunCindy Web brings four upgrades to sending, typing, and connecting across tricky networks:

- **Failed messages stay in place with Resend, Edit, and Delete**:
  - Across threads, group chats, and unsent inputs kept by your computer, a message that fails to send now stays right where it was written with a red `!` button beside the bubble instead of bouncing back into the composer. Click it to see the failure reason (when available) and choose **Resend**, **Edit** (when editable), or **Delete**.
  - Locally saved failures survive page reloads (scoped to their conversation and account, and cleared when you sign out; unsent messages kept by your computer remain on that computer). **Resend** reuses already-uploaded attachments and prevents duplicate posts when an earlier delivery was uncertain; if a resend fails again, it moves to the end.
  - **Edit** brings the message back into the composer (stashing your current draft in threads, or keeping it right after the restored text in group chats). While your computer is offline, **Resend** and **Edit** are disabled, while local failures can still be deleted.
- **Steady cursor during voice dictation and streaming IME input**:
  - Fixes random cursor jumps and scrambled word order when using voice dictation (such as WeChat Input Method on iPhone Safari) or streaming IMEs across both thread and new-thread composers.
  - Slash command hints and background device updates no longer disrupt active composition or steal focus while you type.
- **Faster, steadier connections on high-latency or restricted networks**:
  - On high-latency links or networks that block standard direct traffic (such as in-flight Wi-Fi or strict firewalls), RunCindy Web now automatically falls back to encrypted relay over port 443, gives slow handshakes more room to finish, and settles faster instead of timing out repeatedly.
- **Clearer device route labels: `Relay · TURN` and `Relay · WS`**:
  - In **Status → Devices**, the device status popover, and their tooltips, relayed connections now distinguish **Relay · TURN** (blue icon) from **Relay · WS** (amber icon) alongside **Direct** (green icon), falling back to plain **Relay** whenever the relay type is unknown.
