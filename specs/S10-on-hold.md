# S10: Put a session on hold, and show background work (T16, T17)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D4, D16, D17, D21, D23, D25, D26, T16 and T17.
- **`AGENTS.md`**, `specs/S6-clearer-status.md`, `specs/S8-arrange-sessions.md`, and all of `src/`. Build after S9.
- There's no mockup: the section uses the same divider as "Other agents", and the button the same style as Unload.

Every rule in `AGENTS.md` applies, above all the isolation rules. Never stop or restart anything you didn't start, including `agencia.service`.

## Shared pieces

- **Uses:** the saved record and how it keeps `read` and `place`, the move request, the arranging code on the page, the divider, the header's buttons and the `action-error` line.
- **Adds:**
  - one optional value on a saved record, `hold: true`;
  - one request from the page: `POST /sessions/<id>/hold` with `{ "hold": true | false }`;
  - `section: "sessions" | "hold"` in the move request;
  - the group `hold` in the list, and the status `hold`;
  - one header button;
  - a fact on each agent, `background`: it has stopped, but a command it started is still running.
- **Nothing else.** No timer, reminder, package or new stored file.

## Why

- The user wants a status only they can set, for sessions they have set aside. They get their own section under a divider, and dragging a session there sets it.
- It's called "On hold", because "Paused" sounds as if the agent itself was stopped.

## Change

### 1. On hold (server)

- **Only the user sets or clears it.** Nothing an agent does changes it: not working, asking, finishing or being answered.
- A session on hold moves to its own group, shows the status On hold, isn't counted in `needsCount`, and doesn't go to the top. The agent isn't touched: it keeps running and can still be opened and typed into.
- It keeps its real `midTask`, so Unload still asks when it should. Send whether it's unloaded separately from the status, so the page can still offer Reload.
- Taking it off hold shows its real status at once. If it's waiting for the user, it goes to the top as usual.
- **Running and unloaded sessions** can both be on hold. Unloading and reloading keep it, as do an Agencia restart and a restart of the machine.
- **Other agents,** outside tmux, can't be put on hold: 404.
- Setting what's already set answers 204 and changes nothing. Always answer after sending the new list.

### 2. Order and moving (server)

- The list is: the user's sessions as in S8, then On hold, then Other agents.
- The On hold group uses the same order of the user's own. Running and unloaded sessions aren't separated there.
- A move says which section it was dropped in, and sets or clears `hold` in the same write as its place, so the two can't disagree.
- With the button, a session keeps its place in the order.

### 3. The page

- **The section** has the "Other agents" divider with the words "On hold", between the user's sessions and Other agents. It's hidden when it's empty.
- **While a session is being dragged,** show the section even when it's empty, with room for one row, so there's somewhere to drop. It goes away again if nothing is dropped there.
- Dragging works in both directions and within the section. Alt+Up and Alt+Down cross the divider too, and the announcement names the section.
- **Rows** say "On hold", in the muted colour with the outlined mark. An unloaded one says "On hold, unloaded" and is dimmed as today.
- **The button** sits between Mark as read and Unload, reading "Hold", or "Take off hold". It's there for the user's sessions, running or unloaded. On the phone it's an icon of two upright bars, 44 pixels wide, pressed when on hold, with the same words as its label.
- Mark as read isn't shown while on hold.
- Pressing Hold keeps the session open. Focus and errors behave as for Mark as read.
- The name must stay readable on a phone 360 pixels wide with all three buttons showing.

### 4. Needs you, with work still running

- When an agent needs the user while a command is still running, Needs you comes first, and its orange dot pulses to show that work continues.
- **Server:** `background` is true when Claude's own status is `shell`. Don't use `midTask`: that's also true for an open prompt, where nothing need be running.
- **Page:** with Needs you and `background`, the orange dot pulses exactly as the blue one does for Working. Without `background` it stays still. Like the blue one, it doesn't move with reduced motion set.
- Movement alone isn't enough: the row's status also has the words "still working in the background" for screen readers, and as its tooltip.
- **Waiting on something else, Done and Idle** pulse in the same way while a command is still running.
- **Marked as read while the command still runs,** it shows Idle, still pulsing. When the command ends the pulse stops, and the question stays read.
- On hold, nothing pulses.

## Tests

- **Background work:** a question with a command running, one without, an open prompt, marked as read while running and then finished, and on hold.

- **Holding:** a session that needs the user, one that's working and one that's unloaded; the count and order; an agent that starts, asks and finishes while on hold stays there; taking it off shows the real status.
- **Kept:** through later scans, rename, unload, reload, an Agencia restart and a pretend machine restart, together with `read` and `place`.
- **Moving:** into an empty section, out of it, and within it. Two moves at once.
- **Who can ask:** a wrong `Host`, a wrong or missing `Origin`, a malformed body, an unknown id and an agent outside tmux change nothing.
- **Unchanged:** every existing test passes.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S10:" and ending with Codex's Co-Authored-By line.
- Don't restart the service or edit the brief. Report lines of code and tests, anything in this spec that turned out wrong, and any decisions you made.
- **Claude afterwards:** tries every part of section 3 in a real browser with mouse, touch and keyboard, at desktop and phone width, light and dark, and runs the accessibility check. Then switches it on.
