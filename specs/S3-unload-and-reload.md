# S3: Unload and reload sessions, and divide the list (T8)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D5, D7, D10, D13 to D17, and T8.
- **The mockup:** `~/Workspaces/Agencia/Mockups/Saved sessions.html`. Build exactly this look. Its script is made up; this spec says how it behaves.
- **`specs/S2-start-a-session.md`**, `AGENTS.md`, and all of `src/`.

Rules apply:
- no real agents, no network and none of the user's tmux sessions, agents or folders in tests;
- unset `TMUX` and `TMUX_PANE` and use a temporary tmux socket for anything you run by hand;
- no writes outside the repo and temporary folders. Don't create the real stored file;
- never read `secrets/`, `.env` or `.key` files, or another process's environment;
- stop any process you start, by its process number. Never stop or restart anything you didn't start, including the user's tmux, agents, services and `agencia.service`.

## Shared pieces

- **Uses:** the scan, `runTmux`, the session starter with its error reporting, the host and origin checks, the list messages, the "note" panel, the `act` and `go` buttons, and the test fixtures.
- **Adds:**
  - `src/server/unloaded.ts`: keeps the unloaded sessions, stops an agent, and reloads one. A new home, H7;
  - one stored file, `~/.local/share/agencia/unloaded.json`, the project's first;
  - three requests from the page: unload, reload and remove;
  - in `src/web/`: the Unload button, its question, the unloaded panel and the divider.
- **Changes:** the session starter also accepts a name and a conversation to reopen. Starting stays one piece of code.
- **Nothing else.** No new packages, settings or manual pinning.

## Why

- The user wants to unload a session, which stops it, and reload it later where it left off.
- The user's own sessions need to be set apart from the subagents they start, which come and go.
- **Measured on 2026-12-22 with the real agents:** the table in section 2. Claude Code, Codex and Antigravity reopened a conversation with its history. Grok accepted an id for a session with no messages. OpenCode was tried only as far as its printed command.

## Change

### 1. The two groups (server)

- **The user's sessions:** agents in their tmux, and unloaded sessions. **Other agents:** everything else. The server says which group each is in.
- **Order:** the user's sessions, those needing them first, then the rest as today, then unloaded ones, newest first. Then the others, those needing them first.
- The count in the tab title stays as it is, over both groups.

### 2. Unload (server)

For an agent in the user's tmux:

1. **Find its conversation and stop it politely.** Never use a harder kill.

| Agent | Conversation id | How to stop it | Command to reopen |
|---|---|---|---|
| Claude Code | `sessionId` in `~/.claude/sessions/<pid>.json`, if a `<sessionId>.jsonl` exists in a folder of `~/.claude/projects` | SIGTERM | `claude --resume <id>` |
| Codex | printed when it quits: `codex resume <id>` | see below | `codex resume <id>` |
| Grok | `session_id` in `~/.grok/active_sessions.json` where `pid` and `pid_start` both match | SIGTERM | `grok --resume <id>` |
| Antigravity | the name of the `~/.gemini/antigravity-cli/conversations/<id>.db` it holds open, from `/proc/<pid>/fd` | SIGTERM | `agy --conversation <id>` |
| OpenCode | printed when it quits: `opencode -s <id>` | SIGTERM | `opencode -s <id>` |

   - **Codex runs its work in a shared background server.** Killing it in the middle of a task leaves the task running. So if it's working or waiting, send Escape and wait for its title to say it's idle. Then press Ctrl-C, checking each time whether it has quit: the first may only clear half-typed text. Don't send Escape when it's idle, where it means something else.
   - **Commands Codex started keep running** after Escape. If its screen says "1 background terminal running", clear the input and send `/stop` before Ctrl-C. Never send Enter otherwise: at the trust question it means yes.
   - **If no id is found,** use the one the agent was reopened with, from its command line.
   - **Printed ids:** keep the pane after the agent quits, as the starter does, and read its last lines with wrapped lines joined. Accept only a whole line that is the command, optionally after `Continue`, below the agent's last screen. Text in the conversation can contain old ones, so take the last.
   - Check just before stopping that the process is still the same one (its number and start time).
   - Accept an id only if it's letters, digits, `_` and `-`, and doesn't start with `-`.
