# S12: Paste images into a session (T19)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D2, D7, D28, H2, H8 and T19.
- **`AGENTS.md`**, `src/web/terminal.ts`, `src/web/main.ts`, `src/server/main.ts`, `src/server/sessions.ts`, `src/server/unloaded.ts` and `test/tmux-fixture.ts`.
- There's no mockup: nothing new is on screen except a short message in the existing place.

Every rule in `AGENTS.md` applies, above all the isolation rules. Never stop or restart anything you didn't start, including `agencia.service`.

## Shared pieces

- **Uses:** the page's terminal and xterm's own `paste`, the request checks in `main.ts` (host, same origin), `SessionError`, and the messages the page already shows for a session.
- **Adds:** `src/server/images.ts` (home H8), which keeps pasted images; the request `POST /sessions/<id>/images`; the reply's type in `src/shared/messages.ts`.
- **Nothing else.** No picture button, no preview, no drag and drop, no new dependency.

## Why

- The user wants to paste images into a session with Ctrl+V or Cmd+V, with Agencia handling any differences between agents.
- The image is on the computer with the browser, and the agent is on the workstation. Measured on 2026-12-27: an image paste reaches the page as a file, but xterm sends the agent an empty paste. Ctrl+V sends the control character `\x16` and no paste happens at all.
- The agents accept an image dropped on a terminal. A drop arrives as pasted text giving the file's path, so a pasted path covers them all.

## Change

### 1. Keys (page)

- On anything but a Mac, Ctrl+V pastes: let the browser do its own paste and don't send `\x16`. Text and images both work. Ctrl+Shift+V keeps working.
- On a Mac, Cmd+V already makes the browser paste. Leave Ctrl+V there as it is.
- The page is served over plain http, so `navigator.clipboard` doesn't exist. Use only the paste event.

### 2. Which paste is an image (page)

- PNG, JPEG, GIF and WebP files in the paste are images. These are the types the agents read.
- Text wins when the clipboard has both, because spreadsheets and documents add a picture of copied text. The exception is text that is only the files' own names, which is what copying a file in a file manager gives: then it's an image.
- With no usable image, xterm handles the paste exactly as now. If the paste has only files of another kind, say that only PNG, JPEG, GIF and WebP images can be pasted, and send the agent nothing.

### 3. Keeping the image (server)

- `POST /sessions/<id>/images` takes the image's bytes as the body, with its type as `Content-Type`. It passes the same host and origin checks as the other requests. The session must be running with a terminal.
- Store it in `agencia/images` in the user's cache folder (`XDG_CACHE_HOME`, or `~/.cache`), resolving the home folder and environment the way `unloaded.ts` does so tests stay isolated. Only the user may read the folder and files (0700 and 0600).
- The server makes the file name: random, with the extension from the type. Never use a name from the browser.
- Write the body to disk as it arrives. Refuse more than 100 MB, so a mistaken paste can't fill the disk, and remove the unfinished file on refusal, failure or a dropped connection.
- Reply 201 with the text to paste, which is the file's full path. The server decides that text, so a different agent could later need a different one without changing the page.
- Delete images more than 30 days old, when the service starts and after an image is saved. That leaves time for an agent to open one again. Delete only regular files whose names match the ones it makes, and never follow links. A failed cleanup is logged and doesn't stop the paste.

### 4. Pasting it (page)

- Paste the text with xterm's `paste`, so it's marked as a paste. Don't press Enter.
- The paste belongs to the session that was open when the user pasted. If they have moved to another one or the connection dropped before the image was saved, paste nothing anywhere and say the image wasn't pasted.
- Several images are pasted in order, half a second apart, so an agent doesn't read them as one paste. This is the same reason as `pasteInterval` in `unloaded.ts`.
- While it's uploading, show "Pasting image…". Clear it when done. Show failures in plain words in the same place, announced to screen readers, and clear them at the next paste or when another session opens. Reuse an existing message element where one fits. The terminal mustn't resize because of it.

## Tests

- **Server:** each type; an unsupported one; wrong host and origin; an unknown, unloaded or outside-tmux session; too large; a connection dropped half way; the file's contents, place, name and permissions; cleanup of old files, and that it leaves newer files, other names and links alone.
- **Page:** the choice in section 2 for every combination; Ctrl+V on a Mac and elsewhere; the session changing during an upload; two images in order; a failure.
- **Whole path:** with a fake agent in the isolated tmux, the pasted path arrives as a bracketed paste when the agent has asked for that, and without Enter.
- **Unchanged:** pasting text, and every existing test.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S12:" and ending with Codex's Co-Authored-By line.
- Don't restart the service or edit the brief. Report anything in this spec that turned out wrong, and any decisions you made.
- **Claude afterwards:** checks it in a browser over plain http, then switches it on.
