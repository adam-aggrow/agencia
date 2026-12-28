# S14: Open links from a session (T22)

## Read first

- **In the brief (`~/Workspaces/Agencia/Agencia brief.html`):** D2, D29, D31, H2, H4 and T22.
- **`AGENTS.md`**, `specs/S13-copy-text.md`, `src/server/terminal.ts`, `src/web/terminal.ts`, and `linkHandler` and `registerLinkProvider` in `node_modules/@xterm/xterm/typings/xterm.d.ts`. Build after S13.

Every rule in `AGENTS.md` applies, above all the isolation rules. Never stop or restart anything you didn't start, including `agencia.service`.

## Shared pieces

- **Uses:** xterm's `linkHandler` for labelled links and its link provider for plain ones, and S13's handling of clicks.
- **Adds:** one option on the viewing tmux client, and a small part of the page's terminal code for links.
- **Nothing else.** No new dependency, no change to the user's tmux settings or `terminal-features`, no list of links.

## Why

- The user wants to click the links agents put in their replies, both plain addresses and links behind a label.
- **Labelled links** are the terminal's own hyperlinks (OSC 8). Measured on 2026-12-27 with tmux 3.6: tmux keeps them, but its default features for `xterm*` leave out `hyperlinks`, so the viewing client never receives the address. Started with `-T hyperlinks`, the client receives it.
- **Plain addresses** arrive as text, and nothing in the page makes them links.

## Change

- **Server:** start the viewing client with `-T hyperlinks`. It applies to that client only.
- **Which links:** `http://` and `https://` only, for both kinds. Check by parsing the address, not by how it starts. Anything else, such as `file:` or `javascript:`, isn't a link: the file is on the workstation, not on the device in use.
- **Plain addresses:** leave out punctuation that ends the sentence, and a closing bracket or quote that has no opening one inside the address. Join an address that runs over several rows when it fills a row to the terminal's right edge and carries on at the start of the next. The whole address must open from any of its rows. tmux redraws rows, so don't rely on xterm marking them as wrapped.
- **Opening:** a click, or a tap on the phone, opens a new tab and leaves Agencia where it is. The new page must get no access to Agencia's window and no referrer. Don't show xterm's own confirmation. A click that opens a link isn't also sent to the agent. A drag that starts on a link still highlights, and a double click still selects.
- **Seeing where it goes:** a label can hide a different address, so hovering shows the full address, as text, in a tooltip. Links are underlined on hover with the pointer cursor. The tooltip mustn't resize the terminal or cover the link.
- Clicks anywhere else behave as in S13.

## Tests

- **Server, in the isolated tmux:** a labelled link's address reaches the page's connection.
- **Page:** labelled and plain links; both on one row; punctuation and brackets, including an address with brackets in it; an address over two and three rows, and one that ends exactly at the edge with ordinary text after it; other kinds of address; the new tab's protection; a click on a link sends the agent nothing, and one beside it does; drag and double click on a link.
- **Unchanged:** every existing test.

## Done means

- `npm run typecheck` and `npm test` pass.
- Commit with a message starting "S14:" and ending with Codex's Co-Authored-By line.
- Don't restart the service or edit the brief. Report anything in this spec that turned out wrong, and any decisions you made.
- **Claude afterwards:** checks it in a browser at desktop and phone size, then switches it on.
