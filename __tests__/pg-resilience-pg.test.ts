/**
 * Postgres backend under failure and load (pg-fork): lost and frozen
 * connections, busy pools, deadlocks, and statement batching. The pure tests
 * always run. The `describePg` blocks need SPANNERCG_PG_URL.
 */
import * as net from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgPool, pgLimitSampling, withPgTransaction, type PgPool } from '../src/db/pg-client';
import { parsePgUrl, toPgConnectionConfig } from '../src/db/pg-profile';
import { batchRows, PgStore } from '../src/db/pg-store';
import { insertBatches, runPgRwTransaction } from '../src/registry/pg-registry-txn';
import type { FileRecord, Node } from '../src/types';
import { describePg, PG_URL, pgGraphConfig, pgTestSchema } from './helpers/pg-test-env';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The pool reads its settings once, synchronously, when it is built. */
function poolWith(env: Record<string, string>, url = PG_URL!): PgPool {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return createPgPool(toPgConnectionConfig(url), 'public');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('statement batching', () => {
  it('batchRows splits by row count and by text size, keeping order', () => {
    const rows = ['aaaa', 'bbbb', 'c', 'dddddddddddd', 'e'].map((s) => [s, 1, null]);
    expect([...batchRows(rows, 2, 1000)].map((b) => b.length)).toEqual([2, 2, 1]);
    const bySize = [...batchRows(rows, 100, 8)];
    expect(bySize.map((b) => b.map((r) => r[0]))).toEqual([['aaaa', 'bbbb'], ['c'], ['dddddddddddd'], ['e']]);
    expect([...batchRows([])]).toEqual([]);
  });

  it('insertBatches splits on a repeated key, a column change and the parameter limit', () => {
    const r = (id: number, extra: object = {}) => ({ id, v: 'x', ...extra });
    expect(insertBatches([r(1), r(2), r(1), r(3)], ['id']).map((b) => b.map((x) => x.id))).toEqual([[1, 2], [1, 3]]);
    expect(insertBatches([r(1), r(2, { w: 1 }), r(3)], ['id'])).toHaveLength(3);
    const sizes = insertBatches(Array.from({ length: 40_000 }, (_, i) => r(i)), ['id']).map((b) => b.length);
    expect(sizes).toEqual([32_767, 7_233]);
  });

  it('a registry commit sends 2000 rows in one INSERT', async () => {
    const sent: string[] = [];
    const client = {
      query: async (text: string) => {
        sent.push(text);
        return { rows: [{ ts: 't' }], rowCount: 1 };
      },
      release: () => undefined,
      on: () => undefined,
      removeListener: () => undefined,
    };
    await runPgRwTransaction({ connect: async () => client } as unknown as PgPool, async (txn) => {
      txn.upsert('job_planned_files', Array.from({ length: 2000 }, (_, seq) => ({
        repo_id: 'r', job_id: 'j', seq, file_path: `f${seq}`,
      })));
      await txn.commit();
    });
    expect(sent.filter((s) => s.startsWith('INSERT'))).toHaveLength(1);
  });
});

describe('pgLimitSampling', () => {
  const peakOf = async (backend: string) => {
    let running = 0;
    let peak = 0;
    const sample = pgLimitSampling(backend, async (n: number) => {
      peak = Math.max(peak, ++running);
      await sleep(5);
      running--;
      if (n === 3) throw new Error('unreachable');
      return n;
    });
    const out = await Promise.allSettled(Array.from({ length: 20 }, (_, n) => sample(n)));
    expect(out.filter((r) => r.status === 'fulfilled')).toHaveLength(19);
    return peak;
  };
  it('samples at most 4 repos at once on postgres, and all at once elsewhere', async () => {
    expect(await peakOf('postgres')).toBe(4);
    expect(await peakOf('cloud')).toBe(20);
  });
});

describePg('connection failures', () => {
  let admin: PgPool;
  beforeAll(() => { admin = poolWith({}); });
  afterAll(async () => { await admin.end(); });

  it('a connection lost mid-transaction fails that call only (withPgTransaction)', async () => {
    const pool = poolWith({});
    try {
      await expect(withPgTransaction(pool, async (c) => {
        const { rows } = await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        await admin.query('SELECT pg_terminate_backend($1)', [rows[0]!.pid]);
        await sleep(200); // the socket closes while no query is running
        await c.query('SELECT 1');
      })).rejects.toThrow();
      expect((await pool.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
    } finally {
      await pool.end();
    }
  });

  it('a connection lost mid-transaction fails that call only (runPgRwTransaction)', async () => {
    const pool = poolWith({ SPANNERCG_PG_POOL_MAX: '1' }); // so the transaction reuses this backend
    try {
      const { rows } = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await expect(runPgRwTransaction(pool, async (txn) => {
        await admin.query('SELECT pg_terminate_backend($1)', [rows[0]!.pid]);
        await sleep(200);
        await txn.commit();
      })).rejects.toMatchObject({ grpcCode: 14 });
    } finally {
      await pool.end();
    }
  });

  it('a busy pool makes queries wait instead of reporting an outage', async () => {
    const pool = poolWith({ SPANNERCG_PG_POOL_MAX: '1', SPANNERCG_PG_CONNECT_TIMEOUT_MS: '300' });
    try {
      const [, queued] = await Promise.all([
        withPgTransaction(pool, (c) => c.query('SELECT pg_sleep(1)')),
        pool.query('SELECT 1 AS one'),
      ]);
      expect(queued.rows).toEqual([{ one: 1 }]);
    } finally {
      await pool.end();
    }
  });

  it('the server drops a transaction its client left idle, below the job TTL', async () => {
    const pool = poolWith({ SPANNERCG_JOB_TTL_MS: '5000' });
    try {
      await expect(withPgTransaction(pool, async (c) => {
        await sleep(3_500);
        await c.query('SELECT 1');
      })).rejects.toThrow();
      expect((await admin.query("SELECT current_setting('idle_in_transaction_session_timeout') AS t")).rows).toEqual([{ t: '1min' }]);
    } finally {
      await pool.end();
    }
  }, 15_000);
});

describePg('a network that silently drops packets', () => {
  /** Forwards to the test server until frozen, then swallows both directions. */
  async function freezableProxy() {
    const target = parsePgUrl(PG_URL!);
    const sockets: net.Socket[] = [];
    let frozen = false;
    const server = net.createServer((down) => {
      const up = net.connect(target.port, target.host);
      sockets.push(down, up);
      down.on('data', (d) => { if (!frozen) up.write(d); });
      up.on('data', (d) => { if (!frozen) down.write(d); });
      for (const s of [down, up]) s.on('error', () => undefined);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = new URL(PG_URL!);
    url.hostname = '127.0.0.1';
    url.port = String((server.address() as net.AddressInfo).port);
    return {
      url: url.toString(),
      freeze: () => { frozen = true; },
      close: () => { for (const s of sockets) s.destroy(); server.close(); },
    };
  }

  it('times out on the client; end() does not wait for a stuck query', async () => {
    const proxy = await freezableProxy();
    const timed = poolWith({ SPANNERCG_PG_STATEMENT_TIMEOUT_MS: '500' }, proxy.url);
    const closed = poolWith({}, proxy.url);
    try {
      await Promise.all([timed.query('SELECT 1'), closed.query('SELECT 1')]);
      proxy.freeze();
      const t0 = Date.now();
      const stuck = expect(closed.query('SELECT 2')).rejects.toThrow(/Connection terminated/);
      await sleep(50); // let the query reach the wire
      await Promise.all([
        expect(withPgTransaction(timed, async () => undefined)).rejects.toThrow(/Query read timeout/),
        closed.end(),
        stuck,
      ]);
      expect(Date.now() - t0).toBeLessThan(8_000);
    } finally {
      proxy.close();
      await timed.end();
    }
  }, 12_000);
});

describePg('concurrent push workers', () => {
  let a: PgStore;
  let b: PgStore;
  beforeAll(async () => {
    const cfg = pgGraphConfig(pgTestSchema('cg-deadlock'));
    a = await PgStore.create(cfg);
    b = PgStore.open(cfg);
  });
  afterAll(async () => {
    await a?.dropDatabase().catch(() => undefined);
    await Promise.all([a?.close(), b?.close()]);
  });

  const slab = (worker: string, round: number, reverse: boolean) => {
    const path = `${worker}${round}.ts`;
    const names = Array.from({ length: 3000 }, (_, i) => `round${round}Word${i}`);
    if (reverse) names.reverse();
    const nodes = names.map((name, i): Node => ({
      id: `${path}:${i}`, kind: 'function', name, qualifiedName: name, filePath: path, language: 'typescript',
      startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: 1,
    }));
    const file: FileRecord = { path, contentHash: 'h', language: 'typescript', size: 1, modifiedAt: 1, indexedAt: 1, nodeCount: nodes.length };
    return [{ nodes, edges: [], refs: [], file }];
  };

  it('take shared vocab locks in one order, whatever their file order', async () => {
    for (let round = 0; round < 5; round++) {
      await Promise.all([a.storeFileBundles(slab('a', round, false)), b.storeFileBundles(slab('b', round, true))]);
    }
    expect((await a.getAllFiles())).toHaveLength(10);
  }, 60_000);

  it('a write retries when Postgres picks it as a deadlock victim, but not forever', async () => {
    const write = (fn: () => Promise<unknown>) =>
      (a as unknown as { write(f: () => Promise<unknown>): Promise<unknown> }).write(fn);
    const victim = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });
    let tries = 0;
    expect(await write(async () => { if (++tries < 3) throw victim(); return 'ok'; })).toBe('ok');
    expect(tries).toBe(3);
    tries = 0;
    await expect(write(async () => { tries++; throw victim(); })).rejects.toMatchObject({ grpcCode: 10 });
    expect(tries).toBe(6);
    tries = 0;
    await expect(write(async () => { tries++; throw new Error('other'); })).rejects.toThrow('other');
    expect(tries).toBe(1);
  }, 15_000);
});
