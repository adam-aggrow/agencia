# Agencia: working instructions

This project follows the owner's **Software projects playbook**, which is kept outside this repo. Read it
before starting work.
This file adds this project's own rules. It may make the playbook stricter, but never contradicts it.

## The brief

The project's brief is `~/Workspaces/Agencia/Agencia brief.html`. It holds the homes map, the
decisions and the to-dos, and it's the only to-do list.

- Read the homes map before adding anything. A new home, or a new connection between homes, is a
  decision for the owner.
- Only the groomer edits the brief. Builders report decisions in their final message instead.

## Roles

- **The owner** decides.
- **Groomer:** Claude Code.
- **Builder:** Codex.

Specs live in `specs/`, numbered S1, S2…

## Commands

- Install: `npm ci`
- Run: `npm start`
- Typecheck: `npm run typecheck`
- Test: `npm test`

A change is done when the typecheck and tests pass.

## Project rules

- Keep it to a list and a terminal. Extra panels and features need the owner's yes (D2).
- Isolate every test, including manual checks, scratch experiments and temporary copies of Agencia.
  Never use the user's tmux server, agent installations or home folder. Use fake agent programs.
- Before starting Agencia or tmux, set `HOME`, `TMUX_TMPDIR` and the XDG data, config, state and cache
  directories inside the temporary test folder. Pass these settings to all child processes.
  Redirecting `XDG_DATA_HOME` alone can leave the real launcher exposed to updates.
- Check that agent commands resolve to the fakes inside the test folder. Never link back to the user's
  agent files or let a test install, update or relink a launcher in their home folder.
- Read only `<pid>.json` in `~/.claude/sessions`. Never open the `.key` files beside them.
- Anything that can reach the page can run commands as the user (D7). Never widen where it listens.
- This repo is public. In specs, code, tests and commit messages, give the need behind a change in plain
  words and never quote or name the owner. Their words stay in the brief. Leave out the names of their
  clients, sessions, other projects and other private work.
