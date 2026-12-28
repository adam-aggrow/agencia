# S1: The agent list and live terminal (T4)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D1 to D11, and the measurements in T2 and T3.
- **The mockup:** `~/Workspaces/Agencia/Mockups/Main screen.html`. Build exactly this look.
- **`shell/agents-in-tmux.bash`:** written and tested already. Don't change it; report any problem.
- **`AGENTS.md`.**

Rules apply:
- no real agents, no network and none of the user's tmux sessions in tests;
- no writes outside the repo and temporary folders;
- never read `secrets/`, `.env` or `.key` files;
- stop any process you start, by its process number. Never stop or restart anything you didn't start, including the user's tmux, agents and services;
- the network is only for installing the packages listed below.

## Shared pieces

- **Uses:** the mockup's colours, type, spacing and layout; `shell/agents-in-tmux.bash`; Inter and IBM Plex Mono from `@fontsource`.
- **Adds:**
  - `src/server/agents.ts`: the agent list (H1);
  - `src/server/terminal.ts`: the terminal connection (H2);
  - `src/server/main.ts`: starts both, serves the page, decides who may connect;
  - `src/shared/messages.ts`: the messages between server and page. It imports nothing from either side, with a test that keeps it so;
  - `src/web/`: the page (H4);
  - `deploy/agencia.service`: a systemd user service. Write it, don't install it.
- **Packages, exact versions:** `node-pty` 1.1.0, `ws` 8.23.4, `@xterm/xterm` 6.0.0, `@xterm/addon-fit` 0.11.0, `esbuild` 0.28.2, plus the two fonts. For development: `typescript` 7.1.2, `@types/node` 26.6.12, `@types/ws` 8.18.2.
- **Nothing else.** No database, settings file, login, notifications, page framework or web server framework.

## Why

- The user wants one page that finds the coding agents running on the machine, lists them in a sidebar, and passes the selected one's raw terminal through.
- The closest existing tool was turned down as too busy, and for its look and feel.

## Change

### 1. Find the agents (server)

Once a second, read the running processes from `/proc` and the panes from `tmux list-panes -a`. One second because it feels immediate and both reads are cheap.

- An agent is a process named `claude`, `codex`, `grok`, `agy` or `opencode` that has a terminal. This leaves out background runs such as `codex exec` started by another agent, and `codex app-server`.
- One agent per terminal. If an agent started another in the same terminal, keep the outer one.
- Its id is the process number plus its start time, because process numbers get reused.
- Its terminal decides its tmux pane. No matching pane means it's outside tmux.
- If tmux isn't running, there are no panes. That isn't an error.

### 2. Name and status (server)

The server works these out; the page only shows them.

| Agent | Needs you | Working | Idle | Name |
|---|---|---|---|---|
| Claude Code | `status` is `waiting` | `busy` or `shell` | `idle` | `name` |
| Codex | title contains `Action Required` | title starts with a Braille spinner character (U+2800 to U+28FF) | otherwise | the title, without the spinner, the `Action Required` part and a last part equal to the folder's name |
| Antigravity | title contains `needs you` | last non-empty screen line starts with `esc to cancel` | that line starts with `? for shortcuts` | the title after `Antigravity CLI ·` |
| Grok, OpenCode | not known yet | not known yet | not known yet | the folder's name |

- Claude's fields come from `~/.claude/sessions/<pid>.json`. This works outside tmux too.
- Codex and Antigravity use tmux's pane title. Antigravity's screen line comes from `tmux capture-pane`.
- Check "needs you" first.
- When the status can't be told, it's **Running**, drawn with the idle mark. Never guess.
- When there's no name, use the folder's name.
- A named tmux session's name is the title, with the name above on the smaller line. Otherwise the name above is the title, with the folder on the smaller line. tmux gives unnamed sessions a number.
- A file that's missing, half-written or has an unknown status gives Running, not an error.
- The age is the time since the status changed. Claude's file gives it (`statusUpdatedAt`). For the rest, count from the first change the server sees, and show no age before that.
- Order: "Needs you" first, then the rest. Within each, oldest agent first, so rows don't jump around.

### 3. The live terminal (server)

For each open terminal, `node-pty` starts a tmux client in its own linked session, so choosing an agent on the page never changes the window on the user's computer:

`tmux new-session -t <session> -s agencia-<random> \; set-option destroy-unattached on \; set-option status off \; select-window -t <window>`

