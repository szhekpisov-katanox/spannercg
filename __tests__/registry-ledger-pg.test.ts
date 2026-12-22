/**
 * The UPSTREAM JobLedger + HeartbeatRunner against PgRegistryStore through
 * the transaction shim (pg-fork). Claim, stale takeover, epoch fencing,
 * concurrent claims, heartbeat expiry, planned-files → PUSH_GRAPH order,
 * commit point.
 *
 * The statement-map drift checks need no database and always run: every
 * `sql:` literal in src/registry/job-ledger.ts must have a Postgres
 * translation, and the shim's key map must match the registry DDL. An
 * upstream change to ledger SQL then fails `npm test` right after the rebase,
 * not at runtime.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { HeartbeatRunner, JobLedger, newJobId, type JobHandle } from '../src/registry/job-ledger';
import type { RegistryStore } from '../src/registry/registry-store';
import { PgRegistryStore } from '../src/registry/pg-registry-store';
import { normalizeSql, PG_LEDGER_STATEMENTS } from '../src/registry/pg-registry-txn';
import { PG_REGISTRY_DDL, PG_REGISTRY_KEYS } from '../src/registry/pg-registry-schema';
import { createPgPool, type PgPool } from '../src/db/pg-client';
import { toPgConnectionConfig } from '../src/db/pg-profile';
import { describePg, PG_URL, pgTestSchema } from './helpers/pg-test-env';

const LEDGER_SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'registry', 'job-ledger.ts'), 'utf8');

describe('ledger statement map (no database)', () => {
  const literals = [...LEDGER_SRC.matchAll(/sql:\s*(`[^`]*`|'[^']*'|"[^"]*")/g)].map((m) => m[1]!.slice(1, -1));

  it('finds the ledger statements', () => {
    expect(literals.length).toBeGreaterThanOrEqual(7);
    for (const l of literals) expect(l).not.toMatch(/\$\{/); // none interpolate
  });

  it('every job-ledger.ts `sql:` literal has a Postgres translation', () => {
    const missing = literals.map(normalizeSql).filter((s) => !PG_LEDGER_STATEMENTS.has(s));
    expect(missing).toEqual([]);
  });

  it('no stale translations linger after an upstream statement is removed', () => {
    const present = new Set(literals.map(normalizeSql));
    expect([...PG_LEDGER_STATEMENTS.keys()].filter((k) => !present.has(k))).toEqual([]);
  });

  it('every translation binds exactly the parameters its GoogleSQL names', () => {
    for (const [google, pg] of PG_LEDGER_STATEMENTS) {
      const named = [...new Set([...google.matchAll(/@([a-z_]+)/gi)].map((m) => m[1]))].sort();
      expect([...new Set(pg.params)].sort(), google).toEqual(named);
      const max = Math.max(0, ...[...pg.text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect(max, google).toBe(pg.params.length);
    }
  });

  it("the shim's key map matches every registry table's PRIMARY KEY", () => {
    const fromDdl: Record<string, string[]> = {};
    for (const ddl of PG_REGISTRY_DDL) {
      const t = /^CREATE TABLE (\w+)/.exec(ddl.trim());
      if (!t) continue;
      const composite = /PRIMARY KEY \(([^)]+)\)/.exec(ddl);
      const single = /\n\s*(\w+) [^,\n]*PRIMARY KEY/.exec(ddl);
      fromDdl[t[1]!] = composite ? composite[1]!.split(',').map((s) => s.trim()) : [single![1]!];
    }
    expect(fromDdl).toEqual(Object.fromEntries(Object.entries(PG_REGISTRY_KEYS).map(([k, v]) => [k, [...v]])));
  });
});

describePg('upstream JobLedger on PgRegistryStore', () => {
  const schema = pgTestSchema('codegraph-reg-ledger');
  let store: PgRegistryStore;
  let reg: RegistryStore;
  let raw: PgPool;

  beforeAll(async () => {
    store = await PgRegistryStore.create({ backend: 'postgres', instance: 'default', database: schema, endpoint: PG_URL } as never);
    reg = store as unknown as RegistryStore;
    raw = createPgPool(toPgConnectionConfig(PG_URL!), schema);
  });

  afterAll(async () => {
    await store?.dropDatabase().catch(() => undefined);
    await store?.close();
    await raw?.end();
  });

  const ledger = (ttlMs = 60_000) => new JobLedger(reg, ttlMs);
  const claimOpts = (repoId: string, jobId = newJobId()) => ({
    repoId, jobId, kind: 'index' as const, targetSha: 'sha1', artifactCarried: false,
  });
  async function newRepo(): Promise<string> {
    const repoId = `repo-${Math.random().toString(36).slice(2, 10)}`;
    await reg.ensureRepo(repoId, { graphDatabase: `cg-${repoId}` });
    return repoId;
  }
  async function claimOk(l: JobLedger, repoId: string): Promise<JobHandle> {
    const r = await l.claim(claimOpts(repoId));
    if (!r.claimed) throw new Error(`claim refused: ${r.reason}`);
    return r.handle;
  }
  const ageHeartbeat = (repoId: string, jobId: string) =>
    raw.query("UPDATE index_jobs SET heartbeat_at = now() - interval '1 hour' WHERE repo_id = $1 AND job_id = $2", [repoId, jobId]);

  it('claims a registered repo: epoch 1, PENDING job, one event, repo points at it', async () => {
    const repoId = await newRepo();
    const h = await claimOk(ledger(), repoId);
    expect(h.epoch).toBe(1);
    const repo = await reg.getRepo(repoId);
    expect(repo).toMatchObject({ active_job_id: h.jobId, writer_epoch: 1 });
    expect(typeof repo!.updated_at).toBe('string');
    expect(repo!.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    const jobs = await reg.listRecentJobs(repoId);
    expect(jobs.map((j) => j.state)).toEqual(['PENDING']);
    expect(jobs[0]!.heartbeat_at).not.toBeNull();
    // One commit timestamp for every write of the claim transaction.
    expect(jobs[0]!.heartbeat_at).toBe(jobs[0]!.created_at);
    expect(repo!.updated_at).toBe(jobs[0]!.created_at);
    const events = await reg.getJobEvents(repoId, h.jobId);
    expect(events.map((e) => [e.seq, e.from_state, e.to_state])).toEqual([[1, null, 'PENDING']]);
  });

  it('refuses an unregistered repo and a fresh active writer; adopts its own ambiguous claim', async () => {
    await expect(ledger().claim(claimOpts('no-such-repo'))).rejects.toThrow(/not registered/);
    const repoId = await newRepo();
    const l = ledger();
    const first = await l.claim(claimOpts(repoId));
    expect(first.claimed).toBe(true);
    expect(await l.claim(claimOpts(repoId))).toEqual({ claimed: false, reason: 'writer-active' });
    const again = await l.claim(claimOpts(repoId, (first as { handle: JobHandle }).handle.jobId));
    expect(again).toMatchObject({ claimed: true, adopted: true });
  });

  it('persistPlannedFiles → PUSH_GRAPH; a stale job is taken over and its plan handed to the successor', async () => {
    const repoId = await newRepo();
    const l = ledger();
    const old = await claimOk(l, repoId);
    expect(await l.persistPlannedFiles(old, ['a.ts', 'b.ts', 'c.ts'])).toBe(true);
    expect(await l.transition(old, 'PENDING', 'PUSH_GRAPH', 'push')).toBe(true);

    await ageHeartbeat(repoId, old.jobId);
    const take = await l.claim(claimOpts(repoId));
    expect(take.claimed).toBe(true);
    const succ = take as { handle: JobHandle; plannedHeal: string[]; adopted: boolean };
    expect(succ.adopted).toBe(false);
    expect(succ.plannedHeal).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(succ.handle.epoch).toBe(old.epoch + 1);

    const oldEvents = await reg.getJobEvents(repoId, old.jobId);
    expect(oldEvents.map((e) => e.to_state)).toEqual(['PENDING', 'PUSH_GRAPH', 'ABANDONED']);
    expect(oldEvents[2]!.detail).toMatch(/takeover by/);
    const jobs = await reg.listRecentJobs(repoId);
    expect(jobs.find((j) => j.job_id === old.jobId)!.finished_at).not.toBeNull();

    // Fencing: every write of the superseded epoch bounces.
    expect(await l.heartbeat(old)).toBe(false);
    expect(await l.transition(old, 'PUSH_GRAPH', 'PUSH_REGISTRY')).toBe(false);
    expect(await l.persistPlannedFiles(old, ['z.ts'])).toBe(false);
    expect(await l.fail(old, { stage: 'x', message: 'y' })).toBe(false);
    expect(await l.heartbeat(succ.handle)).toBe(true);
  });

  it('persists a multi-chunk plan completely, and replays it idempotently', async () => {
    const repoId = await newRepo();
    const l = ledger();
    const old = await claimOk(l, repoId);
    const plan = Array.from({ length: 4500 }, (_, i) => `src/f${i}.ts`);
    expect(await l.persistPlannedFiles(old, plan)).toBe(true);
    expect(await l.persistPlannedFiles(old, plan)).toBe(true);
    await ageHeartbeat(repoId, old.jobId);
    expect(await l.claim(claimOpts(repoId))).toMatchObject({ claimed: true, plannedHeal: plan });
  });

  it('concurrent claims: exactly one wins', async () => {
    const repoId = await newRepo();
    const results = await Promise.all(Array.from({ length: 6 }, () => ledger().claim(claimOpts(repoId))));
    expect(results.filter((r) => r.claimed)).toHaveLength(1);
    expect(results.filter((r) => !r.claimed).every((r) => !r.claimed && r.reason === 'writer-active')).toBe(true);
    const repo = await reg.getRepo(repoId);
    expect(repo!.writer_epoch).toBe(1);
    expect(await reg.listRecentJobs(repoId)).toHaveLength(1);
  });

  it('heartbeat: a taken-over worker self-fences (HeartbeatRunner.assertLive throws)', async () => {
    const repoId = await newRepo();
    const l = ledger(6_000); // heartbeat interval = max(1s, ttl/6) = 1s
    const h = await claimOk(l, repoId);
    const runner = new HeartbeatRunner(l, h);
    runner.start();
    try {
      await new Promise((r) => setTimeout(r, 1_300));
      expect(() => runner.assertLive()).not.toThrow();
      await ageHeartbeat(repoId, h.jobId);
      expect(await l.claim(claimOpts(repoId))).toMatchObject({ claimed: true });
      await new Promise((r) => setTimeout(r, 1_300));
      expect(() => runner.assertLive()).toThrow(/taken over/);
    } finally {
      runner.stop();
    }
  });

  it('commit point: head_sha advances, artifact policy self-configures, active job clears; fastForwardEpoch', async () => {
    const repoId = await newRepo();
    const l = ledger();
    const r = await l.claim({ ...claimOpts(repoId), artifactCarried: true, artifactUri: 'gs://x' });
    const h = (r as { handle: JobHandle }).handle;
    expect(await l.fastForwardEpoch(h, 5)).toBe(true);
    expect(h.epoch).toBe(5);
    expect(await l.transition(h, 'PENDING', 'PUSH_GRAPH')).toBe(true);
    expect(await l.transition(h, 'PUSH_GRAPH', 'PUSH_REGISTRY')).toBe(true);
    expect(await l.commitPoint(h, { targetSha: 'abc123', artifactCarried: true })).toBe(true);
    const repo = await reg.getRepo(repoId);
    expect(repo).toMatchObject({ head_sha: 'abc123', active_job_id: null, artifact_policy: 'required', writer_epoch: 5 });
    expect(await reg.getRepoHeadSha(repoId)).toBe('abc123');
    const events = await reg.getJobEvents(repoId, h.jobId);
    expect(events.map((e) => e.to_state)).toEqual(['PENDING', 'PENDING', 'PUSH_GRAPH', 'PUSH_REGISTRY', 'DONE']);
    // artifact-required now gates a claim that carries none.
    expect(await l.claim(claimOpts(repoId))).toEqual({ claimed: false, reason: 'artifact-required' });
  });

  it('fail(): terminal FAILED with forensics, and the next claim proceeds', async () => {
    const repoId = await newRepo();
    const l = ledger();
    const h = await claimOk(l, repoId);
    expect(await l.fail(h, { stage: 'PUSH_GRAPH', message: 'boom' })).toBe(true);
    const job = (await reg.listRecentJobs(repoId))[0]!;
    expect(job).toMatchObject({ state: 'FAILED', error_stage: 'PUSH_GRAPH', error_message: 'boom' });
    expect((await reg.getRepo(repoId))!.active_job_id).toBeNull();
    expect((await l.claim(claimOpts(repoId))).claimed).toBe(true);
  });

  it('the shim refuses untranslated SQL, rolls back uncommitted work, and maps write conflicts', async () => {
    const repoId = await newRepo();
    await expect(reg.runTransaction(async (txn) => txn.run({ sql: 'SELECT 1', params: {} })))
      .rejects.toThrow(/no translation for this statement.*SELECT 1/);
    // Buffered but uncommitted writes vanish.
    await reg.runTransaction(async (txn) => {
      txn.update('repos', { repo_id: repoId, head_sha: 'never' });
      txn.end();
    });
    expect(await reg.getRepoHeadSha(repoId)).toBeNull();
    // update of a missing row → NOT_FOUND (5); duplicate insert → ALREADY_EXISTS (6).
    await expect(reg.runTransaction(async (txn) => {
      txn.update('repos', { repo_id: 'missing-repo', head_sha: 'x' });
      await txn.commit();
    })).rejects.toMatchObject({ grpcCode: 5 });
    await expect(reg.runTransaction(async (txn) => {
      txn.insert('repos', { repo_id: repoId, graph_database: 'x', writer_epoch: 0, updated_at: 'spanner.commit_timestamp()' });
      await txn.commit();
    })).rejects.toMatchObject({ grpcCode: 6 });
  });
});
