# S5: Bring sessions back after the machine restarts (T10)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D13, D16, D17, D19, T10 and H7.
- **`specs/S3-unload-and-reload.md`**, for how conversations are found.
- **`AGENTS.md`**, and all of `src/server/` and `test/`.

Rules apply:
- no real agents, no network and none of the user's tmux sessions, agents or folders in tests;
- unset `TMUX` and `TMUX_PANE` and use a temporary tmux socket for anything you run by hand;
- no writes outside the repo and temporary folders. Never touch the real `~/.local/share/agencia/unloaded.json`;
- never read `secrets/`, `.env` or `.key` files, or another process's environment;
- stop any process you start, by its process number. Never stop or restart anything you didn't start, including the user's tmux, agents, services and `agencia.service`. Never restart or shut down the machine.

## Shared pieces

- **Uses:** the scan, the saved record, its file writing and checks, the per-session lock, `conversationOnDisk`, `reopenedConversation`, `readProcess`, and Reload, Remove and Rename as they are.
- **Adds:**
  - one optional value in a saved record: the boot it was last seen running in;
  - finding a Codex or OpenCode conversation while it runs, beside the other three in `conversationOnDisk`;
  - reading, never writing, Codex's `session_index.jsonl` and `sessions` folder, and OpenCode's `opencode.db` through Node's own `node:sqlite`.
- **Nothing else.** No new home, stored file, package, setting, request or screen. No change to any agent's own settings. Nothing in `src/web/` changes.

## Why

- The user wants to bring their sessions back after the machine restarts.
- Today only unloaded sessions are saved. A session still running at a reboot leaves the list.
- **Measured on 2026-12-23 with Codex 0.179.0 and OpenCode 1.18.16,** in scratch folders, OpenCode with a stand-in model:
  - Codex's terminal title is `<conversation name> | <folder>`. `~/.codex/session_index.jsonl` has a line with the `id` and that `thread_name`. Before the first message the title is only the folder. Corrected while checking: the title shortens a name over 48 characters to 45 and `...`, and a folder over 24 to 21 and `...`. In a subfolder of a repository it shows the repository's name.
  - The conversation's file is `~/.codex/sessions/<year>/<month>/<day>/rollout-<time>-<id>.jsonl`. Its first line has `payload.cwd` and `payload.source`. Corrected while checking: a chat says `cli`, or `vscode` when it goes through Codex's shared server, as a plain `codex` does. `codex exec` says `exec`, and subagents have an object.
  - After `/new`, Codex's title changes to the new conversation's.
  - OpenCode's title is `OC | <conversation title>`, or only `OpenCode` when there is none yet. Over 40 characters it's the first 37 and `...`. The `session` table in `~/.local/share/opencode/opencode.db` has `id`, `parent_id`, `directory`, `title` and `time_updated`.
  - After `kill -9`, `codex resume <id>` and `opencode -s <id>` both reopened the conversation with its history.

## Change

### 1. Remember running sessions

- After each scan, keep a saved record for every agent in the user's tmux: the same values as an unloaded one, plus the current boot from `/proc/sys/kernel/random/boot_id`.
- **Write the file only when something changed:** a new agent, a new name, folder or conversation, or one that ended. The agent's own title changes often, so a new title alone isn't a reason to write; it's saved with the next write.
- Don't delay or fail the list because of this. If saving fails, report it once in the log and try again on a later scan.
- A record from this boot is only a note for later. **It must not count as unloaded anywhere:** not in the list, Reload, Remove, or the check that a name is free.
- **Unload wins.** Leave a session alone while an action on it is in progress, and never turn an unloaded record back into a running one because of an older scan.
- If the file can't be read or understood, leave it alone, as now.

### 2. Forget sessions that end normally

- When an agent's process is gone, forget its record. Decide by its process number and start time, not by its absence from one scan: a tmux command can fail for a moment.
- That includes agents that ended while Agencia itself was stopped, in the same boot.
- **Except while the machine is shutting down:** the agents may be stopped before Agencia is. Before forgetting, ask `systemctl is-system-running`. If it says `stopping`, or gives no answer, keep the record. It exits with an error for normal states such as `degraded`, so read what it prints, not its exit code. Ask only when there's something to forget, once per scan.

### 3. After a restart

- A record from an earlier boot is an unloaded session. It's listed, renamed, reloaded and removed exactly like one the user unloaded.
- Nothing starts by itself: the user presses Reload on the ones they want.
- An existing record without a boot value is an unloaded session, as today.

### 4. Codex and OpenCode conversations

Match on the title, and always on the folder too:
- **Codex:** lines whose name is the one in the title. If an id has several lines, only its last counts. Take only conversations whose file says this folder and that aren't `exec` or a subagent. Skip lines that can't be read.
- **OpenCode:** open the database read-only. Take sessions with no parent, in this folder, with this title, allowing for the shortened form.
- **If several match,** take the most recently updated.
- **If none match,** use the id the agent was reopened with, but only until it has shown a conversation of its own. After `/new` there is none until the first message.
- Look again only when the title or folder changes, or while a title has no match yet. Don't read these files for every agent on every scan. The same goes for Claude's project folders.
- **Unload keeps preferring the id the agent prints when it quits,** and uses this one when nothing usable is printed.
- If a file or table is missing or has another shape, there's simply no conversation. Never an error in the list.

## Tests

Use a made-up boot id, home and system state; none of the tests restart anything.
- **A restart:** two running sessions, then a new boot: both are listed as unloaded with their names, and reload with the right command and folder. An unloaded one from before is still there.
- **Same boot:** restarting only Agencia lists running sessions as running, once each, and forgets one that ended meanwhile.
- **Ending:** an agent that quits is forgotten; one that quits while the system is `stopping`, or with no answer, is kept; `degraded` forgets; a failed tmux command forgets nothing.
- **Never counted as unloaded:** a running session's own record doesn't block renaming to a name it used before, and can't be reloaded or removed.
- **Unload:** crossing a scan leaves one unloaded record. A timeout leaves the session running and remembered.
- **Writing:** scans with no change, or only a new title, don't write the file.
- **Codex and OpenCode:** a match; the same name in another folder; two matches; a renamed conversation; a shortened title; `/new`; before the first message; a damaged line; a missing or different database.
- **Unchanged:** every existing test passes.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S5:" and ending with Codex's Co-Authored-By line.
- Don't restart the service or edit the brief. Report:
  - lines of code and tests;
  - anything in this spec that turned out wrong;
  - any decisions you made.
- **Claude afterwards:** on a separate copy with a made-up boot id, brings back real Claude Code and Codex conversations after a sudden kill, and OpenCode with a stand-in model; checks the cost of a scan before and after; then switches it on. The user's next real reboot is the final check.
