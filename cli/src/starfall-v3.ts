/**
 * Starfall v3 (starfall-v3/) on a live network, for its keeper: Starfall v2 with each draw's value
 * taken from the Nightcast threshold network (stage 14: requestFor and valueFor) instead of an
 * oracle key. The game, its Treasury and the network contract it was deployed against, their
 * providers (opening a draw and finalising one call the Treasury; revealing a draw calls the
 * network's requestFor, and taking its value calls valueFor), the keeper's view, the chain adapter
 * and the deployment record (`deployments/starfall-v3-<network>.json`, written by
 * starfall-v3/deploy/deploy.mjs).
 *
 * The compiled contracts live outside the npm build, in one folder (LUNARDRAW_STARFALL_V3_OUT, or
 * starfall-v3/deploy/out): `settlement` and `treasury` (Compact 0.36, with keys) and `network`, a
 * copy of the Nightcast checkout's network/threshold/check/out-net that the network contract was
 * deployed from (its verifier keys are checked against the chain's: the cross-contract proofs need
 * its prover keys).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeContractAddress } from '@midnight-ntwrk/compact-runtime';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { NodeZkConfigProvider, nodeZkConfigRegistry } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { inMemoryPrivateStateProvider, type MidnightWalletProvider } from '@midnight-ntwrk/testkit-js';
import type { StarfallView } from '@lunardraw/keeper';
import { type Session, TX_TTL_SECONDS } from '@nightcast/deploy';
import { deploymentsDir } from './deployment.js';
import type { PrivateStateStore } from './starfall.js';
import {
  joinStarfallV2,
  MidnightStarfallV2Chain,
  readV2Ledger,
  type StarfallV2,
  type StarfallV2Calls,
  type StarfallV2Providers,
  starfallV2ViewOf,
  V2_GAME,
  V2_TREASURY,
  type V2StateSource,
} from './starfall-v2.js';

/* eslint-disable @typescript-eslint/no-explicit-any -- the generated v3 modules are loaded at run time */
type Module = any;

export const V3_NETWORK = 'network';

/** Where the compiled v3 contracts are: LUNARDRAW_STARFALL_V3_OUT, or starfall-v3/deploy/out in this checkout. */
export const starfallV3Out = (override = process.env.LUNARDRAW_STARFALL_V3_OUT): string =>
  override || fileURLToPath(new URL('../../starfall-v3/deploy/out', import.meta.url));

/** The game and Treasury (as v2's, so v2's ledger reading and witnesses serve) and the network contract's code. */
export type StarfallV3 = StarfallV2 & { N: Module };

/**
 * The compiled game, Treasury and network contract. `keys`: also check the prover keys the keeper
 * uses are there (requestDraw proves the network's requestFor with it; fulfilDraw its valueFor).
 */
export const loadStarfallV3 = async (out = starfallV3Out(), { keys = false } = {}): Promise<StarfallV3> => {
  const index = (name: string) => join(out, name, 'contract', 'index.js');
  for (const name of [V2_GAME, V2_TREASURY, V3_NETWORK]) {
    if (!existsSync(index(name))) {
      throw new Error(
        name === V3_NETWORK
          ? `no compiled network contract in ${join(out, name)}: copy the Nightcast checkout's network/threshold/check/out-net there (the one the network contract was deployed from)`
          : `no compiled Starfall v3 ${name} in ${out}: compile it with Compact 0.36 (compactc starfall-v3/src/${name}.compact ${join(out, name)})`,
      );
    }
  }
  if (keys) {
    const need = [[V2_GAME, 'requestDraw'], [V2_GAME, 'fulfilDraw'], [V2_GAME, 'settleBatch'], [V2_TREASURY, 'release'], [V3_NETWORK, 'requestFor'], [V3_NETWORK, 'valueFor']] as const;
    for (const [name, circuit] of need) {
      if (!existsSync(join(out, name, 'keys', `${circuit}.prover`))) {
        throw new Error(`${join(out, name, 'keys')} has no prover key for ${circuit}: compile ${name} with its keys (without --skip-zk)`);
      }
    }
  }
  const G = await import(pathToFileURL(index(V2_GAME)).href);
  const T = await import(pathToFileURL(index(V2_TREASURY)).href);
  const N = await import(pathToFileURL(index(V3_NETWORK)).href);
  return { out, G, T, N };
};

// ------------------------------------------------------------------ the ledger

/**
 * A v3 ledger as the shared Starfall view reads it. v3 has no oracle key: its draws are answered by
 * the network, so to the view the key is always ready, no change is pending, and each draw's key is
 * nobody's (the draw's network request id is read from the ledger itself, not the view).
 */
