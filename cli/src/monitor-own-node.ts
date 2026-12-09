/**
 * Monitor checks for our own Midnight node and indexer (added 9 Dec 2026).
 *
 * Blockfrost closes Midnight Preprod on 30 Dec 2026, so the services are moving to a node and an
 * indexer of our own, on a machine at home (the Optiplex) that the VM reaches over Tailscale. That
 * machine has lost power three times in three days, and the node once came back unable to accept
 * blocks while still answering. So each run asks, from the VM:
 * - the node (`--own-node`, its RPC over HTTP): does it answer, how many peers, which block;
 * - the indexer (`--own-indexer`, its GraphQL): does it answer, which block.
 * and the monitor keeps, between runs, the last block each was seen on and when that changed.
 *
 * Pure: `trackOwnNode` updates what is kept, `ownNodeAlerts` turns it into alerts and
 * `ownNodeDigest` into lines for the daily summary.
 */
import type { Alert } from './monitor.js';

export type OwnNodeInput = {
  nodeUrl: string;
  indexerUrl?: string;
  node?: { peers: number; isSyncing: boolean; best: number };
  nodeError?: string;
  indexer?: { height: number };
  indexerError?: string;
};

/** Kept between runs (in the monitor's state): the last block seen and when it last moved. */
export type OwnNodeTrack = {
  best?: number;
  bestMovedAt?: number;
  indexer?: number;
  indexerMovedAt?: number;
  /** When the node last answered at all. */
  nodeSeenAt?: number;
};

export type OwnNodeConfig = {
  /** Minutes with no new block before the node counts as stuck (Preprod makes one every 6 s). */
  stuckMins: number;
  /** Minutes the indexer may stand still while the node is ahead of it. */
  indexerStuckMins: number;
  /** How far ahead (blocks) the node must be for a still indexer to count. */
  indexerBehind: number;
};

export const OWN_NODE_DEFAULTS: OwnNodeConfig = { stuckMins: 15, indexerStuckMins: 30, indexerBehind: 50 };

const MIN = 60_000;
const OPTIPLEX = 'the Optiplex at home';
const LINK = (url: string) => {
  const host = /^https?:\/\/([^/:]+)/.exec(url)?.[1] ?? url;
  return [`tailscale ping -c 3 ${host}`, `tailscale status`];
};
const ON_OPTIPLEX = 'On the Optiplex (ssh omegacandle@10.0.0.75), from /data/midnight-preprod: the guide\'s A2 and A5 (docker compose ps, the node\'s last Syncing line)';

/** The node's and the indexer's positions after this run. */
export const trackOwnNode = (prev: OwnNodeTrack | undefined, inp: OwnNodeInput, now: number): OwnNodeTrack => {
  const t: OwnNodeTrack = { ...prev };
  if (inp.node) {
    t.nodeSeenAt = now;
    if (t.best === undefined || inp.node.best !== t.best) {
      t.best = inp.node.best;
      t.bestMovedAt = now;
    }
  }
  if (inp.indexer) {
    if (t.indexer === undefined || inp.indexer.height !== t.indexer) {
      t.indexer = inp.indexer.height;
      t.indexerMovedAt = now;
    }
  }
  return t;
};

const ago = (now: number, at: number | undefined) => (at === undefined ? undefined : Math.round((now - at) / MIN));

