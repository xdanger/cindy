---
title: Multi-Display Window Follow, Localized Team Roles, and Backup Credit Indicators
summary: Remote Desktop automatically follows the active window across Mac displays without reconnecting; team member names now localize and disambiguate consistently, spent quotas with backup credits stay neutral instead of turning red, and model-change dividers show provider switches.
---

RunCindy Web adds active-window display following for Remote Desktop, along with clearer team member names, backup quota indicators, and provider-aware model dividers:

- **Multi-display active-window follow in Remote Desktop**:
  - **Seamless display switching**: When controlling a multi-display Mac whose host supports active-window tracking, RunCindy Web automatically follows the active window across screens without disconnecting your session.
  - **Follow toggle & quick jump**: A new **Follow active window** toggle sits beside the display buttons in the toolbar. While following is paused (after picking a display manually or toggling follow off), if a subsequent action focuses a window on another display (such as switching apps with Command-Tab), a compact bottom bar shows **Window on …** so you can jump there in one click or press **Move here** to bring the window to the current screen.
- **Localized, distinct team member names**:
  - **Consistent naming everywhere**: Built-in team roles (**Develop**, **Review**, **Test**) now display in your interface language across the sidebar, header, archive confirmation, and message link chips instead of raw English slugs. Buddy-backed members show the buddy’s name (adding the role when the same buddy fills multiple slots), and duplicate roles show their number or tag so you always know which member you are archiving.
  - **Search & editing parity**: Sidebar search matches both the displayed localized name and original title, user-renamed titles stay untouched, and typing a localized built-in role name when creating or editing maps cleanly to that built-in role.
- **Backup quota indicators & provider-change dividers**:
  - **Credits behind a spent quota**: When an account’s usage window hits 0% but still has **Credits** or a **Prepaid balance**, the **Thread details** sidebar and model picker stay neutral instead of turning red and show a credits or wallet icon (single accounts display the remaining amount beside **Quota** in the sidebar; pools and model picker rows show it on hover, while accounts without backup funds or in cooldown keep their existing status).
  - **Providers in model-change dividers**: Model-change dividers now show both provider and model whenever the provider changes (falling back to distinct IDs if two providers share a name, and resolving names against each side’s recorded computer for cross-device threads), while model-only switches stay compact.
- **Plurals, folder matching, and device update hints**:
  - Fixed singular counts across English, German, French, Spanish, and Portuguese (covering reconnect totals, changed and generated file counts, plugin approval file counts, and voice call turns).
  - Folder pickers, project search, and working-directory filters now normalize Unicode forms during comparison so matching accented or kana folder names find the existing folder instead of offering to create a duplicate.
  - Buddy settings update notices now name the exact computer that needs a Cindy update instead of saying “this computer.”
