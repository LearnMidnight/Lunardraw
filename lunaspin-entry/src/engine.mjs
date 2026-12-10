// The part of the browser bundle that needs Midnight's runtime running: Compact's runtime calls
// into the WebAssembly as soon as it loads, so src/browser.mjs imports this only after init().

import * as runtime from '@midnight-ntwrk/compact-runtime';
import * as contract from './managed/entry/contract/index.js';
import { Practice } from './practice.mjs';

export const practice = (issuerSecret) => new Practice(runtime, contract, issuerSecret);
export { runtime, contract };
