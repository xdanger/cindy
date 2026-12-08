---
title: Manage MCP Servers from the Web
summary: Add and edit the custom MCP servers on your computers from Settings on RunCindy Web.
---

RunCindy Web has a new **MCP** page in **Settings**:

- **One card per computer**: Each online computer with remote control turned on shows the custom MCP servers set up on it.
- **Add a server from its URL**: Paste the server's address and click **Add**. Its name and transport are filled in for you, and you can change both afterwards.
- **Edit what's there**: Rename a server, switch between HTTP and SSE, set or remove a bearer token, add or remove headers, or delete it.

A few limits: this works with computers running the Cindy desktop app, which may need an update first, and needs an end-to-end encrypted connection to the computer. Without one, the card says so instead of listing servers. Servers connect over HTTP or SSE, and a server's address can't be edited. To use a new address, add it as a new server with its token and headers, check that it works, then delete the old one, because a deleted server's token and headers can't be recovered.

Also in this update:

- **Attachments that used to fail**: For some computers, attaching a file failed straight away with a network error. Files up to 95 MB now upload.