2. **Save it:** agent, folder, session name, the agent's own title, conversation id if any, and when. Save as soon as the id is known, before stopping where possible, so a crash can't lose it. A saved session whose agent is still running shows only as running.
3. **Close the pane** once the agent has quit. tmux closes the session when it was the last pane. Other panes and windows in that session stay open.

- **If it hasn't quit after 10 seconds** (agents took under 3 in the tests), leave it running, put the pane's setting back, forget the saved record, and return a plain message.
- An agent with no conversation yet is saved without one.
- The row keeps its id, so the page stays on it. Its status is a new one, **Unloaded**, with no age.

### 3. Reload and remove (server)

- **Reload:** start the agent through the session starter, in the saved folder, under the saved name, with the command in the table. If the name is taken, add `-2` and so on, as for a new session. The id goes to bash as an argument, never into the script's text. Forget the record only once the agent is running, then return its new id.
- **If it fails,** keep the record and return the same kind of message as starting a session. If the folder is gone, say so.
- **Without a conversation,** start the agent fresh.
- **Remove** forgets the record. It never deletes a conversation.
- One action at a time for each session, so two devices can't reload it twice.
- **The file:** write to a temporary file beside it and rename, readable only by the user. If it's missing, the list is empty. If it can't be read or understood, report that in the log, leave the file alone, and refuse to unload, so nothing is overwritten.
- **Who may ask:** the same `Host` and `Origin` checks as `POST /sessions`.

### 4. The page

Follow the mockup:
- **The divider** says "Other agents". It appears only when there are some, and is not a list item that screen readers count as an agent.
- **Unload** sits at the right of the header for the user's running sessions only.
- **Ask first** unless the agent is idle, because its work would stop. For status Running, where Agencia can't tell, say "It may be in the middle of something." The question closes by itself if the session ends or another one is opened.
- **While unloading** the button says "Unloading…" and can't be pressed again. The page doesn't show "This agent has ended." on the way.
- **An unloaded session** is dimmed in the list. Its panel says "This session is unloaded", with Reload and Remove from list. If it has no conversation, the text is "It had no conversation yet, so reloading starts a new one."
- **Reload** says "Reloading…", then opens the running session once it's in the list, replacing the address, as starting one does. If the user has moved elsewhere, leave them there.
- **Remove** opens the next session on a computer, and the list on a phone.
- **When something fails,** show the message on the page, announced to screen readers. For Unload it goes under the header and goes away on the next try or when another session is opened.
- Unloading or reloading on one device shows on the others.

## Tests

- **Groups and order,** including an unloaded session and an outside agent that needs the user.
- **Finding the id:** each row of the table with made-up files and output; a Claude session with no messages; a reused process number in Grok's file; an old command in the conversation text above the printed one; a wrapped line; a malformed id.
- **Unloading,** on the isolated tmux with fake agents: idle; Codex working, with half-typed text, and with its Escape and Ctrl-C arriving in the right order; an agent that ignores the request is left running and not saved; another window in the session survives.
- **Reloading:** the right command, folder and name; a taken name; a missing folder; a failed start keeps the record; two reloads at once start one agent; an id is never run as shell text.
- **The file:** survives a restart of the server; a damaged file is left alone and unloading refuses.
- **Who can ask:** a wrong `Host`, and a wrong or missing `Origin`, change nothing, for all three requests. So does an id that isn't in the list, or an agent outside tmux.
- **Unchanged:** every existing test passes.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S3:" and ending with Codex's Co-Authored-By line.
- Don't restart the service, change `~/.bashrc` or edit the brief. Report:
  - lines of code and tests;
  - anything in this spec that turned out wrong;
  - any decisions you made.
- **Claude afterwards:** checks it by eye against the mockup, runs the accessibility check, and unloads and reloads real Claude Code, Codex and Antigravity conversations on a separate copy, one of them mid-task. Then switches it on.
