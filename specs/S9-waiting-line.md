# S9: Use the agent's own "waiting" line (T15)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D20, D24 and T15.
- **`AGENTS.md`**, `specs/S6-clearer-status.md` and `src/server/replies.ts`. Build after S8.

Every rule in `AGENTS.md` applies, above all the isolation rules. Never stop or restart anything you didn't start, including `agencia.service`.

## Shared pieces

- **Uses:** the reading of the last finished reply in `src/server/replies.ts`.
- **Adds:** nothing. **Nothing else** changes.

## Why

- Agents can say at the end of every reply whether they're waiting on the user. Open prompts, such as a permission question, still have to be noticed as well.
- All five agents are now told: End every reply to the user with a line of its own: "Waiting on you: <what you need>" if you can't continue without their answer, otherwise "Not waiting on you."

## Change

- If the reply's last line that isn't blank starts with "Waiting on you", it asks. If it starts with "Not waiting on you", it doesn't, even with a question above it.
- Ignore capitals, and Markdown around the line such as `**`, `_`, `>` or a list dash.
- **Without that line, S6's question rule decides,** as before. Agents won't always follow the instruction.
- **An open prompt still wins** over anything in the reply, and a reply that asks nothing while a command still runs stays Working.

## Tests

- Both lines, plain and with Markdown; "Not waiting on you" below a question; "Waiting on you" without a question mark; the words in the middle of a reply, which don't count; no line at all; and an open prompt with "Not waiting on you".
- Every existing test passes.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S9:" and ending with Codex's Co-Authored-By line.
- Don't restart the service or edit the brief. Report anything in this spec that turned out wrong.
- **Claude afterwards:** checks it against real sessions, read-only, then switches it on.
