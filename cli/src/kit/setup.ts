/**
 * `lunardraw-agent setup`: the guided first run, with as few questions as it takes: a Blockfrost
 * key (checked before going on) and whether to add Lunardraw to the AI apps it finds. Everything
 * optional (spending limits, the name on lunardraw.io, the web and phone link) starts from its
 * default and is changed later on the settings page. The faucet's page opens for test tNIGHT, and
 * the wallet's first sync runs in the background agent (`serve`, started at sign-in), so the owner
 * can close the window; `setup --wait` syncs here with a progress bar instead. Run it again any
 * time: done steps are skipped, and the sync carries on where it stopped.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { progressOf } from '../sync-watch.js';
import type { AppId } from './connect.js';
import { DEFAULT_CONFIG, ensureWallet, hasBlockfrost, type KitConfig, kitHome, kitPaths, loadConfig, saveBlockfrost, saveConfig, useHome } from './home.js';

const BLOCKFROST_SIGNUP = 'https://blockfrost.io/';
const BLOCKFROST_INDEXER: Record<string, string> = { preprod: 'https://midnight-preprod.blockfrost.io/api/v0' };
export const FAUCET: Record<string, string> = {
  preprod: 'https://midnight-tmnight-preprod.nethermind.dev/',
  preview: 'https://midnight-tmnight-preview.nethermind.dev/',
};

// ------------------------------------------------------------------ pure helpers (tested)

type Progress = { appliedIndex?: bigint; appliedId?: bigint; highestIndex?: bigint; highestRelevantWalletIndex?: bigint; highestTransactionId?: bigint; isStrictlyComplete?: () => boolean };

/** How far a wallet has synced, 0 to 1: the slower of its shielded and DUST parts (the unshielded part is quick). */
export const syncFraction = (state: unknown): number => {
  type Part = { progress?: Progress; state?: { progress?: Progress } };
  const s = state as { isSynced?: boolean; shielded?: Part; dust?: Part };
  if (s?.isSynced) return 1;
  const part = (p: Progress | undefined): number => {
    if (!p) return 0;
    if (p.isStrictlyComplete?.()) return 1;
    const applied = p.appliedIndex ?? p.appliedId;
    const target = p.highestRelevantWalletIndex ?? p.highestTransactionId ?? p.highestIndex;
    if (applied === undefined || target === undefined || target === 0n) return 0;
    return Math.min(1, Number((applied * 10_000n) / target) / 10_000);
  };
  return Math.min(part(progressOf(s?.shielded)), part(progressOf(s?.dust)));
};

/** "about 2 h 10 min left", from the progress made since `start`. */
export const eta = (start: { at: number; f: number }, now: { at: number; f: number }): string => {
  const rate = (now.f - start.f) / (now.at - start.at);
  if (!(rate > 0) || now.at - start.at < 60_000) return 'working out how long';
  const mins = Math.ceil((1 - now.f) / rate / 60_000);
  if (mins <= 1) return 'about a minute left';
  if (mins < 60) return `about ${mins} min left`;
  return `about ${Math.floor(mins / 60)} h${mins % 60 ? ` ${mins % 60} min` : ''} left`;
};

/** A one-line progress bar: "[########------------]  40%". */
export const bar = (f: number, width = 30): string => {
  const n = Math.round(Math.max(0, Math.min(1, f)) * width);
  return `[${'#'.repeat(n)}${'-'.repeat(width - n)}] ${String(Math.floor(f * 100)).padStart(3)}%`;
};

/** Where Claude Desktop keeps its settings on this computer. */
export const claudeDesktopConfig = (platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string =>
  platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
    : platform === 'win32'
      ? join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
      : join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'Claude', 'claude_desktop_config.json');

/**
 * Every place Claude Desktop may keep its settings, likeliest first: on
 * Windows the Microsoft Store install's %LOCALAPPDATA%\\Claude-Data\\<package id>
 * (where it keeps them now), the usual %APPDATA%\\Claude, then the Store
 * package's own LocalCache folder (older versions).
 */
