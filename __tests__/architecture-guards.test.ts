/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const ROOT_DIR = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');
const TESTS_DIR = path.join(ROOT_DIR, '__tests__');

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

function rel(filePath: string): string {
  return path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
}

describe('architecture guards (§5.2.4)', () => {
  const srcFiles = walkTsFiles(SRC_DIR);
  const testFiles = walkTsFiles(TESTS_DIR);

  it('only src/db/spanner-client.ts imports @google-cloud/spanner or calls new ...Spanner(', () => {
    const violations: string[] = [];
    for (const file of srcFiles) {
      const r = rel(file);
      if (r === 'src/db/spanner-client.ts') continue;
      const content = fs.readFileSync(file, 'utf-8');
      if (
        /require\s*\(\s*['"]@google-cloud\/spanner['"]\s*\)/.test(content) ||
        /from\s+['"]@google-cloud\/spanner['"]/.test(content) ||
        /new\s+(?:mod\.)?Spanner\s*\(/.test(content)
      ) {
        violations.push(r);
      }
    }
    expect(violations).toEqual([]);
  });

  it('no .endpoint property reads exist in src/ outside connection-profile, spanner-client, setup, and portal display layers', () => {
    const allowed = new Set([
      'src/db/connection-profile.ts',
      'src/db/spanner-client.ts',
      'src/setup/global-config.ts',
      'src/setup/omni.ts',
      'src/portal/collect.ts',
      'src/portal/text-status.ts',
      'src/portal/render.ts',
    ]);
    const violations: string[] = [];
    for (const file of srcFiles) {
      const r = rel(file);
      if (allowed.has(r)) continue;
      if (/\/pg-[^/]+\.ts$/.test(r)) continue; // pg-fork: Postgres backend files own their endpoint
      const lines = fs.readFileSync(file, 'utf-8').split('\n');
      lines.forEach((line, idx) => {
        // Allow CLI option parsing `opts.endpoint` in src/bin/codegraph.ts while
        // still guarding against reading `.endpoint` on SpannerBackendConfig.
        if (/(?<!\bopts)\.endpoint\b/.test(line)) {
          violations.push(`${r}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it('src/setup/omni.ts makes zero gcloud imports or subprocess calls', () => {
    const omniSetupPath = path.join(SRC_DIR, 'setup', 'omni.ts');
    const content = fs.readFileSync(omniSetupPath, 'utf-8');
    expect(content).not.toMatch(/from\s+['"]\.\/gcloud['"]/);
    expect(content).not.toMatch(/execGcloud|new\s+Gcloud\b/);
  });

  it('src/bin/codegraph.ts drop-repo gates createGraph zombie-burn loop on profile.backend === "omni"', () => {
    const cliPath = path.join(SRC_DIR, 'bin', 'codegraph.ts');
    const content = fs.readFileSync(cliPath, 'utf-8');
    expect(content).toMatch(/createGraph:\s*profile\.backend\s*===\s*['"]omni['"]/);
  });

  it('zero :9010, SPANNER_EMULATOR_HOST, or emulator references exist in src/ outside allowlisted files', () => {
    const allowedEmulatorFiles = new Set([
      'src/ui/glyphs.ts', // TERMINAL_EMULATOR environment variable
      'src/extraction/languages/c-cpp.ts', // cloud-spanner-emulator C++ repo benchmark comment
      'src/db/queries.ts', // cloud-spanner-emulator C++ repo benchmark comment
    ]);
    const violations: string[] = [];
    for (const file of srcFiles) {
      const r = rel(file);
      const lines = fs.readFileSync(file, 'utf-8').split('\n');
      lines.forEach((line, idx) => {
        if (/9010|SPANNER_EMULATOR_HOST/.test(line)) {
          violations.push(`${r}:${idx + 1}: ${line.trim()}`);
        } else if (!allowedEmulatorFiles.has(r) && /emulator/i.test(line)) {
          violations.push(`${r}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it('zero SPANNERCG_REGISTRY_{PROJECT,INSTANCE,ENDPOINT} references exist in src/ outside connection-profile.ts', () => {
    const violations: string[] = [];
    for (const file of srcFiles) {
      const r = rel(file);
      if (r === 'src/db/connection-profile.ts') continue;
      const lines = fs.readFileSync(file, 'utf-8').split('\n');
      lines.forEach((line, idx) => {
        if (/SPANNERCG_REGISTRY_(?:PROJECT|INSTANCE|ENDPOINT)\b/.test(line)) {
          violations.push(`${r}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it('zero early-return if (!up) return or if (!omniUp) return patterns remain across __tests__/*-omni.test.ts', () => {
    const omniTests = testFiles.filter((f) => f.endsWith('-omni.test.ts'));
    expect(omniTests.length).toBeGreaterThanOrEqual(20);
    const violations: string[] = [];
    for (const file of omniTests) {
      const r = rel(file);
      const lines = fs.readFileSync(file, 'utf-8').split('\n');
      lines.forEach((line, idx) => {
        if (/if\s*\(\s*!\s*(?:omniUp|up)\s*\)\s*return\b/.test(line) || /function\s+endpointUp\b/.test(line)) {
          violations.push(`${r}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it('DEFAULT_OMNI_IMAGE_TAG and formatOmniDockerRunCommand() stay synchronized across src/setup/omni.ts, README.md, .github/workflows/{ci,nightly-omni}.yml, and scripts/ci/*', async () => {
    const { DEFAULT_OMNI_IMAGE_TAG, formatOmniDockerRunCommand } = await import('../src/setup/omni');
    const expectedCmd = formatOmniDockerRunCommand();
    expect(DEFAULT_OMNI_IMAGE_TAG).toBe('2026.r4-lts.1');

    const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf-8');
    const dedentedReadme = readme.replace(/^ {3}/gm, '');
    expect(dedentedReadme).toContain(expectedCmd);
    expect(readme).toContain(`us-docker.pkg.dev/spanner-omni/images/spanner-omni:${DEFAULT_OMNI_IMAGE_TAG}`);

    const omniStartSh = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'ci', 'omni-start.sh'), 'utf-8');
    expect(omniStartSh).toContain('if [ "$ARCH" != "x86_64" ]');
    expect(omniStartSh).toContain('CPUS=$(( $(nproc) < 4 ? $(nproc) : 4 ))');
    expect(omniStartSh).toContain('docker run -d --name spannercg-omni --network host --cpus="${CPUS}" -v spannercg-omni:/spanner');
    expect(omniStartSh).toContain('us-docker.pkg.dev/spanner-omni/images/spanner-omni:${OMNI_TAG}');
    expect(omniStartSh).toContain('180_000');

    const omniGateCjs = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'ci', 'omni-gate.cjs'), 'utf-8');
    expect(omniGateCjs).toContain('expectedFiles.length < 19');
    expect(omniGateCjs).toContain('report.numPendingTests !== 0');
    expect(omniGateCjs).toContain('report.numTodoTests !== 0');

    const ciYml = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', 'ci.yml'), 'utf-8');
    expect(ciYml).toContain('contents: read');
    expect(ciYml).toContain('cancel-in-progress: true');
    expect(ciYml).toContain("node: ['22.16.0', 24, 26]");
    expect(ciYml).toContain('npx vitest run --coverage --maxWorkers=2 --minWorkers=1');
    expect(ciYml).toContain(`'${DEFAULT_OMNI_IMAGE_TAG}'`);
    expect(ciYml).toContain(`'2026.r5'`);
    expect(ciYml).toContain('bash scripts/ci/omni-start.sh');
    expect(ciYml).toContain('node scripts/ci/omni-gate.cjs omni-results.json deterministic-19');
    expect(ciYml).toContain('--exclude __tests__/registry-chaos-omni.test.ts');
    expect(ciYml).toContain('omni-results.json');

    const nightlyYml = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', 'nightly-omni.yml'), 'utf-8');
    expect(nightlyYml).toContain('contents: read');
    expect(nightlyYml).toContain("github.event.schedule == '0 6 * * *'");
    expect(nightlyYml).toContain("github.event.schedule == '0 8 * * 1'");
    expect(nightlyYml).toContain(`'${DEFAULT_OMNI_IMAGE_TAG}'`);
    expect(nightlyYml).toContain("node: [22, 'current']");
    expect(nightlyYml).toContain('__tests__/registry-chaos-omni.test.ts');
    expect(nightlyYml).toContain('@google-cloud/spanner@latest');
    expect(nightlyYml).toContain('bash scripts/ci/omni-start.sh');
    expect(nightlyYml).toContain('node scripts/ci/omni-gate.cjs omni-results.json deterministic-19');
  });

  it('package-lock.json contains node_modules/@vitest/coverage-v8 and zero internal airlock-proxy/uplink.goog URLs', () => {
    const lockContent = fs.readFileSync(path.join(ROOT_DIR, 'package-lock.json'), 'utf-8');
    expect(lockContent).toContain('"node_modules/@vitest/coverage-v8"');
    expect(lockContent).not.toMatch(/airlock-proxy|uplink\.goog/);
    expect(lockContent).not.toMatch(/\/-\/@/);
  });

  it('src/ and documentation files contain zero removed SPANNERCG_REGISTRY_{PROJECT,INSTANCE,ENDPOINT}, :9010, or host.docker.internal references', () => {
    const docFiles = ['README.md', 'using-spannercg.md', 'repo-management.md', 'CHANGELOG.md'];
    const violations: string[] = [];
    for (const doc of docFiles) {
      const content = fs.readFileSync(path.join(ROOT_DIR, doc), 'utf-8');
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        if (doc !== 'CHANGELOG.md' && /SPANNERCG_REGISTRY_(?:PROJECT|INSTANCE|ENDPOINT)\b|9010|SPANNER_EMULATOR_HOST/.test(line)) {
          violations.push(`${doc}:${idx + 1}: ${line.trim()}`);
        }
        if (/host\.docker\.internal/.test(line)) {
          violations.push(`${doc}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    for (const file of srcFiles) {
      const r = rel(file);
      const lines = fs.readFileSync(file, 'utf-8').split('\n');
      lines.forEach((line, idx) => {
        if (/host\.docker\.internal/.test(line)) {
          violations.push(`${r}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it('BatchWrite store files never call non-idempotent MutationGroup.insert()', () => {
    const stripComments = (src: string): string =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    const graphStoreCode = stripComments(fs.readFileSync(path.join(SRC_DIR, 'db', 'spanner-store.ts'), 'utf-8'));
    expect(graphStoreCode).not.toMatch(/\.insert\s*\(/);

    const regStoreCode = stripComments(fs.readFileSync(path.join(SRC_DIR, 'registry', 'registry-store.ts'), 'utf-8'));
    const regViolations: string[] = [];
    regStoreCode.split('\n').forEach((line, idx) => {
      // Only `this.db.table('repos').insert(` inside `ensureRepo` (which catches
      // ALREADY_EXISTS) is allowed; no MutationGroup may ever call `.insert(`.
      if (/\.insert\s*\(/.test(line) && !/this\.db\.table\(['"]repos['"]\)\.insert\(/.test(line)) {
        regViolations.push(`src/registry/registry-store.ts:${idx + 1}: ${line.trim()}`);
      }
    });
    expect(regViolations).toEqual([]);
  });
});
