# S13: Highlight and copy text in a session (T20)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D2, D11, D29 and T20.
- **`AGENTS.md`**, `src/web/terminal.ts`, `src/server/terminal.ts`, and xterm's `src/browser/services/SelectionService.ts` and its handling of mouse events in `node_modules/@xterm/xterm`. Build after S12.

Every rule in `AGENTS.md` applies, above all the isolation rules. Never stop or restart anything you didn't start, including `agencia.service`.

## Shared pieces

- **Uses:** xterm's own selection and its own copy handling.
- **Adds:** a small part of the page's terminal code that decides whether the mouse selects or goes to the agent. It may be its own file in `src/web/`.
- **Nothing else.** No copy button, no change to tmux's settings, no server change, no new dependency.

## Why

- The user wants to highlight text in a session and copy it.
- Agencia turns on tmux's mouse so the wheel scrolls. Measured on 2026-12-27: a plain drag then puts tmux in copy mode and copies to tmux's buffer on the workstation. The page highlights nothing. Making xterm treat the drag as a forced selection highlighted the text, sent the agent nothing, and gave the right text on copy.

## Change

- **Drag with the left button** highlights text in the page, on every system, whether or not the agent uses the mouse. Nothing about the drag is sent to tmux or the agent.
- **A double click** selects a word and **a triple click** a line, as xterm does.
- **A single click without a drag** still reaches the agent as a press and a release. The wheel, other buttons and touch work as now. Shift with a drag still selects.
- **Copying:** Cmd+C on a Mac, Ctrl+C elsewhere, Ctrl+Shift+C where the browser allows it, and the browser's own Copy.
- **Ctrl+C elsewhere than on a Mac:** with a highlight, it copies, clears the highlight and sends nothing. With no highlight, it interrupts the agent as now, so pressing it again after copying interrupts. On a Mac, Ctrl+C always interrupts.
- **What's copied is what was highlighted** when the button was let go, even if the agent has since drawn something else there. Don't pause the agent's output.
- The highlight ends when the user types, clicks elsewhere or opens another session. A forgotten highlight mustn't make a later Ctrl+C copy instead of interrupting once they have typed or clicked.
- The page is served over plain http, so `navigator.clipboard` doesn't exist. Use the copy event.
- The highlight must be easy to see on the dark terminal, with the text still readable. Set its colour with the terminal's other colours.

If selecting needs something undocumented in xterm, keep it in one place with a comment, and make sure that if it stops working the mouse goes to tmux as today.

## Tests

- A drag, double click and triple click select and send nothing. A single click sends one press and one release. The wheel still scrolls.
- Ctrl+C and Cmd+C with and without a highlight, on a Mac and elsewhere.
- Text redrawn after highlighting; typing, clicking and changing session after highlighting.
- **Unchanged:** every existing test.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S13:" and ending with Codex's Co-Authored-By line.
- Don't restart the service or edit the brief. Report anything in this spec that turned out wrong, and any decisions you made.
- **Claude afterwards:** checks it in a browser with a fake agent that uses the mouse and one that doesn't, then switches it on.
