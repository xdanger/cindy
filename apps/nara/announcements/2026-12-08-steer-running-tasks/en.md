---
title: Steer Tasks While They Run
summary: See and stop background commands, move a task that is still running, and watch retries and automatic waits instead of false errors.
---

RunCindy Web now shows more of what a running task is doing, and lets you act on more of it:

- **Background commands**: When the agent leaves a command running, such as a dev server or a long build, a terminal icon with a count appears at the top of the thread. Open it to see each command and how long it has run, and stop the ones that can be stopped. Not every agent supports this yet.
- **Move a running task**: **Move to project** now works while a task is running. Choose **Move when this turn ends** or **Stop now and move it**. Keep this tab open until the task has moved.
- **Waits that continue on their own**: When your computer plans to continue a task by itself after the network returns or a usage limit resets, the thread now shows that wait, such as "Continues automatically when network returns", instead of a red error. **Cancel auto-continue** stops it.
- **Retries keep running**: While a model request is retried or switched to another source, the task stays running and shows progress such as "Retrying · 2/5" or "Trying another source". It no longer looks stopped.
- **Paused tasks resume**: A task paused partway through a run now shows as paused, and **Resume** continues it.
- **Tasks moved to another computer**: The original becomes read-only, with a link to open it on the other computer when this browser knows that computer, and the conversation shows a "Moved from … to …" divider.

Also in this update:

- **Workers**: When you add a Worker, you can choose its directory: the Lead's project (when it runs on the same computer), a new directory of its own, or another folder. The Lead's row lights up while its Workers run, and archiving a Worker that runs on another computer now works.
- **Answered questions sit at your reply**: An answered question card moves to where you replied, and your answer no longer shows twice.
- **A steadier sidebar**: When a task gets new activity and its project moves up, the rows you are reading stay put.
- **Models and usage**: Antigravity's models appear as **Google Gemini**. Tools that only route to other providers' models no longer show up as providers, and a pool of subscription accounts weighs each plan by its size, matching the desktop app.
- **Clearer errors**: Common automation failures are explained in your language. When a Buddy has no model to use, you get a link to pick one.
- **Smaller fixes**: Bullet lists pasted from rich text keep their nesting, file paths that contain `%` open the right file, and a file that stalls while loading over a slow connection can be fetched again through an upload instead of failing.
- **Pull request badges**: The state badge on a pull request card is redrawn in depth, and sways gently while its checks run.
