# S11: Show when an agent waits on something else (T18)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D4, D20, D24, D26, D27 and T18.
- **`AGENTS.md`**, `specs/S6-clearer-status.md`, `specs/S9-waiting-line.md`, `specs/S10-on-hold.md`, `src/server/replies.ts` and `src/server/agents.ts`. Build after S10.
- There's no mockup: it's one more status in the existing row.

Every rule in `AGENTS.md` applies, above all the isolation rules. Never stop or restart anything you didn't start, including `agencia.service`.

## Shared pieces

- **Uses:** the reading of an agent's last line from S9, and the names the scan already has.
- **Adds:** the status `waiting`, and `waitingOn`, a short name, on an agent.
- **Nothing else.** No reading of messages between sessions, no guessing from ordinary text, no stored file.

## Why

- An agent can be waiting on another session. That needs its own status, clearly different from waiting on the user.
- That session's own status was `idle` and its reply asked nothing, so it showed Done.
- All agents are now told to end every reply with one of three lines:
  - "Waiting on you: <what you need>"
  - "Waiting on <session or other thing>: <what you need>"
  - "Not waiting on you."

## Change

### 1. Reading the line (server)

- As in S9, only the last line that isn't blank counts, ignoring capitals and Markdown around it.
- "Waiting on you" means it needs the user. Match whole words: "Waiting on YouTube upload" is something else.
- "Waiting on <name>: …" is something else. The name is what's between "Waiting on" and the first colon followed by a space or the line's end. Without a colon, it's the rest of the line without its final full stop.
- Remove Markdown and quotes around the name, and turn control characters into spaces. An empty name doesn't count as this line. Keep at most 80 characters, which is more than a row can show, so a runaway line isn't sent every second.
- Keep only the name, in memory. Don't store or log it, or what comes after it.

### 2. The status (server)

- An open prompt wins, then Needs you, then `waiting`, then Done.
- **A command still running** doesn't overrule the agent's closing line, whichever of the three it is: a web server can run for hours after the agent has finished. Only a reply without the line, and without a question, shows Working while a command runs.
- `waiting` isn't counted in `needsCount` and doesn't go to the top. `midTask` is true only while a command is still running. `statusSince` is the reply's time.
- **The name shown:** agents know each other by the agent's own title, but the user's list shows tmux names. If the name equals exactly one other running agent's title or session name, ignoring capitals, send the name their list shows. Otherwise send it as written.
- It ends by itself when the agent works again or replies again.
- Mark as read works on it, as on Done. On hold hides it like any other status.

### 3. The page

- The row says "Waiting on <name>" in the muted colour, where the status goes. A long name is cut with "…" like the rest of the line.
- Its mark is the outlined dot in the accent colour. It pulses only while a command is still running, with the same words for screen readers and tooltip as Needs you (S10). It must be easy to tell from the orange Needs you and the grey Idle.
- "No live view for this one" says "waiting on <name>".
- Show the name as text, never as HTML.

## Tests

- **The line:** each of the three; "Waiting on YouTube upload"; a name with a colon inside it such as "build 12:30"; no colon; Markdown and quotes; an empty name; a very long one; and the words in the middle of a reply.
- **The name:** matched by title, by session name, by two agents at once, and not at all.
- **Status:** the order in section 2, the count, the sorting, marked as read, on hold, and working again.
- **Unchanged:** every existing test passes.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S11:" and ending with Codex's Co-Authored-By line.
- Don't restart the service or edit the brief. Report anything in this spec that turned out wrong, and any decisions you made.
- **Claude afterwards:** checks it in a browser and against real sessions, read-only, then switches it on.
