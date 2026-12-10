// Browser bundle entry (built to dist/lunaspin-entry.js as window.LunaSpinEntry by `npm run build`).
//
// It needs dist/lunaspin-entry.wasm (Midnight's on-chain runtime) beside it: call
// `await LunaSpinEntry.init(wasmUrl)` once, then `LunaSpinEntry.practice(issuerSecret)` runs the
// contract in memory (src/practice.mjs). The fingerprints and the sealed address (src/keys.mjs)
// work without init().
//
// The bundle needs the compiled contract (src/managed/entry/contract/index.js), so it is built
// after `npm run compact`: in CI, not by hand.

import * as bg from '../node_modules/@midnight-ntwrk/onchain-runtime-v3/midnight_onchain_runtime_wasm_bg.js';

export * from './keys.mjs';

let started = null;
let engine = null;

/** Start Midnight's on-chain runtime. `source` is the .wasm file's address, or its bytes. */
export function init(source) {
  if (!started) {
    started = (async () => {
      const bytes = typeof source === 'string' ? await (await fetch(source)).arrayBuffer() : source;
      const { instance } = await WebAssembly.instantiate(bytes, { './midnight_onchain_runtime_wasm_bg.js': bg });
      bg.__wbg_set_wasm(instance.exports);
      if (typeof instance.exports.__wbindgen_start === 'function') instance.exports.__wbindgen_start();
      // only now: Compact's runtime uses the WebAssembly as it loads (src/engine.mjs)
      engine = await import('./engine.mjs');
      return true;
    })();
    started.catch(() => { started = null; });
  }
  return started;
}

/** The contract in memory, with `issuerSecret` as LunaSpin's issuer (practice only). init() first. */
export function practice(issuerSecret) {
  if (!engine) throw new Error('LunaSpin entry: call init() first, and wait for it');
  return engine.practice(issuerSecret);
}
