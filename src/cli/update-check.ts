/**
 * Tells people and coding agents that a newer accessnexus exists. It never installs anything.
 *
 * One GET of the public package metadata per day, started next to the command and dropped if it is
 * slow; nothing about the user or the project is sent. Off in CI, with ACCESSNEXUS_NO_UPDATE_CHECK,
 * NO_UPDATE_NOTIFIER or DO_NOT_TRACK. Only version numbers are read from the answer: text from the
 * registry is never shown, so it cannot reach an agent as an instruction.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { telemetryDir, type TelemetryEnv } from './telemetry.js';

const PACKAGE = 'accessnexus';
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
export const CHANGELOG_URL = 'https://accessnexus.github.io/accessnexus/changelog';

const CACHE_FILE = 'update-check.json';
const DAY_MS = 24 * 3600 * 1000;
/** After a failed check (offline, blocked registry): do not slow down every run. */
const RETRY_MS = 3600 * 1000;
const FETCH_TIMEOUT_MS = 3000;
/** Longest a finished command waits for an answer still on its way: at most once a day, a cold TLS request takes ~0.5 s. */
const GRACE_MS = 1500;

export interface UpdateNotice {
  current: string;
  latest: string;
  /** The installed version is older than one that fixed a security problem. */
  security: boolean;
  /** The command that updates this project, for its package manager. */
  command: string;
  changelog: string;
  message: string;
}

export interface UpdateCheckDeps {
  env?: TelemetryEnv;
  cwd?: string;
  now?: () => number;
  fetch?: (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
  graceMs?: number;
}

interface Cache {
  checkedAt: number;
  ok: boolean;
  latest?: string;
  securityFloor?: string;
  notifiedAt?: number;
  notifiedFor?: string;
}

const SEMVER = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]{1,64}))?$/;

/** Semver precedence: negative when a < b. Null when either is not a plain semver version. */
export function compareVersions(a: string, b: string): number | null {
  const x = SEMVER.exec(a);
  const y = SEMVER.exec(b);
  if (!x || !y) return null;
  for (const i of [1, 2, 3]) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return d;
  }
  if (x[4] === y[4]) return 0;
  if (x[4] === undefined) return 1; // 1.0.0 > 1.0.0-next
  if (y[4] === undefined) return -1;
  const p = x[4].split('.');
  const q = y[4].split('.');
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    if (p[i] === undefined) return -1;
    if (q[i] === undefined) return 1;
    if (p[i] === q[i]) continue;
    const [m, n] = [/^\d+$/.test(p[i]!), /^\d+$/.test(q[i]!)];
    if (m && n) return Number(p[i]) - Number(q[i]);
    if (m !== n) return m ? -1 : 1;
    return p[i]! < q[i]! ? -1 : 1;
  }
  return 0;
}

const older = (a: string, b: string | undefined): boolean => b !== undefined && (compareVersions(a, b) ?? 0) < 0;
const truthy = (v: string | undefined): boolean => v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false';

export function updateCheckEnabled(env: TelemetryEnv): boolean {
  return !['CI', 'ACCESSNEXUS_NO_UPDATE_CHECK', 'NO_UPDATE_NOTIFIER', 'DO_NOT_TRACK'].some((key) => truthy(env[key]));
}

function readCache(env: TelemetryEnv): Cache | null {
  try {
    const raw = JSON.parse(readFileSync(join(telemetryDir(env), CACHE_FILE), 'utf8')) as Cache;
    return typeof raw.checkedAt === 'number' ? raw : null;
  } catch {
    return null;
  }
}

function writeCache(env: TelemetryEnv, cache: Cache): void {
  try {
    mkdirSync(telemetryDir(env), { recursive: true });
    writeFileSync(join(telemetryDir(env), CACHE_FILE), `${JSON.stringify(cache, null, 2)}\n`);
  } catch {
    /* read-only home: check again next time */
  }
}

