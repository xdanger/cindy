---
title: Remote Plugin Pages, Settings, and Rich File Previews
summary: Manage plugins and open full-page plugin views from Settings; preview Excel sheets, Draw.io diagrams, and 3D models inline; and enjoy Mermaid zoom lightbox, carousels, and audio cards.
---

RunCindy Web now lets you manage and open remote plugin surfaces directly in the browser, alongside a broad expansion of file and rich-media previews:

- **Remote plugin management, settings, and full-page views**: A new **Plugins** section in **Settings** lists installed plugins by online device, with status and approval badges, enable/disable switches, and direct buttons to open plugin settings or full-page views (Main view, Panel, and Task view). Views run inside isolated sandboxes with live theme syncing, an end-to-end encrypted OAuth bridge, and native dialogs for folder picking, model selection, confirmations, and external links (headless devices and plugins without settings UI show clear guidance).
- **Rich file previews**:
  - **Excel spreadsheets (`.xlsx`)**: Preview workbooks up to 20 MiB right in file tabs, switch across sheets via the bottom sheet bar, and see row/column counts and truncation notes for large sheets (legacy `.xls` files offer direct download).
  - **Draw.io diagrams (`.drawio`, `.drawio.xml`, `.dio`)**: Sandboxed rendering that adapts to light and dark themes, with multi-page navigation, zoom and fit controls, layer toggle, and source view.
  - **3D models (`.glb`, `.gltf`)**: Interactive preview up to 50 MiB with drag-to-orbit, zoom, reset view, and auto-rotate—plus source view for `.gltf` and a clean download fallback when WebGL is unavailable.
- **Richer media inside conversations**:
  - **Mermaid zoom lightbox**: Expand Mermaid diagrams into a full-screen viewer with drag-to-pan, zoom controls, light/dark backdrop switching, source toggle, copy, and SVG download.
  - **Carousels and inline audio cards**: Step through Markdown carousel slides with prev/next buttons, indicator dots, and arrow keys; audio outputs render as compact inline player cards with play/pause, seekable scrubber, time readout, and download.
- **Resumed handoff work logs and cross-device card links**: Engine-switch dividers now distinguish resumed sessions with full vs. condensed intervening history and fold handoff details neatly under the work-log count; session links inside plugin cards can also jump directly to sessions on another online device.