- This was tested on tmux 3.6: typing reaches the agent, closing removes only the linked session, and the computer gets its size back when typed in (D11).
- Set only the linked session's options. Never change a global option.
- The page asks for an agent by id. The server finds the pane. The page never sends a tmux name or command.
- Closing the page or choosing another agent ends the tmux client, never the agent.
- Leave `agencia-` sessions out when matching panes.
- Pause reading from the terminal while more than 1 MB waits to be sent to a slow phone, and resume when it drains. Without this the server's memory could grow without end.

### 4. Who can connect (server)

- Port 8767: fixed, so bookmarks keep working, and free on 2026-12-21.
- Listen on `127.0.0.1` and on the address from `tailscale ip -4`. Never on all addresses. If Tailscale isn't up, start on `127.0.0.1` and try again every 30 seconds, which covers a slow start after a reboot.
- Never run `tailscale serve` or `tailscale funnel`.
- Refuse any request whose `Host` isn't localhost, `127.0.0.1`, the Tailscale address, or this machine's Tailscale name, long or short (from `tailscale status --json`). This stops a website from pointing its own name at this machine.
- Refuse a WebSocket whose `Origin` doesn't match its `Host`. This stops other websites open in the user's browser from typing into their agents.

### 5. The page

Follow the mockup, with these additions:
- **Live updates:** the server sends the list whenever it changes. The page redraws only what changed, and keeps the selection and keyboard focus.
- **First choice:** on a computer, open the first agent in the list. On a phone, show the list.
- **Address:** the selected agent goes in the address after `#`, so a refresh and the phone's back button work.
- **Tab title:** "Agencia", or "(2) Agencia" when two agents need the user.
- **Terminal:** `xterm.js` in the mockup's dark colours in both themes, fitted to its space and refitted when that changes. Clicking an agent on a computer puts the cursor in its terminal.
- **Phone keys:** esc, tab, ctrl, up, down and enter. Ctrl stays pressed for the next key. Tapping one doesn't close the keyboard. Dragging up and down scrolls.
- **When the connection drops:** keep the last screen, show "Connection lost. Trying again…" above the terminal, and retry every 2 seconds, which is quick without flooding a sleeping phone.
- **When the selected agent ends:** say "This agent has ended." and leave the list as it is.
- Light and dark follow the device.
- Fonts are served by Agencia. The page loads nothing from the internet.

### 6. The shell change

Don't touch `~/.bashrc`. Claude makes this change after the user approves this spec: one line at the end of the file,

`[ -f ~/Projects/agencia/shell/agents-in-tmux.bash ] && . ~/Projects/agencia/shell/agents-in-tmux.bash`

- A new chat, a continued chat (`-c`, `--continue`, `-r`, `--resume`, `resume`) or a quoted prompt starts in tmux.
- Everything else runs exactly as today, such as `claude --version`, `claude -p`, `codex exec` and `claude --model …`. So does anything already inside tmux, or piped.
- If the agent stops with an error, the message stays until Enter is pressed.
- Known limit: inside tmux the agent gets the tab's folder and `PATH`, but not other variables set only in that tab.

## Tests

- **Finding agents:** from a fake `/proc` and fake tmux output: each agent, one outside tmux, one without a terminal, an agent inside an agent, a reused process number, and tmux not running.
- **Status and name:** every cell of the table, using these real titles:
  - `⠧ Approve creating probe2.txt | codex`, `[ ! ] Action Required | Approve creating probe2.txt | codex` and `[ . ] Action Required | …`, with a folder named `codex`;
  - `⚑ 1 needs you · Antigravity CLI · Create Probe.txt Shell Command`;
  - a missing, half-written and unknown Claude file.
- **Terminal,** on a real tmux with `TMUX_TMPDIR` in a temporary folder and a fake agent: output arrives, typing reaches it, resizing works, the other client's window doesn't change, and closing leaves the agent running and no `agencia-` session behind.
- **Who can connect:** a wrong `Host`, and a wrong or missing WebSocket `Origin`, are refused. The server never listens on all addresses.
- **Shell:** the cases in section 6 with fake agents, including a prompt ending in `;` and one with quotes and `$`.

## Done means

- `npm run typecheck` and `npm test` pass from a clean `npm ci`. `node-pty` compiles on Linux when installed; make sure npm is allowed to run its install script.
- Commit with a message starting "S1:" and ending with Codex's Co-Authored-By line.
- Don't install the service, change `~/.bashrc` or edit the brief. Report:
  - lines of code and tests;
  - anything in this spec that turned out wrong;
  - any decisions you made.
- **Claude afterwards:** runs it on this computer, checks it by eye against the mockup (computer and phone width, light and dark), runs the accessibility check, and tries it with a real agent. The user then opens it on their phone.
