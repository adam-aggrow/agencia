# S2: Start a session from the page (T7)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D4, D5, D7, D13, D14 and D15.
- **The mockup:** `~/Workspaces/Agencia/Mockups/New session.html`. Build exactly this look. Its script and folder names are made up; this spec says how it behaves.
- **`AGENTS.md`**, and all of `src/`.

Rules apply:
- no real agents, no network and none of the user's tmux sessions or folders in tests;
- unset `TMUX` and `TMUX_PANE` and use a temporary tmux socket for anything you run by hand;
- no writes outside the repo and temporary folders;
- never read `secrets/`, `.env` or `.key` files;
- stop any process you start, by its process number. Never stop or restart anything you didn't start, including the user's tmux, agents, services and `agencia.service`.

## Shared pieces

- **Uses:** the agent scan and `runTmux`, the host check, the message types, the page's tokens, header, back button and phone layout, and the test fixtures.
- **Adds:**
  - `src/server/sessions.ts`: lists folders and starts sessions. A new home, H6;
  - two requests from the page, `GET /folders` and `POST /sessions`;
  - the new session screen in `src/web/`, in its own file if that keeps `main.ts` readable.
- **Moves:** the `tools` map from `agents.ts` to `src/shared/messages.ts`, so the scan, starting and the page use one list.
- **Nothing else.** No new packages, settings, stored data, name field, model choice or first prompt.

## Why

- The user wants to start new sessions from the page by choosing a folder and an agent.
- **Measured on 2026-12-22:** a tmux server started plainly by a service died when the service stopped. One started through `systemd-run --user --scope` kept running. An interactive bash inside it found all five agents.

## Change

### 1. Folders (server)

`GET /folders?find=<text>` returns groups, each with a heading and its folders (name and full path). The server does the filtering; the page only draws the answer.

- **No text, or ordinary text:** the folders directly inside `~/Projects`, then `~/Workspaces`, whose names contain the text. Ignore capitals.
- **Text starting with `/` or `~/`:** the folders inside the part up to the last `/` whose names start with the rest. Ignore capitals in the rest.
- **Exactly `~`:** the home folder itself, shown as `~`.
- Sort by name, ignoring capitals. Count links to folders. Leave out names starting with `.` unless the typed name starts with `.`.
- Headings show the home folder as `~`. Leave out empty groups. A folder that's missing or can't be read is empty, not an error.

### 2. Starting (server)

`POST /sessions` takes JSON: a folder's full path and a tool from the shared list.

- **Who may ask:** the same `Host` check as everything else, and `Origin` must match as it does for the WebSockets, so another website can't start agents. Otherwise 403.
- **Check:** the folder must exist and be a folder, and the tool must be in the list. Otherwise refuse with a plain message. Bound the size of the request body.
- **Session name:** the folder's name; for a second one, `-2`, `-3` and so on. tmux turns `.` and `:` into `_`, so compare names after that change. If another session takes the name first, try the next.
- **Command:** `systemd-run --user --scope --quiet --collect tmux -u new-session -d -P -F <pane id> -s <name> -c <folder> -- bash -ic <script>`, with `TMUX` and `TMUX_PANE` removed from the environment.
  - The scope is what keeps sessions running when Agencia restarts.
  - Don't pass `-N`: this may be what starts tmux.
  - Interactive bash loads `~/.bashrc`, so the agent gets the same setup as in a terminal tab.
  - The script runs the tool's command. As in `shell/agents-in-tmux.bash`, an exit code other than 0 or 130 shows "Stopped with error … Press Enter to close." and waits.
  - Folder and session names are passed as separate arguments, never put into the script or a shell string. Take care with names containing spaces, quotes, `$`, `#` or a final `;`: tmux gives the last two a meaning.
- **Answer:** wait until the scan finds the agent in that pane, then return its id. If the session ends first, or 10 seconds pass (a cold start takes a few), return an error with the last lines on its screen, and close that session by its id if it's still there. No agent ever ran in it.
- Let the test replace the `systemd-run` part, because a sandbox may have no systemd.

### 3. Sessions named `agencia-…`

`findPanes` skips every session starting with `agencia-`, taking it for one of Agencia's own connections. A second session in the `agencia` folder would be called `agencia-2` and lose its live view. Skip only `agencia-` followed by a full UUID, which is what `terminal.ts` creates.

### 4. The page

Follow the mockup:
- **+** sits beside the Agencia heading and opens the screen in the main panel. On a phone it fills the screen, and back returns to the list.
- **Address:** `#new`, so refresh and the phone's back button work. The rest of the list keeps updating.
- **On opening:** no text, no folder picked, Claude Code picked. On a computer the cursor is in the folder field. On a phone it isn't, so the keyboard doesn't cover the list.
- **Filtering:** ask the server as the user types, and ignore answers that arrive out of order. If the picked folder is no longer listed, it's no longer picked.
- **Start** works once a folder is picked. While waiting it says "Starting…" and can't be pressed again.
- **When it has started:** open the new agent once it's in the list, never showing "This agent has ended." on the way. Replace `#new` in the history, so back goes to the list on a phone, and to the previous agent on a computer. If the user has moved to another agent meanwhile, leave them there.
- **When it fails:** show the message above the Start button, announced to screen readers, and keep the choices.
- **No agents running:** the text becomes "Press + to start one, or start one in a terminal." in both places it appears.

## Tests

- **Folders,** in a temporary home: both groups, filtering, a typed path, `~`, hidden folders, links, and a missing folder.
- **Starting,** on the isolated tmux with fake agents: the agent runs in the picked folder and its id comes back; a second one gets `-2`; names with spaces, dots, quotes, `$`, `#` and a final `;`; tmux not running yet; an agent that fails at once gives its message and leaves no session behind.
- **The command** in normal use starts with the `systemd-run` part above.
- **Who can ask:** a wrong `Host`, and a wrong or missing `Origin`, are refused and start nothing. So are an unknown tool and a missing folder.
- **`agencia-2`** is listed with a live view; `agencia-<uuid>` is still skipped.
- **Unchanged:** every existing test passes.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S2:" and ending with Codex's Co-Authored-By line.
- Don't restart the service, change `~/.bashrc` or edit the brief. Report:
  - lines of code and tests;
  - anything in this spec that turned out wrong;
  - any decisions you made.
- **Claude afterwards:** checks it by eye against the mockup (computer and phone width, light and dark), runs the accessibility check, starts a real agent from the page, and proves with a separate test copy that a session survives a restart. Then switches it on.