/** Alerts, given this run's answers and what is kept (already updated with `trackOwnNode`). */
export const ownNodeAlerts = (inp: OwnNodeInput, track: OwnNodeTrack, now: number, cfg: OwnNodeConfig = OWN_NODE_DEFAULTS): Alert[] => {
  const out: Alert[] = [];
  if (!inp.node) {
    const seen = ago(now, track.nodeSeenAt);
    out.push({
      key: 'ownnode:down',
      kind: 'problem',
      title: `Our own Midnight node (${OPTIPLEX}) isn't answering`,
      detail:
        `From the VM over Tailscale: ${inp.nodeError ?? 'no answer'}.${seen !== undefined ? ` It last answered ${seen} minutes ago.` : ''} ` +
        'Most likely a power cut or the home internet; also possible: the machine is off, Tailscale is down, or the node container stopped. ' +
        'Services that read the chain through it pause until it is back.',
      check: [...LINK(inp.nodeUrl), ON_OPTIPLEX],
    });
  } else {
    if (inp.node.peers === 0) {
      out.push({
        key: 'ownnode:peers',
        kind: 'problem',
        title: 'Our own Midnight node has no peers',
        detail: 'It answers but is talking to no other node, so it gets no new blocks. After an internet outage, a clean restart usually fixes it (guide A6).',
        check: [ON_OPTIPLEX, 'docker compose restart -t 60 midnight-node   (on the Optiplex, from /data/midnight-preprod)'],
      });
    }
    const still = ago(now, track.bestMovedAt);
    if (still !== undefined && still >= cfg.stuckMins) {
      out.push({
        key: 'ownnode:stuck',
        kind: 'problem',
        title: `Our own Midnight node has been on block ${track.best} for ${still} minutes`,
        detail:
          `It answers (${inp.node.peers} peer(s)) but takes no new blocks. After a power cut this can be the node's "root should be in the arena" bug: ` +
          'check its log for "arena" or "Verification failed" before restarting anything (guide A7).',
        check: [ON_OPTIPLEX, 'docker compose logs --tail 400 midnight-node 2>&1 | grep -E "arena|Verification failed" | tail -3   (on the Optiplex)'],
      });
    }
  }
  if (inp.indexerUrl) {
    if (!inp.indexer) {
      // when the whole machine is unreachable, the node's alert says so; don't send two
      if (inp.node) {
        out.push({
          key: 'ownnode:indexer-down',
          kind: 'problem',
          title: 'Our own Midnight indexer isn\'t answering (the node is)',
          detail: `From the VM over Tailscale: ${inp.indexerError ?? 'no answer'}. Services that read the chain through it pause until it is back.`,
          check: [ON_OPTIPLEX, 'docker compose ps indexer; docker compose logs --tail 30 indexer   (on the Optiplex)', 'sudo tailscale serve status   (on the Optiplex: 8088 should be shared)'],
        });
      }
    } else {
      const still = ago(now, track.indexerMovedAt);
      const behind = inp.node ? inp.node.best - inp.indexer.height : undefined;
      if (still !== undefined && still >= cfg.indexerStuckMins && behind !== undefined && behind > cfg.indexerBehind) {
        out.push({
          key: 'ownnode:indexer-stuck',
          kind: 'problem',
          title: `Our own Midnight indexer has been on block ${inp.indexer.height} for ${still} minutes`,
          detail: `The node is ${behind} blocks ahead of it, so it has work to do but isn't moving.`,
          check: [ON_OPTIPLEX, 'docker compose logs --tail 30 indexer   (on the Optiplex)'],
        });
      }
    }
  }
  return out;
};

/** Lines for the daily summary. */
export const ownNodeDigest = (inp: OwnNodeInput, track: OwnNodeTrack): string[] => {
  const lines: string[] = ['', 'OUR OWN NODE (the Optiplex)'];
  lines.push(
    inp.node
      ? `  node: block ${inp.node.best}, ${inp.node.peers} peer(s), ${inp.node.isSyncing ? 'catching up' : 'at the tip'}`
      : `  node: no answer (${inp.nodeError ?? 'unknown'})${track.best !== undefined ? `, last seen on block ${track.best}` : ''}`,
  );
  if (inp.indexerUrl) {
    lines.push(
      inp.indexer
        ? `  indexer: block ${inp.indexer.height}${inp.node ? (inp.node.best - inp.indexer.height > 50 ? `, ${inp.node.best - inp.indexer.height} behind the node` : ', level with the node') : ''}`
        : `  indexer: no answer (${inp.indexerError ?? 'unknown'})`,
    );
  }
  return lines;
};
