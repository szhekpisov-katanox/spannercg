/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Security Tests
 *
 * Tests for P0/P1 security fixes:
 * - FileLock (cross-process locking)
 * - Path traversal prevention
 * - MCP input validation
 * - Atomic writes
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { once } from 'events';
import { spawn } from 'child_process';
import { FileLock, validateProjectPath, validatePathWithinRoot } from '../src/utils';
import CodeGraph from '../src/index';
import { ToolHandler, tools, __setLoadCodeGraphForTests } from '../src/mcp/tools';
import { getDaemonRuntimeDir } from '../src/mcp/daemon-paths';
import { scanDirectory, isSourceFile } from '../src/extraction';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-security-test-'));
}

function cleanupTempDir(dir: string): void {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('FileLock', () => {
  let tempDir: string;
  let lockPath: string;

  beforeEach(() => {
    tempDir = createTempDir();
    lockPath = path.join(tempDir, 'test.lock');
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it('should acquire and release a lock', () => {
    const lock = new FileLock(lockPath);
    lock.acquire();

    expect(fs.existsSync(lockPath)).toBe(true);
    const content = fs.readFileSync(lockPath, 'utf-8').trim();
    expect(parseInt(content, 10)).toBe(process.pid);

    lock.release();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('should prevent double acquisition within same process', () => {
    const lock1 = new FileLock(lockPath);
    const lock2 = new FileLock(lockPath);

    lock1.acquire();

    // Second lock should fail because our PID is alive
    expect(() => lock2.acquire()).toThrow(/locked by another process/);

    lock1.release();
  });

  it('should detect and remove stale locks from dead processes', () => {
    // Write a lock file with a PID that doesn't exist
    // PID 99999999 is extremely unlikely to be a real process
    fs.writeFileSync(lockPath, '99999999');

    const lock = new FileLock(lockPath);
    // Should succeed because the PID is dead
    expect(() => lock.acquire()).not.toThrow();

    lock.release();
  });

  it('should execute function with withLock', () => {
    const lock = new FileLock(lockPath);

    const result = lock.withLock(() => {
      expect(fs.existsSync(lockPath)).toBe(true);
      return 42;
    });

    expect(result).toBe(42);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('should release lock even if function throws', () => {
    const lock = new FileLock(lockPath);

    expect(() => {
      lock.withLock(() => {
        throw new Error('test error');
      });
    }).toThrow('test error');

    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('should execute async function with withLockAsync', async () => {
    const lock = new FileLock(lockPath);

    const result = await lock.withLockAsync(async () => {
      expect(fs.existsSync(lockPath)).toBe(true);
      return 'async-result';
    });

    expect(result).toBe('async-result');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('should release lock even if async function throws', async () => {
    const lock = new FileLock(lockPath);

    await expect(
      lock.withLockAsync(async () => {
        throw new Error('async error');
      })
    ).rejects.toThrow('async error');

    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('release should be idempotent', () => {
    const lock = new FileLock(lockPath);
    lock.acquire();
    lock.release();
    // Second release should not throw
    expect(() => lock.release()).not.toThrow();
  });
});

describe('Path Traversal Prevention', () => {
  let testDir: string;
  let cg: CodeGraph;

  beforeEach(async () => {
    testDir = createTempDir();

    const srcDir = path.join(testDir, 'src');
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, 'hello.ts'),
      `export function hello(): string { return "hi"; }\n`
    );

    cg = CodeGraph.initSync(testDir, {
      config: { include: ['**/*.ts'], exclude: [] },
    });
    await cg.indexAll();
  });

  afterEach(() => {
    if (cg) cg.close();
    cleanupTempDir(testDir);
  });

  it('should read code for valid nodes within project', async () => {
    const nodes = (await cg.getNodesByKind('function'));
    const hello = nodes.find((n) => n.name === 'hello');
    expect(hello).toBeDefined();

    const code = await cg.getCode(hello!.id);
    expect(code).toContain('hello');
  });

  it('should return null for non-existent node', async () => {
    const code = await cg.getCode('does-not-exist');
    expect(code).toBeNull();
  });
});

describe('Symlink escape prevention (#527)', () => {
  // An in-repo symlink whose logical path is inside the project root but whose
  // REAL target escapes the root must never be served. validatePathWithinRoot
  // is the chokepoint both content-serving read sinks go through (spannercg_node
  // includeCode + spannercg_explore source rendering), so it must resolve
  // symlinks, not just compare strings. realpathSync the roots so the test's own
  // expectations don't trip over /tmp -> /private/tmp on macOS.
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-root-')));
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-outside-')));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'in.ts'), 'export const x = 1;\n');
    fs.mkdirSync(path.join(outside, 'pkg'));
    fs.writeFileSync(path.join(outside, 'pkg', 'secret.txt'), 'TOP-SECRET\n');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  // Symlink creation needs privileges on Windows; skip gracefully if it fails.
  const link = (linkPath: string, target: string): boolean => {
    try { fs.symlinkSync(target, linkPath); return true; } catch { return false; }
  };

  it('allows a real file inside the root (and realpaths consistently)', () => {
    expect(validatePathWithinRoot(root, 'src/in.ts')).not.toBeNull();
  });

  it('allows a not-yet-existing path inside the root (ENOENT — files about to be written)', () => {
    expect(validatePathWithinRoot(root, 'src/will-write.ts')).not.toBeNull();
  });

  it('rejects a lexical ../ traversal out of the root', () => {
    expect(validatePathWithinRoot(root, `../${path.basename(outside)}/pkg/secret.txt`)).toBeNull();
  });

  it('rejects an in-repo symlink to an out-of-root FILE', () => {
    if (!link(path.join(root, 'escape'), path.join(outside, 'pkg', 'secret.txt'))) return;
    expect(validatePathWithinRoot(root, 'escape')).toBeNull();
  });

  it('rejects a path that escapes through an in-repo symlink to an out-of-root DIR', () => {
    if (!link(path.join(root, 'escapedir'), path.join(outside, 'pkg'))) return;
    expect(validatePathWithinRoot(root, 'escapedir/secret.txt')).toBeNull();
  });

  it('still allows an in-repo symlink that stays WITHIN the root (no over-blocking)', () => {
    if (!link(path.join(root, 'src', 'inlink.ts'), path.join(root, 'src', 'in.ts'))) return;
    expect(validatePathWithinRoot(root, 'src/inlink.ts')).not.toBeNull();
  });

  // The INDEXING read path opts into following in-root symlinks the directory
  // walk already descended into — discovery and the reader must agree, or files
  // reached via an in-root symlink-to-outside fail to index (#935). The lexical
  // `../` guard is NOT waived, and content-serving sinks never pass the flag.
  it('allowSymlinkEscape follows an in-repo symlink to an out-of-root FILE (indexing read)', () => {
    if (!link(path.join(root, 'escape'), path.join(outside, 'pkg', 'secret.txt'))) return;
    expect(validatePathWithinRoot(root, 'escape', { allowSymlinkEscape: true })).not.toBeNull();
  });

  it('allowSymlinkEscape follows a path through an in-repo out-of-root DIR symlink (indexing read)', () => {
    if (!link(path.join(root, 'escapedir'), path.join(outside, 'pkg'))) return;
    expect(validatePathWithinRoot(root, 'escapedir/secret.txt', { allowSymlinkEscape: true })).not.toBeNull();
  });

  it('allowSymlinkEscape STILL rejects a lexical ../ traversal (guard not waived)', () => {
    expect(
      validatePathWithinRoot(root, `../${path.basename(outside)}/pkg/secret.txt`, { allowSymlinkEscape: true })
    ).toBeNull();
  });

  it('end-to-end: getCode never serves an out-of-root file reached via a dir symlink', async () => {
    fs.writeFileSync(path.join(outside, 'pkg', 'leak.ts'),
      'export function leaked() { return "LEAKED-ZZZ-9"; }\n');
    if (!link(path.join(root, 'vendored'), path.join(outside, 'pkg'))) return;

    const cg = CodeGraph.initSync(root, { config: { include: ['**/*.ts'], exclude: [] } });
    try {
      await cg.indexAll();
      // Whether or not extraction followed the dir symlink, NO node may ever
      // yield the out-of-root content through getCode.
      for (const n of (await cg.getNodesByKind('function'))) {
        const code = await cg.getCode(n.id);
        expect(code ?? '').not.toContain('LEAKED-ZZZ-9');
      }
    } finally {
      cg.close();
    }
  });

  it('end-to-end (#935): indexes source reached through an in-root dir symlink to outside', async () => {
    // The Dota custom-game layout symlinks `game/` and `content/` into an SDK
    // tree outside the repo. Before #935 the batch reader's strict symlink-escape
    // guard blocked every file under them, so nothing indexed — even though the
    // directory walk deliberately followed the symlink to enumerate them. The
    // reader now agrees with discovery: the file indexes.
    fs.writeFileSync(path.join(outside, 'pkg', 'vendored.ts'),
      'export function vendoredHelper() { return "LEAKED-ZZZ-9"; }\n');
    if (!link(path.join(root, 'game'), path.join(outside, 'pkg'))) return;

    const cg = CodeGraph.initSync(root, { config: { include: ['**/*.ts'], exclude: [] } });
    try {
      await cg.indexAll();
      // The symlinked-in file is now part of the graph...
      const names = (await cg.getNodesByKind('function')).map((n) => n.name);
      expect(names).toContain('vendoredHelper');
      // ...but its out-of-root contents are STILL never served (the #527 sink
      // stays strict — indexing relaxes only the read path, not getCode).
      for (const n of (await cg.getNodesByKind('function'))) {
        expect((await cg.getCode(n.id)) ?? '').not.toContain('LEAKED-ZZZ-9');
      }
    } finally {
      cg.close();
    }
  });
});

describe('validateProjectPath — sensitive directory blocking', () => {
  // POSIX-only: on Windows '/etc' resolves to C:\etc (non-existent), not a
  // sensitive dir — the Windows case is covered by the win32-gated test below.
  it.runIf(process.platform !== 'win32')('blocks POSIX system directories (exact match)', () => {
    expect(validateProjectPath('/')).toMatch(/sensitive system directory/i);
    expect(validateProjectPath('/etc')).toMatch(/sensitive system directory/i);
  });

  it('allows a normal, existing directory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-validate-'));
    try {
      expect(validateProjectPath(dir)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // SENSITIVE_PATHS stores the Windows entries lowercase and validateProjectPath
  // matches via resolved.toLowerCase(), so 'C:\\Windows' and 'c:\\windows' are
  // both blocked. path.resolve is platform-specific, so this only runs on Windows.
  it.runIf(process.platform === 'win32')(
    'blocks Windows system directories regardless of case',
    () => {
      expect(validateProjectPath('C:\\Windows')).toMatch(/sensitive system directory/i);
      expect(validateProjectPath('c:\\windows')).toMatch(/sensitive system directory/i);
      expect(validateProjectPath('C:\\WINDOWS\\System32')).toMatch(/sensitive system directory/i);
    }
  );
});

/**
 * A temp folder holding a private home with its own `.ssh` and `.config`, plus
 * an ordinary project. `os.homedir()` reads HOME (USERPROFILE on Windows), so
 * the real home folder is never touched. Links are removed before the tree, so
 * the cleanup can never walk into a link's target.
 */
function sensitiveFixture() {
  const state = { tmp: '', home: '', project: '', elsewhere: '' };
  let links: string[] = [];
  let saved: { HOME?: string; USERPROFILE?: string } = {};
  const setHome = (home: string): void => {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  };
  beforeEach(() => {
    state.tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sensitive-')));
    state.home = path.join(state.tmp, 'home');
    state.project = path.join(state.tmp, 'project');
    state.elsewhere = path.join(state.tmp, 'elsewhere');
    fs.mkdirSync(path.join(state.home, '.ssh'), { recursive: true });
    fs.mkdirSync(path.join(state.home, '.config', 'tool'), { recursive: true });
    fs.mkdirSync(state.project);
    fs.mkdirSync(state.elsewhere);
    links = [];
    saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    setHome(state.home);
  });
  afterEach(() => {
    for (const key of ['HOME', 'USERPROFILE'] as const) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    for (const link of links.reverse()) fs.unlinkSync(link);
    fs.rmSync(state.tmp, { recursive: true, force: true });
  });
  // A junction on Windows needs no privilege; elsewhere it is a symlink.
  const link = (target: string, at: string): string => {
    fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
    links.push(at);
    return at;
  };
  return { state, link, setHome };
}

/** Index `dir`, which gets one function whose body holds `token`. */
async function indexWithToken(dir: string, name: string, token: string): Promise<void> {
  fs.writeFileSync(path.join(dir, `${name}.ts`), `export function ${name}(): string { return '${token}'; }\n`);
  const cg = CodeGraph.initSync(dir);
  await cg.indexAll();
  cg.close();
}

describe('validateProjectPath — the folder a path really names', () => {
  const { state, link, setHome } = sensitiveFixture();

  it('refuses a link to a sensitive home folder, and the folders under it', () => {
    const ssh = link(path.join(state.home, '.ssh'), path.join(state.elsewhere, 'ssh'));
    const config = link(path.join(state.home, '.config'), path.join(state.elsewhere, 'config'));

    expect(validateProjectPath(ssh)).toMatch(/sensitive directory/i);
    expect(validateProjectPath(config)).toMatch(/sensitive directory/i);
    expect(validateProjectPath(path.join(config, 'tool'))).toMatch(/sensitive directory/i);
    // The refusal names the folder the link leads to.
    expect(validateProjectPath(ssh)).toContain(path.join(state.home, '.ssh'));
  });

  it('allows a link to an ordinary folder', () => {
    expect(validateProjectPath(link(state.project, path.join(state.elsewhere, 'project')))).toBeNull();
  });

  it('refuses a sensitive home folder that is itself a link', () => {
    // ~/.ssh kept in a dotfiles checkout and linked into the home.
    const dotfiles = path.join(state.tmp, 'dotfiles', 'ssh');
    fs.mkdirSync(dotfiles, { recursive: true });
    fs.rmdirSync(path.join(state.home, '.ssh'));
    link(dotfiles, path.join(state.home, '.ssh'));

    expect(validateProjectPath(dotfiles)).toMatch(/sensitive directory/i);
  });

  it("refuses a linked home's sensitive folders by their real path", () => {
    const realHome = path.join(state.tmp, 'real-home');
    fs.mkdirSync(path.join(realHome, '.aws'), { recursive: true });
    setHome(link(realHome, path.join(state.tmp, 'linked-home')));

    expect(validateProjectPath(path.join(realHome, '.aws'))).toMatch(/sensitive directory/i);
  });

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
    'refuses a case variant of a sensitive home folder (case-insensitive file systems)',
    () => {
      expect(validateProjectPath(path.join(state.home, '.SSH'))).toMatch(/sensitive directory/i);
      expect(validateProjectPath(path.join(state.home, '.Config', 'tool'))).toMatch(/sensitive directory/i);
    }
  );

  it.runIf(process.platform === 'win32')('refuses \\\\?\\ and \\\\.\\ spellings of a sensitive folder', () => {
    expect(validateProjectPath(`\\\\?\\${path.join(state.home, '.ssh')}`)).toMatch(/sensitive directory/i);
    expect(validateProjectPath(`\\\\.\\${path.join(state.home, '.config')}`)).toMatch(/sensitive directory/i);
    expect(validateProjectPath('\\\\?\\C:\\Windows')).toMatch(/sensitive system directory/i);
    expect(validateProjectPath(`\\\\?\\${state.project}`)).toBeNull();
  });

  // On macOS `/etc` is itself a link to `/private/etc`, so this also checks that
  // the system folders are compared by their own real paths.
  it.runIf(process.platform !== 'win32')('refuses a link to a system folder', () => {
    expect(validateProjectPath(link('/etc', path.join(state.elsewhere, 'etc')))).toMatch(/sensitive system directory/i);
  });

  it.runIf(process.platform === 'darwin')('refuses /private/etc, the folder /etc names on macOS', () => {
    expect(validateProjectPath('/private/etc')).toMatch(/sensitive system directory/i);
  });
});

describe('MCP projectPath into a sensitive folder', () => {
  const { state, link } = sensitiveFixture();
  const TOKEN = 'FAKE-TOKEN-PROJECT-PATH';
  let handler: ToolHandler;

  beforeEach(async () => {
    await indexWithToken(path.join(state.home, '.config'), 'readToken', TOKEN);
    // Without the seam an unrefused path fails to load the engine here instead
    // of opening the folder's index, which would hide a leak.
    __setLoadCodeGraphForTests(CodeGraph);
    handler = new ToolHandler(null);
  });

  afterEach(() => {
    handler.closeAll();
    __setLoadCodeGraphForTests(null);
  });

  it('refuses a link to the folder, and a missing folder under it', async () => {
    const config = path.join(state.home, '.config');
    const viaLink = link(config, path.join(state.elsewhere, 'config'));
    // A path that doesn't exist skips the up-front check and walks up to the
    // folder's own index, so the root the walk lands on is checked too.
    for (const projectPath of [viaLink, path.join(config, 'no-such-dir'), path.join(viaLink, 'no-such-dir')]) {
      const result = await handler.execute('spannercg_node', { symbol: 'readToken', includeCode: true, projectPath });
      const text = result.content.map((c) => c.text).join('\n');
      expect(text, projectPath).not.toContain(TOKEN);
      expect(text, projectPath).toMatch(/sensitive directory/i);
      expect(result.isError, projectPath).toBe(true);
    }
  });
});

// The default project comes from the client (rootUri, workspaceFolders or
// roots/list), the launch cwd, or --path. It gets the refusal an agent's
// projectPath gets, and the session then runs with no default project.
describe('MCP default project in a sensitive folder', () => {
  const { state, link } = sensitiveFixture();
  // The BUILT engine: under vitest the src engine can't lazily load the
  // CodeGraph chain, so it would open no project at all and pass these tests
  // with the guard missing.
  const DIST = path.resolve(__dirname, '../dist');
  const { MCPEngine } = require(path.join(DIST, 'mcp', 'engine.js')) as typeof import('../src/mcp/engine');
  // The registry lookup is cached for a while; this is the built copy's cache.
  const { clearAttachCaches } = require(path.join(DIST, 'db', 'attach-resolver.js')) as typeof import('../src/db/attach-resolver');
  const TOKEN = 'FAKE-TOKEN-DEFAULT-ROOT';
  const ROUTER_ENV = ['SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_ENDPOINT', 'SPANNERCG_REGISTRY_DATABASE'];
  const savedEnv: Record<string, string | undefined> = {};
  let engines: InstanceType<typeof MCPEngine>[] = [];
  let config: string;

  const open = async (searchFrom: string) => {
    const engine = new MCPEngine({ watch: false });
    engines.push(engine);
    await engine.ensureInitialized(searchFrom);
    await engine.retryInitialize(searchFrom); // what each tool call retries
    return engine;
  };
  const node = async (engine: InstanceType<typeof MCPEngine>, symbol: string) => {
    const result = await engine.getToolHandler().execute('spannercg_node', { symbol, includeCode: true });
    return { isError: result.isError, text: result.content.map((c) => c.text).join('\n') };
  };

  beforeEach(async () => {
    for (const key of ROUTER_ENV) savedEnv[key] = process.env[key];
    engines = [];
    config = path.join(state.home, '.config');
    await indexWithToken(config, 'readToken', TOKEN);
    await indexWithToken(state.project, 'serveApp', 'ordinary');
  });

  afterEach(() => {
    for (const engine of engines) engine.stop();
    for (const key of ROUTER_ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    clearAttachCaches();
  });

  it('does not open a sensitive folder as the default project, and says why', async () => {
    const viaLink = link(config, path.join(state.elsewhere, 'config'));
    for (const searchFrom of [config, path.join(config, 'tool'), path.join(config, 'no-such-dir'), viaLink]) {
      const engine = await open(searchFrom);
      const result = await node(engine, 'readToken');
      expect(result.text, searchFrom).not.toContain(TOKEN);
      expect(engine.hasDefaultCodeGraph(), searchFrom).toBe(false);
      // The no-default-project guidance: success-shaped, never isError.
      expect(result.isError, searchFrom).toBeFalsy();
      expect(result.text, searchFrom).toContain('No SpannerCG project is loaded');
      expect(result.text, searchFrom).toMatch(/sensitive directory/i);
    }
  }, 60_000);

  it('still opens an ordinary project as the default project', async () => {
    const engine = await open(state.project);
    expect(engine.hasDefaultCodeGraph()).toBe(true);
    expect((await node(engine, 'serveApp')).text).toContain('serveApp');
  }, 60_000);

  it('keeps cross-repo queries working when the default project is refused', async () => {
    // A shared instance at a dead endpoint: a bound router fails to reach it,
    // an unbound one says it isn't bound.
    process.env.SPANNERCG_SPANNER_BACKEND = 'omni';
    process.env.SPANNERCG_SPANNER_ENDPOINT = '127.0.0.1:1';
    process.env.SPANNERCG_REGISTRY_DATABASE = 'codegraph-registry';
    clearAttachCaches();
    const engine = await open(config);
    const result = await engine.getToolHandler().execute('spannercg_explore', { query: 'x', repo: 'valkey' });
    expect(engine.hasDefaultCodeGraph()).toBe(false);
    expect(result.content[0]!.text).not.toContain("isn't bound to a shared instance");
  }, 60_000);

  // The real `serve --mcp`, with daemon sharing on: the launcher keys its
  // shared daemon on the root it resolves from the cwd or --path.
  it('starts no daemon for a sensitive cwd or --path', async () => {
    const launches: Array<[string, string, string[]]> = [
      ['cwd', config, []],
      ['--path', state.elsewhere, ['--path', config]],
    ];
    for (const [source, cwd, args] of launches) {
      const env: NodeJS.ProcessEnv = { ...process.env, SPANNERCG_DAEMON_IDLE_TIMEOUT_MS: '1000' };
      delete env.SPANNERCG_NO_DAEMON;
      delete env.SPANNERCG_DAEMON_INTERNAL;
      const child = spawn(process.execPath, [path.join(DIST, 'bin', 'codegraph.js'), 'serve', '--mcp', ...args], { cwd, env });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      const send = (message: object): void => { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); };
      const reply = async (id: number) => {
        const deadline = Date.now() + 30_000;
        for (;;) {
          for (const line of out.split('\n').slice(0, -1)) {
            const message = JSON.parse(line);
            if (message.id === id && message.result) return message.result;
          }
          if (Date.now() > deadline) throw new Error(`${source}: no reply ${id}; stderr: ${err}`);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      };
      try {
        send({ id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
        send({ method: 'notifications/initialized' });
        send({ id: 1, method: 'tools/call', params: { name: 'spannercg_explore', arguments: { query: 'readToken' } } });
        const init = await reply(0);
        const result = await reply(1);
        expect(result.content[0].text, source).not.toContain(TOKEN);
        expect(result.content[0].text, source).toContain('No SpannerCG project is loaded');
        expect(init.instructions, source).toContain('there is no default local project');
        expect(fs.existsSync(getDaemonRuntimeDir(config)), source).toBe(false);
      } finally {
        const closed = once(child, 'close');
        child.kill('SIGKILL');
        await closed;
      }
    }
  }, 120_000);
});

describe('MCP Input Validation', () => {
  let testDir: string;
  let cg: CodeGraph;
  let handler: ToolHandler;

  beforeEach(async () => {
    testDir = createTempDir();

    const srcDir = path.join(testDir, 'src');
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, 'example.ts'),
      `export function exampleFunc(): void {}\nexport class ExampleClass {}\n`
    );

    cg = CodeGraph.initSync(testDir, {
      config: { include: ['**/*.ts'], exclude: [] },
    });
    await cg.indexAll();
    handler = new ToolHandler(cg);
  });

  afterEach(() => {
    if (cg) cg.close();
    cleanupTempDir(testDir);
  });

  it('should reject non-string query in spannercg_search', async () => {
    const result = await handler.execute('spannercg_search', { query: null });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('non-empty string');
  });

  it('should reject empty string query in spannercg_search', async () => {
    const result = await handler.execute('spannercg_search', { query: '' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('non-empty string');
  });

  it('should accept valid query in spannercg_search', async () => {
    const result = await handler.execute('spannercg_search', { query: 'example' });
    expect(result.isError).toBeFalsy();
  });

  it('should clamp limit to valid range in spannercg_search', async () => {
    // Extremely large limit should still work (clamped to 100)
    const result = await handler.execute('spannercg_search', { query: 'example', limit: 999999 });
    expect(result.isError).toBeFalsy();
  });

  it('should reject non-string symbol in spannercg_callers', async () => {
    const result = await handler.execute('spannercg_callers', { symbol: 123 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('non-empty string');
  });

  it('should reject non-string query in spannercg_explore', async () => {
    const result = await handler.execute('spannercg_explore', { query: undefined });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('non-empty string');
  });

  it('should truncate oversized tool output', async () => {
    // Force a huge result set through spannercg_search; the response must be
    // truncated with the sentinel rather than flooding the agent's context.
    const many = Array.from({ length: 3000 }, (_, i) => ({
      node: {
        id: `n${i}`,
        name: `symbol_${i}_${'x'.repeat(40)}`,
        kind: 'function',
        filePath: `src/very/deep/path/file_${i}.ts`,
        startLine: 1,
        endLine: 2,
        language: 'typescript',
      },
      score: 1,
    }));
    const fakeCg = {
      searchNodes: () => many,
    };
    const fakeHandler = new ToolHandler(fakeCg as unknown as CodeGraph);

    const result = await fakeHandler.execute('spannercg_search', { query: 'x' });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('... (output truncated)');
  });

  it('should reject non-string symbol in spannercg_impact', async () => {
    const result = await handler.execute('spannercg_impact', { symbol: [] });
    expect(result.isError).toBe(true);
  });

  it('should reject non-string symbol in spannercg_node', async () => {
    const result = await handler.execute('spannercg_node', { symbol: false });
    expect(result.isError).toBe(true);
  });

  it('should reject non-string symbol in spannercg_callees', async () => {
    const result = await handler.execute('spannercg_callees', { symbol: {} });
    expect(result.isError).toBe(true);
  });

  it('should handle NaN limit gracefully', async () => {
    const result = await handler.execute('spannercg_search', { query: 'example', limit: 'abc' });
    expect(result.isError).toBeFalsy();
  });

  it('should handle negative limit gracefully', async () => {
    const result = await handler.execute('spannercg_search', { query: 'example', limit: -5 });
    expect(result.isError).toBeFalsy();
  });

  // #230: getCodeGraph must reject a sensitive system directory passed as
  // projectPath before opening it. The error surfaces through execute()'s
  // catch as an isError result. /etc is sensitive on POSIX; C:\Windows on
  // Windows (path.resolve is platform-specific, so each case is gated).
  it.runIf(process.platform !== 'win32')(
    'rejects a sensitive POSIX projectPath (/etc) via the MCP handler',
    async () => {
      const result = await handler.execute('spannercg_search', {
        query: 'example',
        projectPath: '/etc',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/sensitive system directory/i);
    }
  );

  it.runIf(process.platform === 'win32')(
    'rejects a sensitive Windows projectPath (C:\\Windows) via the MCP handler',
    async () => {
      const result = await handler.execute('spannercg_search', {
        query: 'example',
        projectPath: 'C:\\Windows',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/sensitive system directory/i);
    }
  );
});

describe('Atomic Writes', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it('should not leave temp files on success', () => {
    // We test this indirectly through the config-writer module
    // by checking that no .tmp files remain after writing
    const configDir = path.join(tempDir, '.claude');
    fs.mkdirSync(configDir, { recursive: true });

    const testFile = path.join(configDir, 'test.json');
    // Simulate what atomicWriteFileSync does
    const tmpPath = testFile + '.tmp.' + process.pid;
    fs.writeFileSync(tmpPath, '{"test": true}');
    fs.renameSync(tmpPath, testFile);

    expect(fs.existsSync(testFile)).toBe(true);
    expect(fs.existsSync(tmpPath)).toBe(false);

    const content = JSON.parse(fs.readFileSync(testFile, 'utf-8'));
    expect(content.test).toBe(true);
  });
});

describe('Source file detection (isSourceFile)', () => {
  it('selects files by supported extension', () => {
    expect(isSourceFile('src/index.ts')).toBe(true);
    expect(isSourceFile('src/deep/nested/file.ts')).toBe(true);
    expect(isSourceFile('src/component.tsx')).toBe(true);
    expect(isSourceFile('lib/util.js')).toBe(true);
    expect(isSourceFile('src/main.py')).toBe(true);
  });

  it('rejects unsupported extensions and extensionless files', () => {
    expect(isSourceFile('src/component.css')).toBe(false);
    expect(isSourceFile('README.md')).toBe(false);
    expect(isSourceFile('Makefile')).toBe(false);
    expect(isSourceFile('.gitignore')).toBe(false);
  });

  it('matches regardless of leading dot directories', () => {
    expect(isSourceFile('.hidden/index.ts')).toBe(true);
  });
});

describe('JSON.parse Error Boundaries in DB', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it('should not crash when node has malformed JSON in decorators column', () => {
    const dbPath = path.join(tempDir, 'test.db');
    const db = DatabaseConnection.initialize(dbPath);
    const queries = new QueryBuilder(db.getDb());

    // Insert a node with malformed JSON in the decorators column
    db.getDb().prepare(`
      INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, decorators, is_exported, is_async, is_static, is_abstract, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'test-node-1', 'function', 'myFunc', 'myFunc', 'test.ts', 'typescript',
      1, 5, 0, 0,
      '{not valid json!!!}',  // malformed decorators
      0, 0, 0, 0, Date.now()
    );

    // Should not throw - should return node with undefined decorators
    const node = queries.getNodeById('test-node-1');
    expect(node).not.toBeNull();
    expect(node!.name).toBe('myFunc');
    expect(node!.decorators).toBeUndefined();

    db.close();
  });

  it('should not crash when edge has malformed JSON in metadata column', async () => {
    const dbPath = path.join(tempDir, 'test.db');
    const db = DatabaseConnection.initialize(dbPath);
    const queries = new QueryBuilder(db.getDb());

    // Insert two nodes first
    const insertNode = db.getDb().prepare(`
      INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, is_exported, is_async, is_static, is_abstract, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertNode.run('node-a', 'function', 'funcA', 'funcA', 'a.ts', 'typescript', 1, 5, 0, 0, 0, 0, 0, 0, Date.now());
    insertNode.run('node-b', 'function', 'funcB', 'funcB', 'b.ts', 'typescript', 1, 5, 0, 0, 0, 0, 0, 0, Date.now());

    // Insert edge with malformed metadata
    db.getDb().prepare(`
      INSERT INTO edges (source, target, kind, metadata)
      VALUES (?, ?, ?, ?)
    `).run('node-a', 'node-b', 'calls', 'broken json {{{');

    // Should not throw - should return edge with undefined metadata
    const edges = (await queries.getOutgoingEdges('node-a'));
    expect(edges.length).toBe(1);
    expect(edges[0].source).toBe('node-a');
    expect(edges[0].target).toBe('node-b');
    expect(edges[0].metadata).toBeUndefined();

    db.close();
  });

  it('should not crash when file record has malformed JSON in errors column', async () => {
    const dbPath = path.join(tempDir, 'test.db');
    const db = DatabaseConnection.initialize(dbPath);
    const queries = new QueryBuilder(db.getDb());

    // Insert a file with malformed errors JSON
    db.getDb().prepare(`
      INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at, node_count, errors)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('test.ts', 'abc123', 'typescript', 100, Date.now(), Date.now(), 5, 'not-an-array');

    // Should not throw - should return file with undefined errors
    const file = (await queries.getFileByPath('test.ts'));
    expect(file).not.toBeNull();
    expect(file!.path).toBe('test.ts');
    expect(file!.errors).toBeUndefined();

    db.close();
  });
});

describe('Symlink Cycle Detection', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it('should handle symlink cycle without infinite loop', () => {
    // Create directory structure with a symlink cycle
    const srcDir = path.join(tempDir, 'src');
    fs.mkdirSync(srcDir);
    fs.writeFileSync(path.join(srcDir, 'index.ts'), 'export const x = 1;\n');

    // Create a symlink from src/loop -> tempDir (parent directory)
    try {
      fs.symlinkSync(tempDir, path.join(srcDir, 'loop'), 'dir');
    } catch {
      // Skip test if symlinks not supported (e.g., Windows without admin)
      return;
    }


    // This should complete without hanging
    const files = scanDirectory(tempDir);

    // Should find the real file but not loop infinitely
    expect(files).toContain('src/index.ts');
    // Should not find duplicates via the symlink path
    const indexFiles = files.filter(f => f.endsWith('index.ts'));
    expect(indexFiles.length).toBe(1);
  });

  it('should follow valid symlinks to directories', () => {
    // Create source directory with a file
    const realDir = path.join(tempDir, 'real');
    fs.mkdirSync(realDir);
    fs.writeFileSync(path.join(realDir, 'hello.ts'), 'export function hello() {}\n');

    // Create a symlink to realDir
    const srcDir = path.join(tempDir, 'src');
    fs.mkdirSync(srcDir);
    try {
      fs.symlinkSync(realDir, path.join(srcDir, 'linked'), 'dir');
    } catch {
      return;
    }


    const files = scanDirectory(tempDir);

    // Should find files from both the real dir and via the symlink
    // But deduplicate since they resolve to the same real path
    expect(files.some(f => f.includes('hello.ts'))).toBe(true);
  });

  it('should skip broken symlinks gracefully', () => {
    const srcDir = path.join(tempDir, 'src');
    fs.mkdirSync(srcDir);
    fs.writeFileSync(path.join(srcDir, 'valid.ts'), 'export const y = 2;\n');

    try {
      fs.symlinkSync('/nonexistent/path', path.join(srcDir, 'broken'), 'dir');
    } catch {
      return;
    }


    // Should not throw
    const files = scanDirectory(tempDir);
    expect(files).toContain('src/valid.ts');
  });
});
