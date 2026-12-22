/**
 * Fork-isolation guards for the Postgres backend (pg-fork). No database.
 *
 *  - Only src/db/pg-client.ts loads the `pg` driver, the way only
 *    spanner-client touches @google-cloud/spanner.
 *  - No src file reads SPANNERCG_PG_URL: that variable only gates tests.
 *    Runtime config reuses SPANNERCG_SPANNER_BACKEND / _ENDPOINT.
 *  - Every upstream line that mentions the postgres backend carries a
 *    `// pg-fork:` marker, so the hook inventory stays greppable and a sync
 *    with upstream finds every hunk.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '..', 'src');

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : /\.ts$/.test(e.name) ? [p] : [];
  });
}

const files = walk(SRC).map((p) => ({ rel: path.relative(SRC, p).split(path.sep).join('/'), text: fs.readFileSync(p, 'utf8') }));
const isPgFile = (rel: string) => /(^|\/)pg-[^/]+\.ts$/.test(rel);

describe('pg-fork isolation guards', () => {
  it('only src/db/pg-client.ts requires or imports the pg driver', () => {
    const offenders = files
      .filter((f) => /(?:require\(\s*|from\s+|import\(\s*)['"](pg|pg-pool|pg-connection-string)['"]/.test(f.text))
      .map((f) => f.rel);
    expect(offenders).toEqual(['db/pg-client.ts']);
  });

  it('no src file reads the SPANNERCG_PG_URL test gate', () => {
    expect(files.filter((f) => f.text.includes('SPANNERCG_PG_URL')).map((f) => f.rel)).toEqual([]);
  });

  it('every postgres mention in an upstream file is a marked pg-fork hook', () => {
    const unmarked: string[] = [];
    for (const f of files) {
      if (isPgFile(f.rel)) continue;
      f.text.split('\n').forEach((line, i) => {
        if (/postgres|\/pg-[a-z-]+['"]/i.test(line) && !line.includes('pg-fork:')) unmarked.push(`${f.rel}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(unmarked).toEqual([]);
  });
});
