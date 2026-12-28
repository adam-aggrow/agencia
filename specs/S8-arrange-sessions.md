# S8: Arrange the sessions (T14)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D4, D16, D17, D19, D21, D23 and T14.
- **`AGENTS.md`**, and all of `src/`. Build after S6 and S7.
- There's no mockup: the list looks as it does today, except while a row is being moved.

Rules apply:
- everything under "Project rules" in `AGENTS.md`, above all the isolation rules: no real agents, no network, and none of the user's tmux sessions, agents, conversations or folders in tests;
- no writes outside the repo and temporary folders;
- never read `secrets/`, `.env` or `.key` files, or another process's environment;
- stop any process you start, by its process number. Never stop or restart anything you didn't start, including `agencia.service`.

## Shared pieces

- **Uses:** the saved records and their write queue in `unloaded.ts`, the list's order in `agents.ts`, the request body reader, the host and origin checks, the `action-error` line and the page's `moveBefore`.
- **Adds:**
  - one optional value on a saved record, `place`;
  - one request from the page: `POST /sessions/<id>/move` with `{ "previous": "<id>" | null, "next": "<id>" | null }`;
  - one browser file, `src/web/arrange-sessions.ts`.
- **Nothing else.** No package, new stored file, setting or button.

## Why

- The user wants to arrange the sessions by dragging them, with the ones that need them moving to the top by themselves.
- Needs you is already sorted first. S6 made that include questions in ordinary text. This spec keeps it, and gives every session a place of its own to go back to.

## Change

### 1. The order (server)

- The user's sessions have one order of their own, the same on all their devices. The list shows them in three parts, each in that order: Needs you, then the other running sessions, then the unloaded ones.
- So a session that needs the user goes to the top by itself, and returns to its own place once it's answered or marked as read. Unloading and reloading keep its place too.
- **Dragged while it needs the user,** a session stays where it's dropped, still marked Needs you. That lasts for the question it was asking: its next one brings it to the top again. Dropped above another session that's at the top because it needs the user, it stays in that group.
- **Sessions the user hasn't placed** come after the placed ones in their part, in today's order. Until they move something, nothing changes.
- **Other agents** can't be moved. They come and go, and keep today's order.

### 2. Moving (server)

- `previous` and `next` are the rows on either side of where it was dropped, among the user's sessions. Put the session directly beside one of them in the user's order:
  - use a neighbour in the same part of the list as the moved session, `next` first;
  - if neither is, use `next`, or else `previous`.
- A move gives every session in the list a `place`, numbered from 0 in the new order.
- Store it in the session's saved record. `remember` rebuilds those records, so keep `place` there, as `read` is kept. Reloading carries it to the new session. It survives an Agencia restart and a restart of the machine.
- Answer 204 after sending the new list. An unknown id, or an agent outside tmux, gets 404. If a neighbour has gone, use the other one; if both have, 409 with a plain message.
- Two moves at once are applied one after the other.

### 3. Moving a row (page)

- **Mouse:** press a row and drag. It starts after 5 pixels, so a slightly unsteady click still opens the session.
- **Touch:** hold a row for 400 ms, then drag. That's shorter than the phone's own long press, and long enough that swiping still scrolls. Moving before that scrolls as usual. Holding must not select text or open the phone's menu.
- **Keyboard:** Alt+Up and Alt+Down move the focused row by one. Focus stays on it, and its new position is announced to screen readers.
- **While dragging,** the row follows the pointer vertically, slightly raised on the `--surface` colour with a soft shadow, and the others make room. No coloured line. Near the top or bottom, the list scrolls. With reduced motion set, nothing slides.
- It can't be dragged past the "Other agents" divider.
- Letting go saves. Escape, or a cancelled touch, puts it back. Dragging never opens a session, and doesn't change which one is open.
- **The list arrives every second.** Don't reorder rows while one is being dragged, but keep updating their text. If the dragged session ends, stop the drag.
- After dropping, keep the new order on screen until the server's list arrives, without a flicker. If it fails, go back to the server's order and show the message in the line under the header, or under the list's heading when no session is open.
- The page doesn't work out where a row belongs. If another session is dropped above ones that need the user, the server's list puts it below them.

## Tests

- **Order:** nothing moved, one moved, a new session after a move, and each part of the list. A session starts needing the user, goes to the top, is answered and returns to its place.
- **Moving:** to the start, middle and end; beside a neighbour in another part; a neighbour that has gone; an agent outside tmux; two moves at once.
- **Kept:** through later scans, a rename, unload and reload, an Agencia restart and a pretend machine restart. `read` and `place` don't lose each other.
- **Who can ask:** a wrong `Host`, a wrong or missing `Origin`, a malformed or oversized body and an unknown id change nothing.
- **Unchanged:** every existing test passes.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S8:" and ending with Codex's Co-Authored-By line. Include this spec file if it isn't committed yet.
- Don't restart the service or edit the brief. Report lines of code and tests, anything in this spec that turned out wrong, and any decisions you made.
- **Claude afterwards:** tries every part of section 3 in a real browser with mouse, touch and keyboard, at desktop and phone width, light and dark, and runs the accessibility check. Then switches it on.