export const claudeDesktopConfigs = (
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  list: (dir: string) => string[] = (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
): string[] => {
  const out: string[] = [];
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    // the Store install's current home: %LOCALAPPDATA%\Claude-Data\<package id>\ (seen 5 Nov 2026, app 4.16336)
    const data = join(local, 'Claude-Data');
    for (const name of list(data).filter((n) => /claude/i.test(n))) out.push(join(data, name, 'claude_desktop_config.json'));
    out.push(claudeDesktopConfig(platform, env, home));
    // and its older one, inside the package
    const packages = join(local, 'Packages');
    for (const name of list(packages).filter((n) => /claude/i.test(n))) {
      out.push(join(packages, name, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'));
    }
    return out;
  }
  return [claudeDesktopConfig(platform, env, home)];
};

export type McpEntry = { command: string; args: string[]; env?: Record<string, string> };

/** How an MCP client starts this kit: Node and the kit's own path (GUI apps often can't find global commands). */
export const mcpEntry = (node = process.execPath, script = process.argv[1], env: NodeJS.ProcessEnv = process.env): McpEntry => ({
  command: node,
  args: [script, 'mcp'],
  ...(env.LUNARDRAW_AGENT_HOME ? { env: { LUNARDRAW_AGENT_HOME: env.LUNARDRAW_AGENT_HOME } } : {}),
});

/** Claude Desktop's settings with Lunardraw added (other servers and settings kept). */
export const withLunardraw = (configText: string | undefined, entry: McpEntry): string => {
  const config = configText?.trim() ? (JSON.parse(configText) as { mcpServers?: Record<string, unknown> }) : {};
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw new Error('Claude Desktop\'s settings file isn\'t a JSON object');
  return JSON.stringify({ ...config, mcpServers: { ...(config.mcpServers ?? {}), lunardraw: entry } }, null, 2) + '\n';
};

// ------------------------------------------------------------------ the wizard

export const openUrl = (url: string): void => {
  try {
    const [cmd, args] =
      process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : ['xdg-open', [url]];
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
  } catch {
    /* no browser here: the link is printed anyway */
  }
};

/** Checks a Blockfrost project id against Midnight's Preprod indexer. */
export const checkBlockfrost = async (id: string, network: string, fetcher: typeof fetch = fetch): Promise<{ ok: boolean; why?: string }> => {
  const base = BLOCKFROST_INDEXER[network];
  if (!base) return { ok: true };
  try {
    const r = await fetcher(`${base}?project_id=${encodeURIComponent(id.trim())}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"query":"{ __typename }"}',
      signal: AbortSignal.timeout(15_000),
    });
    if (r.ok) return { ok: true };
    if (r.status === 401 || r.status === 403) return { ok: false, why: 'Blockfrost doesn\'t accept that key. Check it\'s the project id of a **Midnight Preprod** project.' };
    return { ok: false, why: `Blockfrost answered HTTP ${r.status}` };
  } catch (err) {
    return { ok: false, why: `couldn't reach Blockfrost (${err instanceof Error ? err.message : String(err)})` };
  }
};

/** Whether the kit is running from npx's cache (`npx @lunardraw/agent setup`), which npm may clear at any time. */
export const fromNpx = (script: string | undefined = process.argv[1]): boolean => !!script && /[\\/]_npx[\\/]/.test(script);

/** The kit's command in a global install, from `npm root -g`. */
export const globalKitScript = (npmRoot: string): string => join(npmRoot.trim(), '@lunardraw', 'agent', 'bin', 'lunardraw-agent.js');

/** The kit's version, from its own package.json next to bin/ (undefined when run from a checkout). */
const kitVersion = (script: string | undefined = process.argv[1]): string | undefined => {
  if (!script) return undefined;
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(script), '..', 'package.json'), 'utf8')) as { name?: string; version?: string };
    return pkg.name === '@lunardraw/agent' ? pkg.version : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Run from npx: install the same version for good (`npm install -g`), so the AI apps and the
 * background agent start a copy that npm won't clear. Returns that copy's path, or undefined
 * (then the npx copy is used, with a note).
 */
const installForGood = (say: (s?: string) => void): string | undefined => {
  const version = kitVersion();
  const npm = (args: string[]) =>
    process.platform === 'win32'
      ? spawnSync(['npm', ...args].join(' '), { shell: true, encoding: 'utf8', timeout: 10 * 60_000 })
      : spawnSync('npm', args, { encoding: 'utf8', timeout: 10 * 60_000 });
  say(`Installing @lunardraw/agent${version ? `@${version}` : ''} on this computer (npm install -g), so your AI apps can start it later…`);
  const r = npm(['install', '-g', `@lunardraw/agent${version ? `@${version}` : ''}`, '--no-audit', '--no-fund']);
  const root = r.status === 0 ? npm(['root', '-g']) : undefined;
  const script = root?.status === 0 ? globalKitScript(root.stdout) : undefined;
  if (script && existsSync(script)) {
    say('✓ Installed.');
    return script;
  }
  say('✗ Couldn\'t install it for good (on a Mac or Linux this is usually npm needing permission for global installs).');
  say('  Setup carries on with this copy, but npm may clear it later: then run `npm install -g @lunardraw/agent` and `lunardraw-agent connect`.');
  return undefined;
};

/** What setup chose for the owner, and where to change it: nothing optional is asked. */
export const defaultsLines = (config: KitConfig): string[] => [
  `Spending limits: ${config.limits.perDraw} tNIGHT a draw, ${config.limits.perDay} in any 24 hours (your AI can read them, never change them).`,
  `On lunardraw.io's agent list: ${config.listing ? `shown as ${config.listing.name}` : 'not shown'}.`,
  `ChatGPT, Claude or Grok on the web or your phone: ${config.remote ? 'on' : 'off (`lunardraw-agent remote` turns it on)'}.`,
  'Change any of these with `lunardraw-agent settings`, or ask your AI: "Open my Lunardraw settings."',
];

export type SetupOptions = {
  /** Sync here, with a progress bar, instead of handing the sync to the background agent (`setup --wait`). */
  wait?: boolean;
  /** Start the background agent when the owner signs in (`--no-autostart` turns it off). */
  autostart?: boolean;
};

export const setup = async (o: SetupOptions = {}): Promise<number> => {
  if (!process.stdin.isTTY) {
    process.stdout.write('Run `lunardraw-agent setup` in a terminal window: it asks a question or two.\n');
    return 1;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const say = (s = '') => process.stdout.write(s + '\n');
  const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
  const yes = async (q: string) => !/^n/i.test((await rl.question(`${q} [Y/n] `)).trim());
  const step = (n: number, title: string) => say(`\n${bold(`Step ${n} of 3: ${title}`)}`);
  const home = kitHome();

  try {
    say(bold('\nLunardraw agent setup'));
    say('This sets up a wallet for your AI agent to play Starfall, a lottery on the Midnight Preprod test network.');
    say('It uses test tokens (tNIGHT) with no real value. Your wallet stays on this computer; Lunardraw never sees it.');
    say('A few minutes of your time. The wallet\'s first sync then runs in the background (hours, the first time only).');

    // run from npx: a copy npm won't clear, for the AI apps and the background agent to start
    const script = fromNpx() ? installForGood(say) ?? process.argv[1] : process.argv[1];

    let config: KitConfig;
    try {
      config = loadConfig(home);
    } catch {
      config = { ...DEFAULT_CONFIG };
      saveConfig(config, home);
    }
    const { seed, created } = ensureWallet(home);
    const paths = kitPaths(home, config.network);
    if (created) say(`\nCreated a new wallet in ${paths.wallet}. Back this file up and keep it private: anyone with it can spend from the wallet.`);

    // 1. Blockfrost
    step(1, 'a free Blockfrost key');
    if (hasBlockfrost(home, config.network)) {
      say('✓ Already set.');
    } else {
      say('Midnight Preprod is served by Blockfrost, and your agent needs its own free key to reach it.');
      say(`  1. Sign up at ${BLOCKFROST_SIGNUP} (the free plan is plenty). Opening it in your browser…`);
      say('  2. In the dashboard, click "Add project", give it any name, and choose the network "Midnight Preprod".');
      say('  3. Copy the project\'s "project ID".');
      openUrl(BLOCKFROST_SIGNUP);
      for (;;) {
        const id = (await rl.question('Paste the project ID here (or press Enter to stop for now): ')).trim();
        // it's a key: don't leave it on the screen (or in a copied transcript)
        if (id && process.stdout.isTTY) process.stdout.write(`\x1b[1A\r\x1b[2KPaste the project ID here (or press Enter to stop for now): ${'•'.repeat(8)}\n`);
        if (!id) {
          say('No problem: run `lunardraw-agent setup` again when you have it.');
          return 1;
        }
        process.stdout.write('Checking it with Blockfrost… ');
        const check = await checkBlockfrost(id, config.network);
        if (check.ok) {
          saveBlockfrost(id, home, config.network);
          say('✓ It works. Saved.');
          break;
        }
        say(`✗ ${check.why?.replace(/\*\*/g, '')}`);
      }
    }
    useHome(config, home);

    // 2. the AI assistant: found and connected here, nothing to copy
    step(2, 'connect your AI');
    const entry = mcpEntry(process.execPath, script);
    const { connectApps, findApps, manualLines, nextSteps } = await import('./connect.js');
    const found = findApps();
    let connected: AppId[] = [];
    if (found.length) {
      say(`Found: ${found.map((a) => a.name).join(', ')}.`);
      if (await yes(`Add Lunardraw to ${found.length === 1 ? 'it' : 'them'}?`)) {
        const results = connectApps(found, entry);
        for (const r of results) say(`  ${r.ok ? '✓' : '✗'} ${r.name}: ${r.note}`);
        connected = results.filter((r) => r.ok).map((r) => r.id);
      }
    } else {
      say('No AI app found on this computer yet. The easiest is the Claude desktop app (https://claude.ai/download)');
      say('or the ChatGPT desktop app: install one and sign in, then run `lunardraw-agent connect` to add Lunardraw to it.');
    }
    say('Using something else? Any app or agent that runs MCP servers:');
    for (const line of manualLines(entry).slice(0, -1)) say(line); // (the web and phone line: in the defaults below)
    rl.close();

    // 3. the wallet: synced by the agent in the background, or here with --wait
    step(3, 'your agent\'s wallet');
    const { walletAddressOf } = await import('@nightcast/deploy');
    const address = walletAddressOf(config.network, seed);
    const faucet = FAUCET[config.network];
    say('Your wallet\'s address:');
    say(`\n  ${bold(address)}\n`);
    say(`Free test tNIGHT: paste the address into the faucet (${faucet}), tick the captcha and ask. Opening it in your browser…`);
    say('Do it whenever suits you: your agent notices the tokens arriving by itself.');
    openUrl(faucet);

    if (o.wait) {
      const synced = await syncHere(config, seed, address, say);
      if (synced !== 0) return synced;
    } else {
      const { agentLaunch, serving } = await import('./remote.js');
      const { startAtLogin, startInBackground } = await import('./autostart.js');
      const launch = { ...agentLaunch(home, process.execPath, script) };
      let how: string;
      if (serving(home)) {
        how = 'Your agent is already running in the background: it carries on syncing the wallet.';
      } else {
        const atLogin = o.autostart === false ? undefined : startAtLogin(launch, paths.log);
        if (!atLogin?.startsNow) startInBackground(launch, paths.log);
        how = atLogin
          ? 'Your agent is now running in the background, and starts again when you sign in to this computer (`lunardraw-agent remote off --stop-at-login` stops that).'
          : 'Your agent is now running in the background until you sign out or restart (`lunardraw-agent serve` starts it again).';
      }
      say(`\n${how}`);
      say('It syncs the wallet by itself: hours the first time, then minutes. You can close this window.');
      say('See how far it has got with `lunardraw-agent settings`, or ask your AI: "Is my Starfall agent ready?"');
    }

    say(`\n${bold('All set!')}`);
    for (const line of defaultsLines(config)) say(line);
    say(`\n${bold('What now')}`);
    for (const line of nextSteps(connected)) say(`  ${line}`);
    say('\nOnce the wallet is ready, try: "Buy me two QuickPick games." or "Did any of my tickets win?"');
    say('Something not working? Run `lunardraw-agent doctor`.');
    return 0;
  } finally {
    rl.close();
  }
};

/** `setup --wait`: the wallet's first sync here, with a progress bar (the way setup always used to). */
const syncHere = async (config: KitConfig, seed: string, address: string, say: (s?: string) => void): Promise<number> => {
  const { serving } = await import('./remote.js');
  if (serving(kitHome())) {
    say('\nYour agent is already running in the background and syncing the wallet: `lunardraw-agent settings` shows how far it has got.');
    return 0;
  }
  say('\nThe wallet now reads the Preprod chain. The first time takes hours; leave this window open.');
  say('If you need to stop, press Ctrl+C and run `lunardraw-agent setup --wait` later: it carries on where it stopped.\n');
  process.env.NIGHTCAST_LOG_LEVEL ??= 'warn'; // the progress bar instead of the log
  const { syncWallet } = await import('./player.js');
  const tty = process.stdout.isTTY;
  let shown = '';
  const show = (line: string) => {
    if (line === shown) return;
    shown = line;
    process.stdout.write(tty ? `\r\x1b[2K${line}` : `${line}\n`);
  };
  let first: { at: number; f: number } | undefined;
  const result = await syncWallet(config, seed, {
    onProgress: (f) => {
      const now = { at: Date.now(), f };
      first ??= now;
      show(`${bar(f)}  ${f >= 1 ? 'synced' : eta(first, now)}`);
    },
    onPhase: (phase) => {
      if (tty) process.stdout.write('\n');
      shown = '';
      say(
        phase === 'no-funds'
          ? `Synced. Waiting for your tNIGHT to arrive (from the faucet, to ${address})…`
          : 'Got the tNIGHT. Registering it for DUST (the fee token) and waiting for the first DUST, usually a few minutes…',
      );
    },
  });
  if (tty) process.stdout.write('\n');
  say(
    result.night > 0n
      ? `The wallet holds ${Number(result.night) / 1e6} tNIGHT and has DUST for fees.`
      : 'The wallet has DUST for fees; its tNIGHT shows again once its DUST registration lands (a few minutes). Check with `lunardraw-agent status`.',
  );
  return 0;
};
