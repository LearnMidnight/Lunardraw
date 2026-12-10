// The browser bundle (dist/lunaspin-entry.js + .wasm), run as a page would run it: a plain script
// in the global scope, then init() with the WebAssembly, then the contract in memory. Needs
// `npm run compact` and `npm run build` first (the CI job does both); skipped otherwise.
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import vm from 'node:vm';

const js = new URL('../dist/lunaspin-entry.js', import.meta.url);
const wasm = new URL('../dist/lunaspin-entry.wasm', import.meta.url);
const built = existsSync(js) && existsSync(wasm);

// Like a <script> tag: the bundle runs in this realm's global scope (so its byte arrays, Web Crypto
// and WebAssembly are the page's own) and leaves window.LunaSpinEntry behind. Each load replaces
// the last one (a script's global can't be deleted), so every test starts fresh.
function load() {
  vm.runInThisContext(readFileSync(js, 'utf8'), { filename: 'lunaspin-entry.js' });
  return globalThis.LunaSpinEntry;
}

describe('browser bundle', { skip: built ? false : 'not built (npm run compact && npm run build)' }, () => {
  test('loads without the WebAssembly, and practice() waits for init()', () => {
    const E = load();
    assert.equal(typeof E.init, 'function');
    assert.throws(() => E.practice(E.randomSecret()), /init\(\) first/);
  });

  test('runs the contract in memory: one entry per pass per giveaway, strangers refused', async () => {
    const E = load();
    await E.init(readFileSync(wasm));
    const p = E.practice(E.randomSecret());
    const mine = E.randomSecret();
    const other = E.randomSecret();
    p.addPass(await E.passLeafOf(mine));
    p.addPass(await E.passLeafOf(other));
    const g = await E.giveawayIdOf('abc12345');
    const n = p.enter(mine, g, await E.ticketOf(E.randomSecret()));
    assert.equal(E.toHex(n), E.toHex(await E.nullifierOf(mine, g)));
    const again = await E.ticketOf(E.randomSecret());
    assert.throws(() => p.enter(mine, g, again), /already entered this giveaway/);
    p.enter(other, g, await E.ticketOf(E.randomSecret()));
    assert.throws(() => p.enter(E.randomSecret(), g, E.randomSecret()), /not on the list/);
    const list = p.entries();
    assert.deepEqual(list.map((e) => Number(e.seq)), [0, 1]);
    assert.ok(list.every((e) => E.toHex(e.giveaway) === E.toHex(g)));
    p.close(g);
    assert.throws(() => p.enter(other, g, E.randomSecret()), /closed/);
  });
});
