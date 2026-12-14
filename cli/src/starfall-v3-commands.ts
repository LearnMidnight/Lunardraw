/**
 * `./lunardraw starfall-v3 ...`: the keeper of a Starfall v3 deployment (starfall-v3/), and its
 * status. It is Starfall v2's keeper on the v3 chain adapter (starfall-v3.ts), with no oracle: when
 * a draw is revealed the game asks the Nightcast threshold network itself (the keeper's wallet pays
 * the network's fee in that transaction), and once the committee has answered the keeper takes the
 * value (fulfilDraw) and carries on as v2's keeper does.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { encodeContractAddress } from '@midnight-ntwrk/compact-runtime';
import { unshieldedToken } from '@midnight-ntwrk/midnight-js-protocol/v9';
import { DerivedSeeds, every, STARFALL_DAILY, StarfallKeeper, woundDown } from '@lunardraw/keeper';
import { blockfrostServes, type Session, walletBalances } from '@nightcast/deploy';
import {
  forceExit,
  fromHex,
  hex,
  networkArg,
  organiserSecretFrom,
  proofServerPort,
  publicDataFor,
  RESTART,
  restartAfter,
  silentAfter,
  stallAfter,
  untilFailingFor,
  untilSilentFor,
  untilStopped,
  walletSeed,
  withSession,
} from './common.js';
import { DustMeter } from './dust-meter.js';
import { dustWait } from './dust-wait.js';
import { statusWriter } from './status-file.js';
import { freshFees, openServiceWallet, settlementFrom } from './starfall-commands.js';
import { describeV2 } from './starfall-v2-commands.js';
import { readV2Ledger, STARFALL_V2_PRIVATE_STATE_ID } from './starfall-v2.js';
import { drawOnSale, dustText, gamesFor, noDrawReason, V3_BUY_DUST_SPECKS, v3TicketOf } from './starfall-v3-buy.js';
import {
  joinStarfallV3,
  loadStarfallV3,
  MidnightStarfallV3Chain,
  readNetworkLedger,
  readStarfallV3Record,
  starfallV3Out,
  starfallV3Providers,
  starfallV3ViewOf,
} from './starfall-v3.js';
import { watchSync } from './sync-watch.js';

export const STARFALL_V3_USAGE = `usage: ./lunardraw starfall-v3 <command>

  keeper  --network <network> --organiser <file> --settlement <file> [--wallet <file>]
          [--every <seconds>] [--status <file>] [--record <file>] [--proof-server-port <port>]
          [--request-lead <seconds>]
      Runs the draws as Starfall v2's keeper does, with the draw's value from the Nightcast threshold
      network: revealing a draw's seed asks the network (this wallet pays its fee, 0.5 tNIGHT on the
      test contract), and once the committee has answered the keeper takes the value and computes the
      numbers. A draw the network doesn't answer by its draw deadline is voided and refunded. Draws
      close daily at 20:00 Brisbane, or every --every seconds (a rehearsal). --request-lead: how far
      ahead a request's time stamp is set (default 240 s; inside the network's slack).
  status  --network <network> [--record <file>]
      The draws, and for a draw waiting on the network, its request on the network contract.
  buy     --network <network> --wallet <file> [--games <1-12> | --lines "2,4,8,10,14,16,19; ..."]
          [--record <file>] [--proof-server-port <port>]
      One ticket in the draw on sale, paid from this wallet, every prize paid back to it: --games
      QuickPicks (1 by default), or your own sets (7 numbers in the draw's range, + a Moonball where
      the draw has one). It waits (up to --dust-wait minutes, 20 by default; 0 for as long as it
      takes) until the wallet has 2 DUST for the fee, then refuses if sales close in under 10 minutes.

The deployment is deployments/starfall-v3-<network>.json (or --record), written by
starfall-v3/deploy/deploy.mjs. The compiled contracts with their keys (settlement, treasury and
the network contract's build) are in starfall-v3/deploy/out (or LUNARDRAW_STARFALL_V3_OUT).`;

const walletBytes = (wallet: { unshieldedKeystore: { getAddress(): string } }): Uint8Array => fromHex(wallet.unshieldedKeystore.getAddress());

export const starfallV3 = async (argv: string[]): Promise<number> => {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    allowPositionals: false,
    strict: true,
    options: {
      network: { type: 'string' },
      wallet: { type: 'string' },
      organiser: { type: 'string' },
      settlement: { type: 'string' },
      record: { type: 'string' },
      every: { type: 'string' },
      status: { type: 'string' },
      'proof-server-port': { type: 'string' },
      'restart-after': { type: 'string' },
      'stall-after': { type: 'string' },
      'silent-after': { type: 'string' },
      'dust-wait': { type: 'string' },
      'prove-lead': { type: 'string' },
      'request-lead': { type: 'string' },
      games: { type: 'string' },
      lines: { type: 'string' },
    },
  });

  switch (command) {
    case 'keeper': {
      const network = networkArg(values.network);
      if (!values.organiser || !values.settlement) throw new Error(STARFALL_V3_USAGE);
      const record = readStarfallV3Record(network, values.record);
      const v3 = await loadStarfallV3(starfallV3Out(), { keys: true });
      const organiserSecret = organiserSecretFrom(values.organiser);
      const settlement = settlementFrom(values.settlement, true);
      if (hex(v3.G.pureCircuits.organiserCommitmentOf(organiserSecret)) !== record.parameters.organiserCommitment) {
        throw new Error(`${values.organiser} is not this deployment's organiser`);
      }
      if (settlement.pk.x.toString() !== record.parameters.settlementKey.x || settlement.pk.y.toString() !== record.parameters.settlementKey.y) {
        throw new Error(`${values.settlement} is not this deployment's settlement key`);
      }
      const schedule = values.every ? every(Number(values.every)) : STARFALL_DAILY;
      const seeds = new DerivedSeeds(organiserSecret, encodeContractAddress(record.contractAddress));
      const dustMinutes = dustWait(values['dust-wait']);
      const requestLead = values['request-lead'] === undefined ? 240 : Number(values['request-lead']);
      return withSession(network, async (session: Session) => {
        const wallet = await openServiceWallet(session, walletSeed(values.wallet), dustMinutes);
        if (!wallet) return RESTART;
        try {
          const meter = new DustMeter(values.status ? `${values.status}.fees.json` : undefined);
          const raw = await starfallV3Providers(session, wallet, v3, record.treasuryAddress, record.networkAddress);
          const { providers, stuck } = freshFees(raw, wallet, session.logger, meter);
          // The contract is the judge: its organiser must be this secret's, and its network the record's.
          const l = await readV2Ledger(v3.G, providers.publicDataProvider, record.contractAddress);
          if (hex(l.organiser) !== record.parameters.organiserCommitment) throw new Error(`the contract's organiser is ${hex(l.organiser)}, not this secret's`);
          const sealedNetwork = hex(l.nightcastAddress.bytes ?? l.nightcastAddress);
          if (sealedNetwork !== record.networkAddress) throw new Error(`the game asks the network contract ${sealedNetwork}, not the record's ${record.networkAddress}`);
          const nl = await readNetworkLedger(v3.N, providers.publicDataProvider, record.networkAddress);
          const base = { organiserSecret };
          const joined = await joinStarfallV3(providers, v3, record.contractAddress, base);
          const lead = values['prove-lead'] === undefined ? 300 : Number(values['prove-lead']);
          const chain = new MidnightStarfallV3Chain(
            v3, joined, providers.publicDataProvider, providers.privateStateProvider as never, record.contractAddress,
            record.networkAddress, walletBytes(wallet), base, lead, requestLead,
          );
          await chain.networkTiming().then((t) => {
            if (BigInt(requestLead) >= t.slack) throw new Error(`--request-lead ${requestLead} is not inside the network's slack of ${t.slack} s`);
          });
          const lastDraw = join(homedir(), 'lunardraw-secrets', `starfall-v3-last-draw-${record.contractAddress.slice(0, 16)}`);
          const keeper = new StarfallKeeper({
            chain,
            seeds,
            pollMs: blockfrostServes(network).indexer ? 60_000 : undefined,
            settlementSecret: settlement.sk,
            pure: v3.G.pureCircuits,
            schedule,
            finalDraw: () => existsSync(lastDraw),
            logger: session.logger,
            networkAnswered: (n) => chain.networkAnswered(n),
            background: ['compute', 'settle'],
            backgroundLimit: 1,
            backgroundGapMs: 30_000,
          });
          keeper.start();
          session.logger.info(
            `Starfall v3 keeper running for ${record.contractAddress} (Treasury ${record.treasuryAddress}; network ${record.networkAddress}, ` +
              `fee ${Number(nl.requestFee) / 1e6} tNIGHT a draw from this wallet; ` +
              `${values.every ? `draws every ${values.every} s` : 'daily draws, 20:00 Brisbane'}). To wind it down, create ${lastDraw}.`,
          );
          const watchdog = untilFailingFor(restartAfter(values['restart-after']), () => keeper.status().streak, session.logger);
          const sync = watchSync(wallet, { stallMinutes: stallAfter(values['stall-after']), logger: session.logger });
          const silence = untilSilentFor(silentAfter(values['silent-after']), () => keeper.status().lastTickAt, session.logger);
          const health =
            typeof values.status === 'string'
              ? statusWriter(values.status, { service: 'keeper', wallet, pass: () => keeper.status(), nightToken: unshieldedToken().raw, logger: session.logger, fees: () => meter.summary() })
              : undefined;
          const restart = await Promise.race([untilStopped().then(() => false), watchdog.done, sync.stalled, silence.done, stuck]);
          watchdog.cancel();
          sync.stop();
          silence.cancel();
          health?.stop();
          if (restart) forceExit(RESTART);
          session.logger.info('Stopping the keeper...');
          await keeper.stop();
          return restart ? RESTART : 0;
        } finally {
          await wallet.stop().catch(() => undefined);
        }
      }, proofServerPort(values['proof-server-port']), undefined, { service: true });
    }

    case 'status': {
      const network = networkArg(values.network);
      const record = readStarfallV3Record(network, values.record);
      const v3 = await loadStarfallV3(starfallV3Out(), { keys: false });
      const source = publicDataFor(network) as never;
      const l = await readV2Ledger(v3.G, source, record.contractAddress);
      const view = starfallV3ViewOf(v3.G, l);
      process.stdout.write(`Starfall v3 (${record.mode}) on ${network} at ${record.contractAddress}, Treasury ${record.treasuryAddress}\n`);
      process.stdout.write(`asking the threshold network ${record.networkAddress}\n`);
      process.stdout.write(describeV2(view, Date.now() / 1000, v3.G.pureCircuits.batchSize()) + '\n');
      const nl = await readNetworkLedger(v3.N, source, record.networkAddress);
      for (const d of view.draws) {
        if (d.status !== 1) continue; // requested
        const rid: Uint8Array = l.draws.lookup(d.id).request;
        const q = nl.requests.member(rid) ? nl.requests.lookup(rid) : undefined;
        const state = !q ? 'not found on the network contract' : q.status === v3.N.Status.fulfilled ? 'answered: the keeper takes it next' : `waiting for the committee (epoch ${q.epoch}, answer by ${new Date(Number(q.deadline) * 1000).toISOString()})`;
        process.stdout.write(`draw ${d.id}: request ${hex(rid).slice(0, 16)}... ${state}\n`);
      }
      if (woundDown(view) && view.ended) process.stdout.write('Wound down: nothing is left to do on this deployment.\n');
      return 0;
    }

    case 'buy': {
      const network = networkArg(values.network);
      if (!values.wallet) throw new Error(STARFALL_V3_USAGE);
      if (values.games !== undefined && values.lines !== undefined) throw new Error('give --games or --lines, not both');
      const games = values.games === undefined ? undefined : Number(values.games);
      const record = readStarfallV3Record(network, values.record);
      const v3 = await loadStarfallV3(starfallV3Out(), { keys: true });
      const dustMinutes = dustWait(values['dust-wait']);
      return withSession(network, async (session: Session) => {
        const wallet = await openServiceWallet(session, walletSeed(values.wallet), dustMinutes);
        if (!wallet) return RESTART;
        try {
          // A new wallet makes DUST slowly from its tNIGHT: wait until it can pay a fee, rather than fail.
          const waitFrom = Date.now();
          for (let said = -1; ; ) {
            const b = await walletBalances(wallet);
            if (b.dust >= V3_BUY_DUST_SPECKS) break;
            const minutes = Math.floor((Date.now() - waitFrom) / 60_000);
            if (dustMinutes > 0 && minutes >= dustMinutes) {
              session.logger.error(
                `Nothing bought: the wallet has ${dustText(b.dust)} after ${minutes} minutes, and a purchase waits for ${dustText(V3_BUY_DUST_SPECKS)}. ` +
                  `It keeps making DUST from its ${Number(b.night) / 1e6} tNIGHT${b.nightRegistered === 0 ? ' once its tNIGHT is registered for DUST (none is yet)' : ''}: try again later, or wait longer with --dust-wait <minutes> (0 waits as long as it takes).`,
              );
              return 1;
            }
            if (minutes !== said) {
              said = minutes;
              session.logger.info(`Waiting for DUST to pay the fee: ${dustText(b.dust)} of ${dustText(V3_BUY_DUST_SPECKS)} (made from the wallet's ${Number(b.night) / 1e6} tNIGHT)${minutes > 0 ? `, ${minutes} min so far` : ''}`);
            }
            await new Promise((r) => setTimeout(r, 20_000));
          }
          const raw = await starfallV3Providers(session, wallet, v3, record.treasuryAddress, record.networkAddress);
          const { providers } = freshFees(raw, wallet, session.logger, new DustMeter(undefined));
          const view = starfallV3ViewOf(v3.G, await readV2Ledger(v3.G, providers.publicDataProvider, record.contractAddress));
          const now = Date.now() / 1000;
          const d = drawOnSale(view, now);
          if (!d) {
            session.logger.error(`Nothing bought: ${noDrawReason(view, now)}.`);
            return 1;
          }
          const format = (d as { format?: { range: number; moonballs: number } }).format ?? { range: 20, moonballs: 1 };
          const picked = gamesFor({ games, lines: values.lines }, format);
          const cost = view.ticketPrice * BigInt(picked.length);
          const { night } = await walletBalances(wallet);
          if (night < cost) {
            session.logger.error(`Nothing bought: ${picked.length} game(s) cost ${Number(cost) / 1e6} tNIGHT, and this wallet holds ${Number(night) / 1e6}.`);
            return 1;
          }
          const me = walletBytes(wallet);
          const ticket = v3TicketOf(d.id, picked, me);
          const syndicateSecret = randomBytes(32);
          const joined = await joinStarfallV3(providers, v3, record.contractAddress, { syndicateSecret });
          const store = (providers.privateStateProvider as never as { forContract(a: string): { set(id: string, s: unknown): Promise<void> } }).forContract(record.contractAddress);
          await store.set(STARFALL_V2_PRIVATE_STATE_ID, { syndicateSecret, pendingTickets: [ticket] });
          session.logger.info(
            `Buying ${picked.length} game(s) in draw ${d.id} for ${Number(cost) / 1e6} tNIGHT (sales close ${new Date(Number(d.salesClose) * 1000).toISOString()}): ` +
              picked.map((g) => `${g.numbers.join(' ')}${format.moonballs > 1 ? ` + ${g.moonball}` : ''}`).join('; '),
          );
          const started = Date.now();
          const r = (await joined.callTx.buyTickets(1n, { bytes: me })) as { public?: { txId?: string } };
          process.stdout.write(
            `Bought: ${picked.length} game(s) in draw ${d.id} of Starfall v3 at ${record.contractAddress}, in ${Math.round((Date.now() - started) / 1000)} s` +
              `${r.public?.txId ? `, transaction ${r.public.txId}` : ''}. Prizes are paid to this wallet when the draw settles.\n`,
          );
          return 0;
        } finally {
          await wallet.stop().catch(() => undefined);
        }
      }, proofServerPort(values['proof-server-port']));
    }

    default:
      process.stdout.write(STARFALL_V3_USAGE + '\n');
      return command === 'help' || command === undefined ? 0 : 1;
  }
};
