# S4: Rename sessions (T9)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D13, D16, D18 and T9.
- **The mockup:** `~/Workspaces/Agencia/Mockups/Rename session.html`. Build exactly this look. Its script is made up; this spec says how it behaves.
- **`AGENTS.md`**, and all of `src/`.

Rules apply:
- no real agents, no network and none of the user's tmux sessions, agents or folders in tests;
- unset `TMUX` and `TMUX_PANE` and use a temporary tmux socket for anything you run by hand;
- no writes outside the repo and temporary folders;
- never read `secrets/`, `.env` or `.key` files, or another process's environment;
- stop any process you start, by its process number. Never stop or restart anything you didn't start, including the user's tmux, agents, services and `agencia.service`.

## Shared pieces

- **Uses:** the session starter's tmux escaping (`tmuxArgument`) and its `.` and `:` replacement, `SessionError`, the request body reader and its size limit, the one-action-at-a-time lock and the file writing in `unloaded.ts`, the host and origin checks, the scan, and the `action-error` line.
- **Adds:**
  - one request from the page: `POST /sessions/<id>/rename` with `{ "name": "…" }`;
  - renaming a tmux session, in `src/server/sessions.ts`, which already owns naming (H6);
  - renaming a saved record, in `src/server/unloaded.ts` (H7);
  - one browser file for the name field, `src/web/rename-session.ts`.
- **Changes:** the body reader and the name replacement are split out so both requests use the same code.
- **Nothing else.** No new home, stored file, package or setting. No second name kept beside tmux's.

## Why

- The user wants to rename sessions from the page.
- **Measured on 2026-12-23 with tmux 3.6:** a linked viewing session stays attached through `rename-session`, and a new session can take the freed name. A taken name is refused with `duplicate session: <name>`. `.` and `:` become `_`. `#{…}` is expanded and a final `;` is dropped unless escaped, as `tmuxArgument` does.

## Change

### 1. The name (server)

- Turn tabs, line breaks and other control characters into spaces, trim the ends, then replace `.` and `:` with `_`, as starting a session does.
- **Refuse, with a plain message (400):**
  - an empty name;
  - only digits: Agencia reads that as a session nobody named, so the title wouldn't change. "Use at least one letter. Agencia treats a number as an unnamed session.";
  - the pattern of Agencia's own viewing sessions, which the list hides.
- **Refuse a name already in use (409):** "Another session is already called <name>." In use means any other tmux session, with or without an agent, or any other unloaded session.

### 2. Renaming (server)

- **A running session** in the user's tmux: rename the real tmux session, addressed by its tmux id, never by name. Let tmux itself refuse a duplicate, so two requests at once can't both win. Report tmux's failures; don't swallow them as `runTmux` does. If the session has gone, 404.
- If the session holds several agents, they share its name, so all their rows change.
- **An unloaded session:** change the name in its record, keeping everything else, including when it was unloaded. Reload then uses the new name.
- **Other agents** (outside tmux) and unknown ids: 404, and nothing changes.
- Use the lock for each session, so a rename can't cross an unload, reload or remove.
- **Before answering, finish one new scan** that started after the rename, and send the list. Scans still run one at a time, in order. This also means an unload straight after a rename saves the new name.
- Answer 204.

### 3. The page

Follow the mockup:
- For the user's sessions, running or unloaded, the name at the top is a button with a small pencil, labelled "Rename <name>". For other agents and New session it stays plain text.
- Pressing it shows a field with the name selected.
- **Enter or leaving the field saves. Escape cancels.** If the name is empty or unchanged, just close the field and send nothing. Ignore Enter while an input method is composing a character.
- While saving, the field can't be edited and a second save can't start.
- **If it's refused,** keep the field open with what was typed, and show the server's message under the header, announced to screen readers. It clears on the next try, on Escape, and when another session is opened.
- **The list arrives every second.** It must not replace the field, its text, its selection or its focus. The sidebar keeps updating.
- **Opening another session while typing** saves to the session being renamed, not the one opened. If that save is refused, the name simply stays as it was.
- If the session ends or is unloaded while typing, close the field.
- After Enter or Escape, focus goes to the terminal on a computer when there is one, otherwise to the name button. Leaving the field by pressing something else doesn't move focus. Keys typed in the field never reach the terminal.
- Long names are cut with "…" and Unload stays visible, on the phone too.
- A rename shows on the user's other devices.

## Tests

- **Running,** on the isolated tmux with a fake agent: the real session is renamed, the agent's process is the same one, an open terminal connection stays open, and the list has the new name when the answer arrives.
- **Names:** `.` and `:`, `#{pid}`, a final `;`, a leading `-`, spaces at the ends, a tab, accents and symbols. Empty, digits only and the hidden pattern are refused.
- **In use:** by a tmux session with no agent, by an unloaded session, and two sessions renamed to the same name at once: one wins, the other gets 409.
- **Unloaded:** the record keeps every other value, survives a server restart, and reloads under the new name. Unloading straight after a rename saves the new name.
- **Who can ask:** a wrong `Host`, a wrong or missing `Origin`, an unknown id, an agent outside tmux and an oversized body change nothing.
- **Unchanged:** every existing test passes.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S4:" and ending with Codex's Co-Authored-By line.
- Don't restart the service or edit the brief. Report:
  - lines of code and tests;
  - anything in this spec that turned out wrong;
  - any decisions you made.
- **Claude afterwards:** tries every part of section 3 in a real browser on a separate copy, at desktop and phone width, light and dark, and runs the accessibility check. Then switches it on.
