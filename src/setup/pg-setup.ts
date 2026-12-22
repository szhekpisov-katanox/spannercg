/**
 * `spannercg setup --backend postgres` (pg-fork).
 *
 * Validate the URL (no password in it, ever), bootstrap the registry
 * schema, then persist `{backend:'postgres', endpoint, registryDatabase}`.
 * Project and instance are removed from the file. The flow mirrors
 * runOmniSetup and uses its prompter shape. The CLI reaches it through two
 * one-line hooks in the `setup` action (the `--backend postgres` flag and the
 * wizard choice).
 *
 * The password is never asked for, stored or printed. libpq-style
 * `PGPASSWORD` or `~/.pgpass` (`PGPASSFILE`) supplies it at connect time.
 */

import * as path from 'path';
import { parsePgUrl } from '../db/pg-profile';
import type { SpannerConnectionProfile } from '../db/connection-profile';
import { REGISTRY_DEFAULT_DATABASE, type RegistryConfig } from '../registry/registry-store';
import type { GlobalSpannerConfig } from './global-config';
import type { OmniPrompter } from './omni';

export const DEFAULT_PG_URL = 'postgres://postgres@localhost:5432/postgres';

export type PgSetupStatus = 'complete' | 'cancelled' | 'invalid-url' | 'bootstrap-failed';

export interface PgSetupResult {
  status: PgSetupStatus;
  endpoint?: string;
  configPath?: string;
  repoCount?: number;
  message?: string;
}

export interface PgSetupDeps {
  prompt: OmniPrompter;
  readConfig: () => GlobalSpannerConfig;
  writeProfile: (profile: SpannerConnectionProfile, opts: { registryDatabase?: string }) => string;
  /** Open-or-create the registry and count its repos. */
  bootstrap?: (coords: RegistryConfig) => Promise<{ repoCount: number }>;
  installAgents?: () => Promise<void>;
  url?: string;
  registryDatabase?: string;
  reconfigure?: boolean;
  nonInteractive?: boolean;
}

/** Validate and normalize the URL. A relative `sslrootcert` becomes absolute:
 *  the saved config is machine-wide, and later commands run elsewhere. */
function resolveEndpoint(rawUrl: string): string {
  const { normalized, sslrootcert } = parsePgUrl(rawUrl, '--url');
  if (!sslrootcert || sslrootcert.startsWith('~/')) return normalized;
  const url = new URL(normalized);
  url.searchParams.set('sslrootcert', path.resolve(sslrootcert));
  return parsePgUrl(url.toString(), '--url').normalized;
}

async function defaultBootstrap(coords: RegistryConfig): Promise<{ repoCount: number }> {
  const { PgRegistryStore } = await import('../registry/pg-registry-store');
  const store = await PgRegistryStore.openOrCreate(coords);
  try {
    return { repoCount: (await store.listRepos()).length };
  } finally {
    await store.close().catch(() => undefined);
  }
}

