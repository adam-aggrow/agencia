# S6: Tell a question from finished work, and mark as read (T12)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D4, D10, D16, D19, D20, D21, T5 and T12.
- **The mockup:** `~/Workspaces/Agencia/Mockups/Status and sidebar.html`. Build exactly this look for the status and Mark as read. Its script is made up; this spec says how it behaves. The hidden sidebar is S7.
- **`AGENTS.md`**, and all of `src/`.

Rules apply:
- everything under "Project rules" in `AGENTS.md`, above all the isolation rules: no real agents, no network, and none of the user's tmux sessions, agents, conversations or folders in tests;
- no writes outside the repo and temporary folders;
- never read `secrets/`, `.env` or `.key` files, or another process's environment;
- stop any process you start, by its process number. Never stop or restart anything you didn't start, including `agencia.service`.

## Shared pieces

- **Uses:** the scan and its statuses, the conversation finder, the saved records and their write queue in `unloaded.ts`, the host and origin checks, and the `action-error` line.
- **Adds:**
  - one server file, `src/server/replies.ts`: reads an agent's last finished reply and says whether it asks something. It belongs to the agent list (H1);
  - the status `done`;
  - a fact on each agent, `midTask`: unloading now would interrupt something;
  - one request from the page: `POST /sessions/<id>/read`;
  - one optional value on a saved record, `read`.
- **Changes:** the conversation finder is shared by the list and the saved records, not made twice. For Codex it also gives the rollout file's path, which it already finds.
- **Nothing else.** No model, new stored file, package or setting. No change to any agent's settings. Never write to an agent's files.

## Why

- The list doesn't tell an agent that needs an answer to continue from one that has finished. The user also wants to clear a status by hand, by marking it as read.
- An agent that asks in ordinary text and stops reports the same "idle" as one that finished.
- **Measured on 2026-12-27:**
  - Of 4,117 finished Claude replies over three weeks, 2,057 had a question mark in the last paragraph. Nearly all of the sampled ones were asking the user something.
  - Claude's transcript ends a finished reply with `stop_reason: "end_turn"`. An interrupted turn leaves `tool_use` or nothing, and an API error `stop_sequence`.
  - Of 5,505 finished Claude turns, the reply started within 83 KB of the end of the file in 99%, and 503 KB at most. Transcripts themselves reach 529 MB.
  - Codex ends a turn in its rollout with an `event_msg` of type `task_complete`, holding `last_agent_message` and `completed_at` in seconds, or `turn_aborted`. `task_started` begins one.
  - OpenCode's newest `message` in a session has `role: "assistant"`, `finish: "stop"` and `time.completed` when a turn has finished. Its text is in `part` rows of type `text`. Four lookups took 2.5 ms together.
  - Antigravity stores messages in a binary format. Leave it alone.

## Change

### 1. The last finished reply (server)

- **When to look:** only when the agent's own status is `idle`, Claude's `shell` (it has stopped, but a command it started is still running), or OpenCode's `running`. An open prompt and real work keep today's statuses and are never overruled.
- **What to find:** the last finished reply's text and time.
  - **Claude:** the last `assistant` record in `<sessionId>.jsonl` that isn't a sidechain. It counts only with `end_turn`. One reply can be written as several records with the same `message.id`; join their text. Skip other records after it, such as local commands and summaries. If an interruption (`[Request interrupted`) comes after it, there's no finished reply.
  - **Codex:** the last of `task_started`, `task_complete` and `turn_aborted`. It counts only if it's `task_complete`.
  - **OpenCode:** the newest message, if it finished as above without an `error`.
- **Read from the end of the file,** 128 KB first, since that covers 99% of the replies measured, then double it until the reply is found. Stop at 8 MB, 16 times the longest measured, and treat it as not found. Never read a whole transcript. An incomplete last line is normal: try again on the next scan.
- **Read again only when the file's size or time has changed.** For OpenCode that includes its `-wal` file.
- Keep only whether it asks and when, never the text. Don't log it.
- Anything missing, unreadable or unknown leaves today's status.

