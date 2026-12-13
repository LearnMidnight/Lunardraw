# Rock Paper Spin

A blocky, old-school rock paper scissors game for two named players. Type two names, press **Play**, and two pixel-art hands pump "rock, paper, scissors, spin" and throw. Best of three by default (one round or best of five also work), ties replay automatically, and the winner gets a pixel certificate that saves as a PNG.

Status: draft. Not linked from lunardraw.io, not part of LunaSpin yet, and the throws do not come from Nightcast yet.

## Files

| File | What it is |
|---|---|
| `index.html` | The whole game in one file: HTML, CSS and plain JavaScript, no build step. Open it in a browser to play |
| `BOT-PLAN.md` | The plan for Discord and Telegram bots, with X as a later step |

## How it works

- **Hands** are drawn in code: each sprite is built from a few filled rectangles on an 18 × 17 grid, then outlined and shaded automatically, so there are no image files.
- **Throws.** Each round draws one random 32-bit number and splits it into two throws: player 1 gets `v mod 3`, player 2 gets `floor(v / 3) mod 3`. The draw rejects values at or above the largest multiple of 9 below 2^32, so all nine pairs are equally likely.
- **Certificate.** At the end of a match the page draws a certificate on a canvas: both names, every round's throws (ties included), the winner and score, date and time, a match ID (`RPS-` + 8 hex digits) and a line where the Nightcast verify link goes once it is wired up. **Save image** uses Claude's download feature when the page runs as a claude.ai artifact; anywhere else the page tells you to long-press or right-click the certificate to save it.

## The randomness hook

Today the number comes from the browser's `crypto.getRandomValues`. The one place to change is the block marked `RANDOMNESS SOURCE` in `index.html`:

```js
let randomSource = async function (req) {
  // req = { game: 'rock-paper-spin', match: 'RPS-…', round: n, players: [p1, p2] }
  return { value, source: 'browser', verifyUrl: null };
};
```

It is async on purpose, so a Nightcast request can be awaited there. Return `{ value, source: 'nightcast', verifyUrl }` and the round log and certificate pick up the source and the link.

## Plugging into LunaSpin

The page exposes a small interface on `window.RockPaperSpin`:

```js
RockPaperSpin.setRandomSource(async req => ({ value, source, verifyUrl })); // swap the draw
RockPaperSpin.onMatchEnd(result => { /* show, store or certify the result */ });
RockPaperSpin.lastResult(); // same object, or null before a match ends
```

`result` is `{ matchId, players, score, winner, rounds: [{ round, throws, winner, value, source, verifyUrl }], finishedAt }`.

Suggested path to a LunaSpin mode (not done here):

1. Move the rules (the split, who beats whom, best-of logic) into a shared module next to `lunaspin/src/core.js`, with a PHP twin if the theme's server needs to recheck results, as LunaSpin already does.
2. Seed one Nightcast request per match from both names, the match ID and the best-of setting, under its own tag (for example `rockpaperspin|v1`).
3. Take throws from Nightcast's output the way LunaSpin takes winners: word `2(r−1)` and `2(r−1)+1` through `randomWord`, each turned into 0–2 with `@nightcast/sdk`'s `uniformInt(3)`. Ties use the next round number, so the whole match is fixed by one output and anyone can replay it.
4. Reuse LunaSpin's certificate checks (request id, fulfilled output, tag, oracle key) for the verify link.

## Fairness, honestly

Until step 2 is done, the page's own log says the numbers came from the browser. Nothing on the page claims a proof it does not have.
