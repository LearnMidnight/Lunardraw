# Rock Paper Spin bots: plan

Plan only. No bot accounts, tokens, servers or posts exist yet.

## One shared core

The web page, a LunaSpin mode and every bot call the same module for:

- the rules: the split into two throws, who beats whom, best-of and tie replays;
- the random source: browser crypto today, Nightcast later;
- the certificate drawing: the same canvas code, run in Node with a canvas library for the bots.

That way a match with the same names, match ID and random output looks and ends the same everywhere.

## Discord

- A slash command: `/rps name1 name2` with an optional `best-of` (1, 3 or 5).
- The bot defers the reply, runs the match on the server, and renders the battle as a short animated GIF (the pump, then each round's throws) or a strip of frames if a GIF is too large.
- It then posts the winner's certificate PNG with the match ID and, once Nightcast is live, the verify link.
- Needs: a Discord application and bot token (kept in a secret store, never in the repo), the `applications.commands` scope, and a small always-on service (the existing `deploy/systemd/` setup would fit).

## Telegram

- A command: `/rps name1 name2`, working in groups and direct chats.
- Same flow: animated battle (GIF or MP4, which Telegram plays inline), then the certificate image with the match ID and verify link.
- Needs: a bot token from BotFather in a secret store, and a webhook or long polling from the same service.

## X, later

- A bot could reply to a mention such as "@bot rps Ben Mia" with the certificate image.
- X's API is paid and tightly rate limited, so this comes after Discord and Telegram have shown people use it.

## Safety notes for when it is built

- Names are user text: render them as text only, cap their length (12 characters on the page), and strip mentions so the bot cannot be used to ping people.
- Rate-limit commands per user and per chat.
- Keep tokens in the server's secret store and out of logs.