const asV2Ledger = (l: any): any => {
  const noKey = { x: 0n, y: 0n };
  const draws = {
    [Symbol.iterator]: function* () {
      for (const [id, d] of l.draws as Iterable<[bigint, any]>) yield [id, { ...d, oracleKey: noKey }];
    },
    member: (id: bigint) => l.draws.member(id),
    lookup: (id: bigint) => ({ ...l.draws.lookup(id), oracleKey: noKey }),
    isEmpty: () => l.draws.isEmpty(),
    size: () => l.draws.size(),
  };
  return new Proxy(l, {
    get: (t, k) => {
      if (k === 'oracleKeyReady') return true;
      if (k === 'proposedOracleKey') return { is_some: false, value: noKey };
      if (k === 'oracleKeyChangeAt') return 0n;
      if (k === 'oracleKeyApproved') return false;
      if (k === 'draws') return draws;
      return t[k];
    },
  });
};

/** The keeper's view of a v3 ledger: v2's view (format, syndicates, members' parts), with no oracle key. */
export const starfallV3ViewOf = (G: Module, l: any): StarfallView => starfallV2ViewOf(G, asV2Ledger(l));

/** The network contract's ledger at `address`. */
export const readNetworkLedger = (N: Module, publicData: V2StateSource, address: string): Promise<any> => readV2Ledger(N, publicData, address);

/**
 * Whether the network has a value for draw `n`'s request: the draw is requested, its request is on
 * the network contract, and the committee has finalised it (what valueFor needs).
 */
export const networkAnsweredFor = async (v3: StarfallV3, publicData: V2StateSource, game: string, network: string, n: bigint): Promise<boolean> => {
  const l = await readV2Ledger(v3.G, publicData, game);
  if (!l.draws.member(n)) return false;
  const rid: Uint8Array = l.draws.lookup(n).request;
  const nl = await readNetworkLedger(v3.N, publicData, network);
  if (!nl.requests.member(rid)) return false;
  return nl.requests.lookup(rid).status === v3.N.Status.fulfilled;
};

// ------------------------------------------------------------------ the providers

/** How long a proof may take on the proof server. */
const PROVE_TIMEOUT_MS = 60 * 60_000;

/**
 * The game's providers. The proof provider finds every contract's keys under the out folder (the
 * registry binds each call to its contract by verifier key), and the module provider resolves the
 * Treasury and the network contract by address.
 */
export const starfallV3Providers = async (session: Session, wallet: MidnightWalletProvider, v3: StarfallV3, treasuryAddress: string, networkAddress: string) => {
  const registry = await nodeZkConfigRegistry(v3.out);
  return {
    privateStateProvider: inMemoryPrivateStateProvider(),
    publicDataProvider: indexerPublicDataProvider(session.config.indexer, session.config.indexerWS),
    zkConfigProvider: new NodeZkConfigProvider(join(v3.out, V2_GAME), { verify: 'require-if-present' }),
    proofProvider: httpClientProofProvider(session.config.proofServer, registry, { timeout: PROVE_TIMEOUT_MS }),
    walletProvider: wallet,
    midnightProvider: wallet,
    config: { networkId: session.config.networkId, ttlSeconds: TX_TTL_SECONDS },
    contractModuleProvider: {
      resolve: (a: unknown) => (String(a) === treasuryAddress ? () => v3.T : String(a) === networkAddress ? () => v3.N : undefined),
    },
  } as unknown as StarfallV2Providers;
};

/** Join the deployed v3 game (its witnesses are v2's less the oracle's, which nothing calls). */
export const joinStarfallV3 = (providers: StarfallV2Providers, v3: StarfallV3, contractAddress: string, privateState: Record<string, unknown>) =>
  joinStarfallV2(providers, v3, contractAddress, privateState) as Promise<StarfallV3Calls>;

type CallResult = { public?: { txId?: string }; private?: { result?: unknown } };
type NextDraw = { salesClose: bigint; seedCommitment: Uint8Array; final: boolean };
type MaybeNext = { is_some: boolean; value: NextDraw };
const NO_NEXT: MaybeNext = { is_some: false, value: { salesClose: 0n, seedCommitment: new Uint8Array(32), final: false } };

export interface StarfallV3Calls extends Omit<StarfallV2Calls, 'callTx'> {
  callTx: Omit<StarfallV2Calls['callTx'], 'requestDraw' | 'fulfilDraw'> & {
    requestDraw(n: bigint, seed: Uint8Array, next: MaybeNext, now: bigint, bucket: bigint, refundTo: { bytes: Uint8Array }): Promise<CallResult>;
    fulfilDraw(n: bigint): Promise<CallResult>;
  };
}

/** What the network takes with a request, worked out when the transaction is made. */
export type NetworkTiming = { slack: bigint; answerSecs: bigint };

/**
 * The time a request carries, and the answering time its deadline falls in. The network checks the
 * stamp is within its slack of the block's time when it lands, so it is set `leadSecs` ahead (the
 * proof and the landing come first), and the bucket is the one `stamp + answerSecs` is in.
 */
