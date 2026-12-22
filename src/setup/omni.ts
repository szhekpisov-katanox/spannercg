/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * `spannercg setup` — Local Spanner Omni mode.
 *
 * Configures THIS MACHINE for local single-machine Spanner Omni (loopback
 * gRPC on `localhost:15000` by default). Makes zero `gcloud` calls and
 * requires no Google Cloud credentials:
 *  1. Validates the loopback endpoint via `parseOmniEndpoint`.
 *  2. Probes `/grpc.health.v1.Health/Check`, polling every 1s for up to 20s
 *     when the container is still warming up (`NOT_SERVING`).
 *  3. On unreachable endpoint, prints a copy-pastable `docker run` command
 *     (`--cpus=4`, `-v spannercg-omni:/spanner`) and exits without writing config.
 *  4. Bootstraps the shared catalog database (`RegistryStore.openOrCreate`).
 *  5. Persists `{ backend: 'omni', endpoint, registryDatabase }` via the
 *     switch-safe config writer and prints a persistent-volume reminder.
 */

import {
  DEFAULT_OMNI_ENDPOINT,
  formatSpannerBackendLabel,
  parseOmniEndpoint,
  type SpannerBackendKind,
  type SpannerConnectionProfile,
} from '../db/connection-profile';
import { checkOmniHealth, type OmniHealthResult } from '../db/spanner-client';
import { REGISTRY_DEFAULT_DATABASE, type RegistryConfig } from '../registry/registry-store';
import type { GlobalSpannerConfig } from './global-config';

export const DEFAULT_OMNI_IMAGE_TAG = '2026.r4-lts.1';
export const DEFAULT_OMNI_STARTUP_WAIT_MS = 20_000;
export const DEFAULT_OMNI_POLL_INTERVAL_MS = 1_000;

export interface OmniPrompter {
  intro(msg: string): void;
  outro(msg: string): void;
  info(msg: string): void;
  error(msg: string): void;
  note?(body: string, title?: string): void;
  text(opts: { message: string; initialValue?: string; placeholder?: string }): Promise<string | symbol>;
  confirm(opts: { message: string; initialValue?: boolean }): Promise<boolean | symbol>;
  task<T>(start: string, work: () => Promise<T>): Promise<T>;
}

export interface SetupCliFlags {
  backend?: string;
  endpoint?: string;
  project?: string;
  instance?: string;
  registryDb?: string;
  reconfigure?: boolean;
  provision?: boolean;
}

export type SetupFlagValidation =
  | { ok: true; mode?: 'connect' | 'provision' | 'omni' }
  | { ok: false; error: string };

/**
 * Validate CLI flag combinations for `spannercg setup`.
 * Rejects conflicting Cloud + Omni flag combinations before prompting.
 */