### 2. Does it ask something?

- Take the last paragraph: the text after the last blank line, ignoring blank lines at the end. If it contains `?`, it asks.
- Ignore question marks inside code (backticks and fenced blocks) and inside web addresses.
- If the text ends with a list or code block, the paragraph before it counts too, so "Which one?" followed by options is a question.
- Full-width `？` counts.

### 3. The status

- **Needs you:** an open prompt, as today, or the finished reply asks something. This holds for `shell` too.
- **Done:** it's idle, and the finished reply asks nothing. With `shell`, it stays Working unless the reply ends with a closing line (S11).
- **Idle:** it's idle with no finished reply: a new session, after `/clear`, or after the user interrupted it.
- **OpenCode** without a finished reply stays Running, as today. **Grok and Antigravity** don't change.
- For a finished reply, `statusSince` is the reply's time. Claude's own time changes when a background command ends, which would make an old question look new.
- **Sorting:** as today, Needs you first in each group. Done keeps its place.
- `paneDetails` keeps reporting only what the pane says. Unloading Codex depends on it.

### 4. Unload's question

- The page asks before unloading unless `status` is `idle`. That would now be wrong both ways, so it uses `midTask` instead.
- `midTask` is true for an open prompt, `busy` and `shell`, whether or not it's marked as read. It's false once the agent has stopped. When the server can't tell, leave it out, and the page says "It may be in the middle of something", as today.

### 5. Mark as read

- **On the server,** so it shows on all of the user's devices. `POST /sessions/<id>/read` marks what the agent is showing now. It takes no body and answers 204 after sending the new list. An unknown id gets 404. An agent that's neither Needs you nor Done gets 204 and nothing changes.
- A marked agent shows as Idle, isn't counted in `needsCount` and isn't sorted first. Its age stays.
- **The mark is the `statusSince` it was shown with.** It ends by itself as soon as the agent has a newer reply or prompt, or starts working.
- Opening a session never marks it.
- **Keep it through an Agencia restart** as `read` in the session's saved record. `remember` rebuilds those records, so make sure it keeps `read`. Reloading a session carries it to the new one. Agents outside tmux have no record; theirs is forgotten on a restart.

### 6. The page

- Done has the mockup's check mark. The mark is decoration; the word is what's read out.
- **Mark as read** sits beside Unload, for an agent that's Needs you or Done, including agents outside tmux. On the phone it's the check mark alone, labelled "Mark as read".
- While it's sending, it's disabled. If it fails, show the message in the line under the header.
- After pressing it, focus goes to the terminal on a computer when there is one, otherwise to the open session's name.
- "No live view for this one" says "done" for a finished agent.

## Tests

- **Replies,** with made-up files for Claude, Codex and OpenCode: a question, a statement, a question above a list, a `?` only in code or in a link, an interrupted turn, an API error, `/clear`, a reply in several records, a subagent's record after it, local commands after it, an incomplete last line, a reply further back than the first read, and an unreadable file.
- **Cost:** an unchanged file isn't read again, and a large file isn't read whole.
- **Status:** each line of section 3, including `shell` with and without a question, and an open prompt that wins over the reply.
- **Mark as read:** the count and the order change; a background command ending doesn't bring it back; a new question does; it survives a server restart and a reload; and a second viewer sees it.
- **Unload:** asks for an open prompt even when marked as read, and doesn't ask after a question in ordinary text.
- **Who can ask:** a wrong `Host`, a wrong or missing `Origin` and an unknown id change nothing.
- **Unchanged:** every existing test passes. If one has to change because a finished agent is now Done, say which.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S6:" and ending with Codex's Co-Authored-By line.
- Don't restart the service or edit the brief. Report lines of code and tests, anything in this spec that turned out wrong, and any decisions you made.
- **Claude afterwards:** compares the new statuses with the user's real sessions, read-only, measures the cost of a scan against today's 15.6 ms, tries the page at desktop and phone width in light and dark, and runs the accessibility check. Then switches it on.