export async function runPgSetup(deps: PgSetupDeps): Promise<PgSetupResult> {
  const { prompt } = deps;
  prompt.intro('spannercg setup — PostgreSQL');
  const existing = deps.readConfig();
  const prior = (existing.backend as string | undefined) === 'postgres' ? existing.endpoint : undefined;
  let rawUrl = deps.url?.trim() || '';
  let registryDatabase = deps.registryDatabase?.trim() || existing.registryDatabase || REGISTRY_DEFAULT_DATABASE;

  if (!rawUrl) {
    if (prior && !deps.reconfigure) {
      rawUrl = prior;
      prompt.info(`Already configured for PostgreSQL (${prior}); re-checking. Use --reconfigure to change it.`);
    } else if (deps.nonInteractive) {
      rawUrl = prior ?? DEFAULT_PG_URL;
    } else {
      const typed = await prompt.text({
        message: 'PostgreSQL URL (no password: use PGPASSWORD or ~/.pgpass)',
        initialValue: prior ?? DEFAULT_PG_URL,
        placeholder: DEFAULT_PG_URL,
      });
      if (typeof typed === 'symbol') return { status: 'cancelled' };
      rawUrl = typed.trim() || DEFAULT_PG_URL;
      if (deps.registryDatabase === undefined) {
        const typedDb = await prompt.text({
          message: 'Catalog schema name',
          initialValue: registryDatabase,
          placeholder: REGISTRY_DEFAULT_DATABASE,
        });
        if (typeof typedDb === 'symbol') return { status: 'cancelled' };
        registryDatabase = typedDb.trim() || REGISTRY_DEFAULT_DATABASE;
      }
    }
  }

  // 1 · Validate before touching the network. The error never echoes a secret.
  let endpoint: string;
  try {
    endpoint = resolveEndpoint(rawUrl);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    prompt.error(message);
    return { status: 'invalid-url', message };
  }

  // 2 · Connect and bootstrap the catalog schema.
  const coords = { backend: 'postgres', instance: 'default', database: registryDatabase, endpoint } as unknown as RegistryConfig;
  let repoCount = 0;
  try {
    const res = await prompt.task(
      `Bootstrapping catalog schema "${registryDatabase}" on ${endpoint}…`,
      () => (deps.bootstrap ?? defaultBootstrap)(coords)
    );
    repoCount = res.repoCount;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = (err as { grpcCode?: number }).grpcCode;
    const hint =
      code === 16 ? '\nSet PGPASSWORD, or add a line for this host to ~/.pgpass (chmod 0600).' :
      code === 14 ? '\nCheck that PostgreSQL is running and reachable at that host and port.' : '';
    prompt.error(`Failed to initialize catalog schema "${registryDatabase}" on ${endpoint}: ${message}${hint}`);
    return { status: 'bootstrap-failed', endpoint, message };
  }

  // 3 · Persist the profile. The file holds no secret.
  const configPath = deps.writeProfile(
    { backend: 'postgres', endpoint, project: 'default', instance: 'default' } as unknown as SpannerConnectionProfile,
    { registryDatabase }
  );
  prompt.info(
    `Connected to PostgreSQL (${endpoint}): catalog "${registryDatabase}" is ready ` +
    `(${repoCount} ${repoCount === 1 ? 'repository' : 'repositories'}).`
  );
  prompt.info(`Saved to ${configPath}.`);

  // 4 · Optional coding-agent MCP installation.
  if (deps.installAgents && !deps.nonInteractive) {
    const doInstall = await prompt.confirm({ message: 'Add the spannercg server to your coding agents now?', initialValue: true });
    if (doInstall === true) await deps.installAgents();
  }
  prompt.outro('Ready. Index a repo:  cd <repo> && spannercg index');
  return { status: 'complete', endpoint, configPath, repoCount };
}

const importESM = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** CLI entry: the `setup` action's postgres hooks land here. */
export async function runPgSetupCli(opts: {
  url?: string;
  endpoint?: string;
  registryDb?: string;
  reconfigure?: boolean;
  backend?: string;
}): Promise<void> {
  const clack = await importESM('@clack/prompts');
  const { readGlobalConfig, writeConnectionProfile } = await import('./global-config');
  const prompt: OmniPrompter = {
    intro: (m) => clack.intro(m),
    outro: (m) => clack.outro(m),
    note: (m, title) => clack.note(m, title),
    info: (m) => clack.log.info(m),
    error: (m) => clack.log.error(m),
    text: async (t) => { const v = await clack.text(t); return clack.isCancel(v) ? Symbol('cancel') : (v as string); },
    confirm: async (c) => { const v = await clack.confirm(c); return clack.isCancel(v) ? Symbol('cancel') : (v as boolean); },
    task: async (start, work) => {
      const s = clack.spinner();
      s.start(start);
      try { return await work(); } finally { s.stop(); }
    },
  };
  const url = opts.url ?? opts.endpoint;
  const result = await runPgSetup({
    prompt,
    readConfig: () => readGlobalConfig(),
    writeProfile: (profile, pOpts) => writeConnectionProfile(profile, pOpts),
    installAgents: async () => {
      const { runInstaller } = await import('../installer');
      await runInstaller();
    },
    url,
    registryDatabase: opts.registryDb,
    reconfigure: opts.reconfigure,
    nonInteractive: Boolean(url || opts.backend || !process.stdin.isTTY),
  });
  if (result.status !== 'complete' && result.status !== 'cancelled') process.exitCode = 1;
}
