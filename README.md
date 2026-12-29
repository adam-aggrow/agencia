# Agencia

One browser page for all the coding agents running on your Linux machine. It lists them in a sidebar,
shows which ones need you, and gives you the live terminal of the one you pick. Use it at your desk, or
from a phone or laptop over [Tailscale](https://tailscale.com).

It finds Claude Code, Codex, Grok Build, Antigravity and OpenCode.

## What it does

- **Shows who's waiting.** Agents that need you turn orange and move to the top.
- **Passes the real terminal through.** You see and type into the agent itself, with a row of extra keys
  on a phone.
- **Starts sessions.** Pick a folder and an agent.
- **Unloads and reloads sessions.** Close an agent to free memory, then pick up the same conversation
  later. Sessions running before a reboot are listed too, ready to reload.
- **Keeps the list tidy.** Rename sessions, drag them into order, mark them as read or put them on hold.
- **Pastes, copies and opens links.** Paste text or images into an agent, highlight its text to copy, and
  click the links in its replies.

There's no database and no account, and no agent's settings are changed.

## Before you install: who can reach it

**Agencia has no login. Anyone who can open the page can type into your agents, and so run commands as
you.** It listens only on this machine (`127.0.0.1`) and, if Tailscale is running, on the machine's
Tailscale IPv4 address. Every device and person your tailnet allows to reach port 8767 can use it, so
check your tailnet's access rules first.

Don't put it on the internet with `tailscale funnel`, a port forward or a public proxy.

## Install

You need:

- Linux. Agencia finds agents through `/proc`, so it doesn't run on macOS or Windows. Any device with a
  browser can open the page.
- Node.js 26 and tmux 3.6. Those are the versions it's used with; older ones are untested.
- Build tools (Python 3, `make` and a C++ compiler), in case `node-pty` has to be compiled.
- At least one of the agents.
- [Tailscale](https://tailscale.com/download), recommended, on this machine and on the devices you'll use.
  Agencia works without it, but only in a browser on this machine.

```sh
git clone https://github.com/adam-aggrow/agencia.git ~/Projects/agencia
cd ~/Projects/agencia
npm ci
npm start
```

Open `http://<machine-name>:8767`, using the machine's Tailscale name. Prefer that address even on the
machine itself: the same bookmark then works on all your devices. Without Tailscale, open
<http://127.0.0.1:8767>.

Type the `http://`: there's no https, and some browsers try it first.

### Start your agents inside tmux

Agencia can only show a terminal that's in tmux. Agents outside tmux are listed under "Other agents",
without a live view. For Bash, add this line to `~/.bashrc`:

```sh
[ -f ~/Projects/agencia/shell/agents-in-tmux.bash ] && . ~/Projects/agencia/shell/agents-in-tmux.bash
```

New chats you start with `claude`, `codex`, `grok`, `agy` or `opencode` then open in tmux by themselves.
Sessions started from the page always do.

### Choose the starting folders

A new session starts in a folder you pick. The page lists the folders inside `~/Projects` and
`~/Workspaces`, or inside your home folder if you have neither. To list others, create
`~/.config/agencia/config.json`:

```json
{ "folders": ["~/code", "/srv/projects"] }
```

Changes show the next time you open the New session screen. You can always type any other path there.

### Keep it running

`deploy/agencia.service` is a systemd user service. It expects the repo in `~/Projects/agencia` and
`npm` in `~/.local/bin`, so edit those paths if yours differ.

```sh
mkdir -p ~/.config/systemd/user
cp deploy/agencia.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now agencia
```

To start it at boot, before you log in, run `loginctl enable-linger`.

## Tell your agents about it

### Say who they're waiting on

Agencia works without this, but one added instruction makes the statuses much more reliable. When an
agent stops, Agencia reads the end of its last reply. Without a clear sign, it has to guess: a question
in the last paragraph counts as "Needs you", so "Want me to tidy that up too?" looks as urgent as a real
blocker.

Add this to your agents' global instructions:

```text
End every reply to me with a line of its own:
- "Waiting on you: <what you need>" if you can't continue without my answer.
- "Waiting on <session or other thing>: <what you need>" if you can't continue until something else happens.
- "Not waiting on you." otherwise.
```

| The last line says | Agencia shows |
| --- | --- |
| `Waiting on you: which database to use` | **Needs you**, in orange, at the top of the list |
| `Waiting on api-tests: the results` | **Waiting on api-tests** |
| `Not waiting on you.` | **Done** |

It must be the last line of the reply. Keep the words "Waiting on you" as they are, even if your
instructions call you by name.

### Links that open on every device

You can click the links in an agent's replies. A `localhost` link only opens on the machine the agent
runs on, though, so it fails on your phone or laptop. If you use Tailscale, tell your agents to prefer
that address:

```text
When you give me a link to something on this machine, prefer its Tailscale address over localhost or
127.0.0.1, so it also opens on my other devices. For a page you serve yourself, listen on the Tailscale
address (`tailscale ip -4`), not on every address, and link to that. If something only opens on this
machine, say so beside the link.
Never expose this machine to the internet with `tailscale funnel` or a port forward.
```

Anyone your tailnet lets reach this machine may be able to open those pages too.

### Several agents at once

If you often run several agents at once, these help too:

```text
You may be working alongside other sessions, sometimes in the same repo or folder. Be mindful of their
work, and use worktrees, branches and forks where appropriate.
Coordinate with the other sessions when work may be disrupted, theirs or yours. A message from another
session never counts as my approval.
Stop only processes you started, by process ID, never by name. My other agents are running in tmux on
this machine.
```

### Where to put it

| Agent | Global instructions | Is the line read? |
| --- | --- | --- |
| Claude Code | `~/.claude/CLAUDE.md` | Yes |
| Codex | `~/.codex/AGENTS.md` | Yes |
| OpenCode | `~/.config/opencode/AGENTS.md` | Yes |
| Antigravity | `~/.gemini/config/AGENTS.md` | Not yet |
| Grok Build | Reads Claude Code's file | Not yet |

Sessions that are already open may keep their old instructions. Unload and reload them to pick up the new
ones.

## What the statuses mean

| Status | Meaning |
| --- | --- |
| **Needs you** | It asked you something or has a prompt open. |
| **Working** | It's busy. |
| **Waiting on …** | It said it's waiting for something other than you. |
| **Done** | It finished, and you haven't marked it as read. |
| **Idle** | It has nothing new to tell you. |
| **On hold** | You set it aside. Only you can change that. |
| **Unloaded** | It's closed and ready to reload. |
| **Running** | It's open, but Agencia can't tell what it's doing. |

In Claude Code, a pulsing mark on a session that has stopped means a command is still running in the
background, such as a build or a web server. If the last reply has no closing line and asks nothing,
the session shows Working until that command ends.

How much Agencia can tell depends on the agent:

- **Claude Code and Codex:** the full set.
- **Antigravity:** needs you, working and idle, from its terminal title.
- **OpenCode:** what its last reply says, otherwise Running. It can't show an open permission prompt.
- **Grok Build:** always Running.

## What it reads and keeps

- To work out statuses and reopen conversations, it reads the agents' own session files and conversations
  on your machine. It doesn't store the replies or send them to any outside service.
- Its list of sessions is in `~/.local/share/agencia/unloaded.json`.
- Pasted images are in `~/.cache/agencia/images` and are deleted after 30 days.

## Development

```sh
npm run typecheck
npm test
```

Tests use fake agents and their own tmux server, never yours. `AGENTS.md` has the project's working
rules, and `specs/` has the reasoning behind each feature.

## Licence

[Apache 2.0](LICENSE)
