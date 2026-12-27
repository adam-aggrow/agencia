# S15: Choose the starting folders (T23)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D8, D14, D15, D32, H6, H9 and T23.
- **`AGENTS.md`**, `specs/S2-start-a-session.md`, `src/server/sessions.ts`, `src/server/main.ts`, `src/server/unloaded.ts` and `src/web/new-session.ts`. Build after S14.

Every rule in `AGENTS.md` applies, above all the isolation rules. Never stop or restart anything you didn't start, including `agencia.service`.

## Shared pieces

- **Uses:** `listFolders`, `SessionError`, and the message the New session screen already shows in place of the list.
- **Adds:** `src/server/settings.ts` (home H9), which reads `agencia/config.json` in the user's config folder (`XDG_CONFIG_HOME`, or `~/.config`), resolving the home folder and environment as `unloaded.ts` and `images.ts` do. It has one setting, `folders`.
- **Nothing else.** No settings screen, nothing that writes the file, no other settings, no new dependency.

## Why

- The New session screen always lists `~/Projects` and `~/Workspaces`. That's one person's layout. Agencia is about to be public, and anyone else would see an empty list.

## Change

- **The file:** `{ "folders": ["~/Projects", "~/Workspaces"] }`. Each entry is a full path, `~`, or a path starting with `~/`. The folders inside each one are listed, in the file's order, each under its own heading as now. List an entry given twice only once.
- **Read it at each request for folders,** so a change shows without a restart.
- **No file, or no `folders` in it:** `~/Projects` and `~/Workspaces`, whichever exist. If neither does, the home folder.
- **An empty list** is allowed. Nothing is listed until a path is typed.
- **A folder in the list that's missing or can't be read** is left out, as today.
- **A mistake in the file:** when it can't be read, isn't valid JSON, or `folders` isn't a list of such paths, answer 500 with a plain message naming the file and what's wrong. The screen shows that message where the list goes, announced as its other messages are. Ignore settings it doesn't know.
- **Typing a path** starting with `/` or `~/`, or exactly `~`, works as now even when the file has a mistake. The setting never limits where a session can start.
- **When nothing is listed and nothing is typed,** say to type a path, rather than that no folder matches.
- Document the file in `README.md` if it's in the repository. If it isn't, Claude will.

## Tests

- No file; both defaults, one and neither; several folders in order; `~`; a duplicate; an empty list; a missing folder; a change picked up without a restart; `XDG_CONFIG_HOME`.
- Each mistake, its message on the page, and a typed path still working.
- **Unchanged:** every existing test.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S15:" and ending with Codex's Co-Authored-By line.
- Don't restart the service or edit the brief. Report anything in this spec that turned out wrong, and any decisions you made.
- **Claude afterwards:** checks it in a browser, then switches it on.
