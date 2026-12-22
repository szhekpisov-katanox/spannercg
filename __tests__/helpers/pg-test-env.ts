/**
 * Shared helper for the Postgres suites (`*-pg.test.ts`, pg-fork).
 *
 * Gate: SPANNERCG_PG_URL, a password-free postgres:// URL. Supply the
 * password through PGPASSWORD, e.g.
 *   docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=dev postgres:16
 *   SPANNERCG_PG_URL=postgres://postgres@localhost:5432/postgres PGPASSWORD=dev \
 *     npx vitest run __tests__/*-pg.test.ts
 * Each suite gates per `describe` (`describePg`), so the pure parsing tests
 * in the same files always run.
 */

import { describe } from 'vitest';
import type { SpannerStoreOptions } from '../../src/db/spanner-store';

export const PG_URL = process.env.SPANNERCG_PG_URL?.trim() || undefined;
export const PG_ENABLED = Boolean(PG_URL);
export const describePg = describe.runIf(PG_ENABLED);

/** A throwaway schema id, valid as a Spanner database id too. */
export function pgTestSchema(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`.slice(0, 30);
}

/** Store options for the graph schema `database` on the test server. The
 *  cast exists because `postgres` joins SpannerBackendKind only with the
 *  wiring hooks. */
export function pgGraphConfig(database: string): SpannerStoreOptions {
  return {
    backend: 'postgres',
    gcpProjectId: 'default',
    instance: 'default',
    database,
    endpoint: PG_URL!,
  } as unknown as SpannerStoreOptions;
}