export const requestStamp = (nowMs: number, leadSecs: number, t: NetworkTiming): { now: bigint; bucket: bigint } => {
  if (BigInt(leadSecs) >= t.slack) throw new Error(`a lead of ${leadSecs} s is not inside the network's slack of ${t.slack} s`);
  const now = BigInt(Math.floor(nowMs / 1000) + leadSecs);
  return { now, bucket: (now + t.answerSecs) / t.answerSecs };
};

/**
 * A live v3 deployment for its keeper: v2's adapter, with draws opened and revealed through v3's
 * requestDraw (which carries the network's time stamp, bucket and refund address; the sender pays
 * the network's fee) and each value taken with fulfilDraw.
 */
export class MidnightStarfallV3Chain extends MidnightStarfallV2Chain {
  constructor(
    private readonly v3: StarfallV3,
    private readonly v3Contract: StarfallV3Calls,
    private readonly v3Source: V2StateSource,
    privateState: PrivateStateStore,
    contractAddress: string,
    private readonly networkAddress: string,
    /** Where the network sends the fee back if it voids a request (the keeper's wallet). */
    private readonly refundTo: Uint8Array,
    base: Record<string, unknown> = {},
    proveLeadSecs = 300,
    /** How far ahead a request's time stamp is set (inside the network's slack). */
    private readonly requestLeadSecs = 240,
    private readonly clockMs: () => number = Date.now,
    beforeTx?: () => Promise<unknown>,
  ) {
    super(v3, v3Contract as unknown as StarfallV2Calls, v3Source, privateState, contractAddress, base, proveLeadSecs, clockMs, beforeTx);
  }

  override ledger(): Promise<any> {
    return readV2Ledger(this.v3.G, this.v3Source, this.contractAddress);
  }

  override async view(): Promise<StarfallView> {
    return starfallV3ViewOf(this.v3.G, await this.ledger());
  }

  /** The network's settings a request needs, read from its contract. */
  async networkTiming(): Promise<NetworkTiming> {
    const nl = await readNetworkLedger(this.v3.N, this.v3Source, this.networkAddress);
    return { slack: BigInt(nl.slack), answerSecs: BigInt(nl.answerSecs) };
  }

  private async callRequestDraw(n: bigint, seed: Uint8Array, next: MaybeNext): Promise<string | undefined> {
    const timing = await this.networkTiming();
    // The stamp is worked out inside the call, after the wallet has waited for the tip, so it isn't stale.
    return this.send(() => {
      const { now, bucket } = requestStamp(this.clockMs(), this.requestLeadSecs, timing);
      return this.v3Contract.callTx.requestDraw(n, seed, next, now, bucket, { bytes: this.refundTo });
    });
  }

  override async openDraw(salesClose: bigint, seedCommitment: Uint8Array, final = false): Promise<string | undefined> {
    return this.callRequestDraw(0n, new Uint8Array(32), { is_some: true, value: { salesClose, seedCommitment, final } });
  }

  override async requestDraw(n: bigint, seed: Uint8Array, next?: NextDraw): Promise<string | undefined> {
    return this.callRequestDraw(n, seed, next ? { is_some: true, value: next } : NO_NEXT);
  }

  override async fulfilDraw(n: bigint): Promise<string | undefined> {
    return this.send(() => this.v3Contract.callTx.fulfilDraw(n));
  }

  /** Whether the network has answered draw `n`'s request (the keeper's `networkAnswered`). */
  networkAnswered(n: bigint): Promise<boolean> {
    return networkAnsweredFor(this.v3, this.v3Source, this.contractAddress, this.networkAddress, n);
  }

  get networkAddressBytes(): Uint8Array {
    return encodeContractAddress(this.networkAddress);
  }
}

// ------------------------------------------------------------------ the deployment record

export type StarfallV3Record = {
  network: string;
  /** The game. */
  contractAddress: string;
  treasuryAddress: string;
  /** The Nightcast threshold network contract every draw asks. */
  networkAddress: string;
  deployedAt: string;
  /** "rehearsal" (test keys, kept on this machine) or "deploy" (the real one). */
  mode: string;
  parameters: {
    organiserCommitment: string;
    settlementKey: { x: string; y: string };
  };
};

export const starfallV3RecordPath = (network: string): string => join(deploymentsDir(), `starfall-v3-${network}.json`);

export const readStarfallV3Record = (network: string, path = starfallV3RecordPath(network)): StarfallV3Record => {
  if (!existsSync(path)) throw new Error(`no Starfall v3 deployment record at ${path} (starfall-v3/deploy/deploy.mjs writes it)`);
  return JSON.parse(readFileSync(path, 'utf8')) as StarfallV3Record;
};