export function validateSetupFlags(flags: SetupCliFlags): SetupFlagValidation {
  const backend = flags.backend?.trim().toLowerCase();
  if (backend !== undefined && backend !== '' && backend !== 'cloud' && backend !== 'omni') {
    return {
      ok: false,
      error: `Invalid --backend="${flags.backend}". Expected "cloud" or "omni".`,
    };
  }
  const hasCloudFlags = Boolean(
    flags.project?.trim() || flags.instance?.trim() || flags.provision
  );
  const hasEndpoint = Boolean(flags.endpoint?.trim());

  if (backend === 'omni' && hasCloudFlags) {
    return {
      ok: false,
      error:
        'Cannot combine --backend omni with Cloud flags (--project, --instance, --provision). ' +
        'Local Spanner Omni uses synthetic project="default" and instance="default" automatically.',
    };
  }
  if (backend === 'cloud' && hasEndpoint) {
    return {
      ok: false,
      error:
        'Cannot combine --backend cloud with --endpoint. ' +
        'Google Cloud Spanner connects via ADC using --project and --instance; use --backend omni for a local loopback endpoint.',
    };
  }
  if (hasEndpoint && hasCloudFlags) {
    return {
      ok: false,
      error:
        'Cannot combine --endpoint with Cloud flags (--project, --instance, --provision). ' +
        'Use --backend omni with --endpoint, or --backend cloud with --project and --instance.',
    };
  }

  if (backend === 'omni' || hasEndpoint) {
    try {
      parseOmniEndpoint(flags.endpoint?.trim() || DEFAULT_OMNI_ENDPOINT);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    return { ok: true, mode: 'omni' };
  }

  if (flags.provision) {
    return { ok: true, mode: 'provision' };
  }
  if (backend === 'cloud' || flags.project?.trim() || flags.instance?.trim()) {
    return { ok: true, mode: 'connect' };
  }
  return { ok: true };
}

/**
 * Build a copy-pastable `docker run` command for starting local Spanner Omni
 * with `--network host`, `--cpus=4`, and a named Docker volume (`-v spannercg-omni:/spanner`).
 *
 * Spanner Omni `start-single-server` binds its internal and gRPC API services
 * strictly to the loopback interface (`127.0.0.1:15000` / `[::1]:15000`), so
 * `--network host` is required per official Spanner Omni documentation (bridge
 * `-p` port forwarding targets the container's bridge IP where nothing listens).
 */
export function formatOmniDockerRunCommand(opts?: {
  tag?: string;
  containerName?: string;
  volumeName?: string;
}): string {
  const tag = opts?.tag ?? DEFAULT_OMNI_IMAGE_TAG;
  const containerName = opts?.containerName ?? 'spannercg-omni';
  const volumeName = opts?.volumeName ?? 'spannercg-omni';
  return (
    `docker run -d --name ${containerName} --network host --cpus=4 -v ${volumeName}:/spanner \\\n` +
    `  us-docker.pkg.dev/spanner-omni/images/spanner-omni:${tag} start-single-server`
  );
}

export interface OmniSetupDeps {
  prompt: OmniPrompter;
  readConfig(): GlobalSpannerConfig;
  writeProfile(profile: SpannerConnectionProfile, opts?: { registryDatabase?: string }): string;
  checkHealth?(endpoint: string, timeoutMs?: number): Promise<OmniHealthResult>;
  bootstrapRegistry?(coords: RegistryConfig): Promise<{ repoCount: number }>;
  installAgents?: () => Promise<void>;
  sleep?(ms: number): Promise<void>;
  startupWaitMs?: number;
  pollIntervalMs?: number;
  endpoint?: string;
  registryDatabase?: string;
  reconfigure?: boolean;
  nonInteractive?: boolean;
}

export type OmniSetupStatus =
  | 'complete'
  | 'cancelled'
  | 'invalid-endpoint'
  | 'unreachable'
  | 'not-serving'
  | 'bootstrap-failed';

export interface OmniSetupResult {
  status: OmniSetupStatus;
  config?: GlobalSpannerConfig;
  configPath?: string;
  endpoint?: string;
  repoCount?: number;
  message?: string;
  dockerCommand?: string;
}

/* v8 ignore start */
async function defaultBootstrapRegistry(coords: RegistryConfig): Promise<{ repoCount: number }> {
  const mod = await import('../registry/registry-store');
  const store = await mod.RegistryStore.openOrCreate(coords);
  try {
    const rows = await store.listRepos();
    return { repoCount: rows.length };
  } finally {
    await store.close().catch(() => undefined);
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((r) => setTimeout(r, ms));
}
/* v8 ignore stop */

export async function runOmniSetup(deps: OmniSetupDeps): Promise<OmniSetupResult> {
  if (typeof deps.writeProfile !== 'function') {
    throw new Error('OmniSetupDeps.writeProfile is required');
  }
  const { prompt } = deps;
  const checkHealth = deps.checkHealth ?? checkOmniHealth;
  const bootstrap = deps.bootstrapRegistry ?? defaultBootstrapRegistry;
  const sleep = deps.sleep ?? defaultSleep;
  const startupWaitMs = deps.startupWaitMs ?? DEFAULT_OMNI_STARTUP_WAIT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_OMNI_POLL_INTERVAL_MS;

  prompt.intro('Configure local Spanner Omni (Docker on this machine)');

  const existing = deps.readConfig();
  const existingIsCloud =
    existing.backend === 'cloud' || Boolean(existing.instance && existing.backend !== 'omni');
  const existingIsOmni = existing.backend === 'omni' && Boolean(existing.endpoint);

  if (existingIsCloud) {
    if (deps.nonInteractive) {
      prompt.info(
        `Switching machine configuration from Google Cloud Spanner (${formatSpannerBackendLabel(existing)}) to local Spanner Omni.`
      );
    } else {
      prompt.info(`Currently configured for Google Cloud Spanner (${formatSpannerBackendLabel(existing)}).`);
      const confirmSwitch = await prompt.confirm({
        message: 'Switch this machine from Google Cloud Spanner to local Spanner Omni?',
        initialValue: true,
      });
      if (typeof confirmSwitch === 'symbol') return { status: 'cancelled' };
      if (confirmSwitch !== true) {
        prompt.info('Keeping Google Cloud Spanner configuration.');
        return { status: 'complete', config: existing };
      }
    }
  }

  let askCoords =
    !deps.nonInteractive &&
    (deps.reconfigure === true || !existingIsOmni) &&
    deps.endpoint === undefined;

  if (!deps.nonInteractive && existingIsOmni && !deps.reconfigure && deps.endpoint === undefined) {
    prompt.info(`Already configured: ${formatSpannerBackendLabel(existing)}.`);
    const change = await prompt.confirm({ message: 'Change these settings?', initialValue: false });
    if (typeof change === 'symbol') return { status: 'cancelled' };
    askCoords = change === true;
  }

  const existingEndpoint = existing.backend === 'postgres' ? undefined : existing.endpoint; // pg-fork: a postgres:// URL is no Omni endpoint
  let rawEndpoint = deps.endpoint?.trim() || existingEndpoint || DEFAULT_OMNI_ENDPOINT;
  let registryDatabase =
    deps.registryDatabase?.trim() || existing.registryDatabase || REGISTRY_DEFAULT_DATABASE;

  if (askCoords) {
    const typedEndpoint = await prompt.text({
      message: 'Local Spanner Omni endpoint (loopback host:port)',
      initialValue: rawEndpoint,
      placeholder: DEFAULT_OMNI_ENDPOINT,
    });
    if (typeof typedEndpoint === 'symbol') return { status: 'cancelled' };
    rawEndpoint = typedEndpoint.trim() || DEFAULT_OMNI_ENDPOINT;

    if (deps.registryDatabase === undefined) {
      const typedDb = await prompt.text({
        message: 'Catalog database name',
        initialValue: registryDatabase,
        placeholder: REGISTRY_DEFAULT_DATABASE,
      });
      if (typeof typedDb === 'symbol') return { status: 'cancelled' };
      registryDatabase = typedDb.trim() || REGISTRY_DEFAULT_DATABASE;
    }
  }

  // 1 · Validate loopback endpoint before touching the network.
  let parsed: ReturnType<typeof parseOmniEndpoint>;
  try {
    parsed = parseOmniEndpoint(rawEndpoint);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    prompt.error(message);
    return { status: 'invalid-endpoint', message };
  }
  const normalizedEndpoint = parsed.normalized;

  // 2 · Probe /grpc.health.v1.Health/Check, polling every 1s up to 20s on NOT_SERVING.
  const health = await prompt.task(`Checking local Spanner Omni at ${normalizedEndpoint}…`, async () => {
    let current = await checkHealth(normalizedEndpoint);
    let waited = 0;
    while (!current.ok && current.status === 'NOT_SERVING' && waited < startupWaitMs) {
      await sleep(pollIntervalMs);
      waited += pollIntervalMs;
      current = await checkHealth(normalizedEndpoint);
    }
    return current;
  });

  if (!health.ok) {
    if (health.status === 'NOT_SERVING') {
      const notReadyMsg =
        `Local Spanner Omni at ${normalizedEndpoint} is running but not ready yet ` +
        `(still NOT_SERVING after ${Math.round(startupWaitMs / 1000)}s).\n` +
        `Check \`docker logs spannercg-omni\` and re-run \`spannercg setup\` once it finishes starting.`;
      prompt.error(notReadyMsg);
      return {
        status: 'not-serving',
        endpoint: normalizedEndpoint,
        message: notReadyMsg,
      };
    }
    const dockerCommand = formatOmniDockerRunCommand();
    const portNote =
      parsed.port !== 15000
        ? `\nNote: Spanner Omni single-server with --network host listens on localhost:15000 (not port ${parsed.port}).`
        : '';
    const guidance =
      `${health.message}\n\n` +
      `Start local Spanner Omni with Docker (minimum 4 vCPUs and a named volume for persistence), then re-run \`spannercg setup\`:\n` +
      `  ${dockerCommand.replace(/\n/g, '\n  ')}${portNote}`;
    prompt.error(guidance);
    prompt.note?.(dockerCommand, 'Start Spanner Omni locally');
    return {
      status: 'unreachable',
      endpoint: normalizedEndpoint,
      message: health.message,
      dockerCommand,
    };
  }

  // 3 · Bootstrap shared catalog database (`RegistryStore.openOrCreate`).
  const coords: RegistryConfig = {
    backend: 'omni',
    instance: 'default',
    database: registryDatabase,
    endpoint: normalizedEndpoint,
  };
  let repoCount = 0;
  try {
    const res = await prompt.task(
      `Bootstrapping catalog database "${registryDatabase}"…`,
      () => bootstrap(coords)
    );
    repoCount = res.repoCount;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    prompt.error(`Failed to initialize catalog database "${registryDatabase}" on ${normalizedEndpoint}: ${message}`);
    return {
      status: 'bootstrap-failed',
      endpoint: normalizedEndpoint,
      message,
    };
  }

  // 4 · Persist switch-safe connection profile.
  const config: GlobalSpannerConfig = {
    backend: 'omni' as SpannerBackendKind,
    endpoint: normalizedEndpoint,
    registryDatabase,
  };
  const omniProfile: SpannerConnectionProfile = {
    backend: 'omni',
    endpoint: normalizedEndpoint,
    project: 'default',
    instance: 'default',
  };
  const configPath = deps.writeProfile(omniProfile, { registryDatabase });

  prompt.info(
    `Connected to local Spanner Omni (${formatSpannerBackendLabel(config)}) — ` +
    `catalog "${registryDatabase}" is ready (${repoCount} ${repoCount === 1 ? 'repository' : 'repositories'}).`
  );
  prompt.info(`Saved to ${configPath}.`);
  const volumeNote =
    'Ensure your Spanner Omni container was started with a persistent volume (-v spannercg-omni:/spanner) ' +
    'so indexed graphs survive container restarts.';
  if (prompt.note) {
    prompt.note(volumeNote, 'Persistence reminder');
  } else {
    prompt.info(`Note: ${volumeNote}`);
  }

  // 5 · Optional coding-agent MCP installation.
  if (deps.installAgents && !deps.nonInteractive) {
    const doInstall = await prompt.confirm({
      message: 'Add the spannercg server to your coding agents now?',
      initialValue: true,
    });
    if (doInstall === true) await deps.installAgents();
  }

  prompt.outro('Ready. Index a repo locally:  cd <repo> && spannercg index');
  return {
    status: 'complete',
    config,
    configPath,
    endpoint: normalizedEndpoint,
    repoCount,
  };
}
