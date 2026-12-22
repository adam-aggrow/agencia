# Agencia: working instructions

This project follows the **Software projects playbook** at
`~/workbench-data/profiles/playbooks/Software projects/current.md`. Read it before starting work.
This file adds this project's own rules. It may make the playbook stricter, but never contradicts it.

## The brief

The project's brief is `~/Workspaces/Agencia/Agencia brief.html`. It holds the homes map, the
decisions and the to-dos, and it's the only to-do list.

- Read the homes map before adding anything. A new home, or a new connection between homes, is a
  decision for Adam.
- Only the groomer edits the brief. Builders report decisions in their final message instead.

## Roles

- **Adam** decides.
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

- Keep it to a list and a terminal. Extra panels and features need Adam's yes (D2).
- Never use Adam's own tmux server, agents or home folder in tests. Set `TMUX_TMPDIR` and `HOME` to a
  temporary folder, and use fake agent programs.
- Read only `<pid>.json` in `~/.claude/sessions`. Never open the `.key` files beside them.
- Anything that can reach the page can run commands as Adam (D7). Never widen where it listens.