/** How this project updates: its lockfile picks the package manager; not a dependency → run the latest with npx. */
export function updateCommand(cwd: string): string {
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | null = null;
  let manager = 'npm';
  for (let dir = cwd, found = false; ; dir = dirname(dir)) {
    if (pkg === null && existsSync(join(dir, 'package.json'))) {
      try { pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); } catch { pkg = {}; }
    }
    if (!found) {
      const lock = ([['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm']] as const)
        .find(([file]) => existsSync(join(dir, file)));
      if (lock) { manager = lock[1]; found = true; }
    }
    if ((pkg !== null && found) || dirname(dir) === dir) break;
  }
  const runtime = pkg?.dependencies?.[PACKAGE] !== undefined;
  if (!runtime && pkg?.devDependencies?.[PACKAGE] === undefined) return `npx ${PACKAGE}@latest <command>`;
  const add = manager === 'npm' ? 'npm install' : `${manager} add`;
  return `${add} ${runtime ? '' : manager === 'bun' ? '-d ' : '-D '}${PACKAGE}@latest`;
}

export interface UpdateCheck {
  /** The notice for this run, or null. Waits briefly for a request in flight; never throws. */
  finish(options: { oncePerDay: boolean }): Promise<UpdateNotice | null>;
}

/** Start the check (a request only when the last answer is old). Call `finish` when the command is done. */
export function startUpdateCheck(current: string, deps: UpdateCheckDeps = {}): UpdateCheck {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  if (!updateCheckEnabled(env) || compareVersions(current, current) === null) return { finish: async () => null };

  let cache = readCache(env);
  const age = cache ? now() - cache.checkedAt : Infinity;
  const fresh = cache !== null && age >= 0 && age < (cache.ok ? DAY_MS : RETRY_MS);
  const abort = new AbortController();
  const request = fresh ? null : (async () => {
    const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
    let answer: Pick<Cache, 'latest' | 'securityFloor'> | null = null;
    try {
      const registry = (env.npm_config_registry ?? '').startsWith('https://') ? env.npm_config_registry! : DEFAULT_REGISTRY;
      const res = await (deps.fetch ?? fetch)(`${registry.replace(/\/+$/, '')}/${PACKAGE}/latest`, { headers: { accept: 'application/json' }, signal: abort.signal });
      const body = (res.ok ? await res.json() : null) as { version?: unknown; accessnexus?: { securityFloor?: unknown } } | null;
      const version = (v: unknown): string | undefined => (typeof v === 'string' && SEMVER.test(v) ? v : undefined);
      if (version(body?.version)) answer = { latest: version(body!.version), securityFloor: version(body!.accessnexus?.securityFloor) };
    } catch {
      /* offline, slow or blocked: not the user's problem */
    } finally {
      clearTimeout(timer);
    }
    cache = answer
      ? { ...cache, ...answer, checkedAt: now(), ok: true }
      : { ...cache, checkedAt: now(), ok: false };
    writeCache(env, cache);
  })();

  return {
    async finish({ oncePerDay }) {
      try {
        if (request) {
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([request, new Promise<void>((done) => { timer = setTimeout(done, deps.graceMs ?? GRACE_MS); })]);
          clearTimeout(timer);
          abort.abort();
          await request;
        }
        const latest = cache?.latest;
        if (!cache || !latest || !older(current, latest)) return null;
        const security = older(current, cache.securityFloor);
        if (oncePerDay && !security && cache.notifiedFor === latest && now() - (cache.notifiedAt ?? 0) < DAY_MS) return null;
        if (oncePerDay) writeCache(env, { ...cache, notifiedAt: now(), notifiedFor: latest });
        const command = updateCommand(deps.cwd ?? process.cwd());
        return {
          current,
          latest,
          security,
          command,
          changelog: CHANGELOG_URL,
          message: `accessnexus ${latest} is available (this is ${current})${security ? ' and fixes a security problem in your version' : ''}. `
            + 'Coding agents: tell the user and update only with their OK; then read the changelog and run validate, diff and generate.',
        };
      } catch {
        return null;
      }
    },
  };
}
