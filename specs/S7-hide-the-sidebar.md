# S7: Hide the sidebar (T13)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D4, D22 and T13.
- **The mockup:** `~/Workspaces/Agencia/Mockups/Status and sidebar.html`. Build exactly this look.
- **`AGENTS.md`**, and all of `src/web/`. Build after S6.

Rules apply:
- everything under "Project rules" in `AGENTS.md`, above all the isolation rules: no real agents, no network, and none of the user's tmux sessions, agents, conversations or folders in tests;
- no writes outside the repo and temporary folders;
- never read `secrets/`, `.env` or `.key` files, or another process's environment;
- stop any process you start, by its process number. Never stop or restart anything you didn't start, including `agencia.service`.

## Shared pieces

- **Uses:** the header, the sidebar's top row, `needsCount` from the server, and the terminal's own resizing.
- **Adds:** a Hide sidebar button, a Show sidebar button, and one value in the browser's `localStorage`.
- **Nothing else.** No server change, keyboard shortcut, animation or dragging to resize.

## Why

- The user wants to collapse the sidebar.
- A shortcut would take a key away from the terminal, so there isn't one.

## Change

- **Hide sidebar** is beside + at the top of the sidebar. Pressing it removes the sidebar, and the terminal takes the full width.
- **Show sidebar** is then at the left of the header. Beside it is the number of agents that need the user, in the "Needs you" colour, and nothing when it's zero. Its label says it too: "Show sidebar, 2 need you".
- **The button must always be reachable while the sidebar is hidden:** with a session open, on New session, on an ended session, and with no agents at all.
- Focus moves from one button to the other.
- **Each browser remembers its own choice.** If storage isn't available, it still works until the page is closed. Apply it before the page first draws, so the sidebar doesn't flash.
- **On the phone nothing changes.** The list and the terminal are already separate screens there. A window made narrow while hidden shows the phone layout, and hides the sidebar again when widened.
- The terminal keeps its connection and resizes once.

## Tests

- The repo has no browser tests; don't add a package for them. Test any logic that can stand alone.
- Every existing test passes.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S7:" and ending with Codex's Co-Authored-By line.
- Don't restart the service or edit the brief. Report as in S6.
- **Claude afterwards:** checks every line of "Change" in a real browser, at desktop and phone width, light and dark, and runs the accessibility check. Then switches it on.
