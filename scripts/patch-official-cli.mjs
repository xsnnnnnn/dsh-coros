#!/usr/bin/env node
/**
 * Patch the **official** COROS gateway CLI so it cannot corrupt the token chain
 * when it runs next to this bridge.
 *
 * Why this exists
 * ---------------
 * COROS rotates the refresh_token on every refresh. The official MCP package
 * ships `coros-gateway-cli.mjs` (~/.coros-mcp/) with no cross-process lock: if it
 * refreshes while the DSH bridge is refreshing with the same refresh_token, the
 * server answers `invalid_grant: "Duplicate grant rejected"` and *invalidates the
 * whole credential chain* — the plugin then disconnects and a brand-new browser
 * login is required.
 *
 * The bridge itself already serialises refreshes through `<token.json>.lock`
 * (see lib/config.mjs). This script makes the official CLI use the *same* lock
 * file with the same protocol, and re-reads the token inside the lock so a token
 * that another process already rotated is reused instead of replayed.
 *
 * Usage
 * -----
 *   node scripts/patch-official-cli.mjs                 # patch the default location
 *   node scripts/patch-official-cli.mjs --check         # report status only
 *   node scripts/patch-official-cli.mjs --revert        # restore the newest backup
 *   node scripts/patch-official-cli.mjs <path-to-cli>   # explicit path
 *
 * The script is idempotent: running it twice changes nothing. It always writes a
 * timestamped backup next to the target and rolls back if `node --check` fails.
 */

import { existsSync, readFileSync, writeFileSync, copyFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

const MARKER = 'withTokenLock';
const DEFAULT_CLI = path.join(homedir(), '.coros-mcp', 'coros-gateway-cli.mjs');

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const positional = argv.filter((a) => !a.startsWith('--'));
const cliPath = positional[0] || DEFAULT_CLI;

function log(message) {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

if (!existsSync(cliPath)) {
  fail(
    [
      `official COROS CLI not found: ${cliPath}`,
      '',
      'This script only hardens the official CLI; it is optional for running the bridge.',
      'Install the official COROS MCP package first (it creates ~/.coros-mcp/),',
      'or pass the CLI path explicitly: node scripts/patch-official-cli.mjs <path>',
    ].join('\n')
  );
}

const current = readFileSync(cliPath, 'utf8');
const patched = current.includes(MARKER);

if (flags.has('--check')) {
  log(`target : ${cliPath}`);
  log(`status : ${patched ? 'patched (token lock present)' : 'NOT patched'}`);
  process.exit(patched ? 0 : 2);
}

const backups = () =>
  readdirSync(path.dirname(cliPath))
    .filter((name) => name.startsWith(`${path.basename(cliPath)}.bak-`))
    .sort();

if (flags.has('--revert')) {
  const list = backups();
  if (!list.length) fail(`no backup found next to ${cliPath}`);
  const newest = path.join(path.dirname(cliPath), list[list.length - 1]);
  copyFileSync(newest, cliPath);
  log(`reverted: ${cliPath}`);
  log(`from    : ${newest}`);
  process.exit(0);
}

if (patched) {
  log(`already patched, nothing to do: ${cliPath}`);
  process.exit(0);
}

const backupPath = `${cliPath}.bak-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
copyFileSync(cliPath, backupPath);
log(`backup  : ${backupPath}`);

let src = current;
const applied = [];

function patch(name, oldText, newText) {
  const hits = src.split(oldText).length - 1;
  if (hits !== 1) {
    throw new Error(`patch "${name}" matched ${hits} times (expected exactly 1) — the official CLI changed?`);
  }
  src = src.replace(oldText, newText);
  applied.push(name);
}

const LOCK_HELPER = `const TOKEN_LOCK_TIMEOUT_MS = 30000;
const TOKEN_LOCK_STALE_MS = 60000;

/**
 * Cross-process advisory lock around a token file (same protocol as
 * dsh-coros-mcp/lib/config.mjs). COROS rotates the refresh_token on every
 * refresh, so two processes refreshing with the same one make the server answer
 * invalid_grant and invalidate the whole chain.
 */
async function withTokenLock(tokenFile, fn) {
    const lockFile = \`\${tokenFile}.lock\`;
    mkdirSync(path.dirname(tokenFile), { recursive: true });
    const deadline = Date.now() + TOKEN_LOCK_TIMEOUT_MS;
    for (;;) {
        try {
            writeFileSync(lockFile, \`\${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\\n\`, {
                encoding: "utf8",
                flag: "wx",
                mode: 0o600,
            });
            break;
        }
        catch (error) {
            if (error?.code !== "EEXIST")
                throw error;
            try {
                if (Date.now() - statSync(lockFile).mtimeMs > TOKEN_LOCK_STALE_MS) {
                    unlinkSync(lockFile);
                    continue;
                }
            }
            catch {
                continue;
            }
            if (Date.now() >= deadline) {
                throw new AuthFlowError(\`timed out waiting for the token lock \${lockFile}; remove it if no other COROS process is running\`);
            }
            await new Promise((resolve) => setTimeout(resolve, 60 + Math.floor(Math.random() * 120)));
        }
    }
    try {
        return await fn();
    }
    finally {
        try {
            unlinkSync(lockFile);
        }
        catch {
            /* lock already gone */
        }
    }
}
class JsonStore {
    filePath;`;

try {
  patch(
    'import statSync',
    'import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, chmodSync } from "node:fs";',
    'import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, chmodSync, statSync } from "node:fs";'
  );

  patch('insert lock helper', 'class JsonStore {\n    filePath;', LOCK_HELPER);

  patch(
    'serialise ensureToken',
    `    async ensureToken() {
        const cached = this.tokenStore.load();
        if (!cached) {
            throw new AuthFlowError("no local token cache found, run login first");
        }
        if (!isExpired(cached)) {
            return cached;
        }
        const refreshed = await this.refresh(cached);
        this.tokenStore.save(refreshed);
        return refreshed;
    }`,
    `    async ensureToken() {
        const cached = this.tokenStore.load();
        if (!cached) {
            throw new AuthFlowError("no local token cache found, run login first");
        }
        if (!isExpired(cached)) {
            return cached;
        }
        // Serialise through \`<token.json>.lock\` and re-read inside the lock: another
        // process may have rotated the refresh_token while we waited, and replaying
        // the stale one yields invalid_grant "Duplicate grant rejected".
        return await withTokenLock(this.tokenStore.filePath, async () => {
            const current = this.tokenStore.load();
            if (!current) {
                throw new AuthFlowError("no local token cache found, run login first");
            }
            if (!isExpired(current)) {
                return current;
            }
            const refreshed = await this.refresh(current);
            this.tokenStore.save(refreshed);
            return refreshed;
        });
    }`
  );

  patch(
    'keep token on refresh failure',
    `        if (response.status !== 200) {
            this.tokenStore.clear();
            throw new AuthFlowError(\`token refresh failed: \${sanitizePayload(payload)}\`);
        }`,
    `        if (response.status !== 200) {
            // Do NOT clear the cache here: a transient failure (or a lost race) must not
            // destroy a still-refreshable credential and force a full re-login.
            throw new AuthFlowError(\`token refresh failed: \${sanitizePayload(payload)}\`);
        }`
  );
} catch (error) {
  fail(`${error.message}\nno changes written; backup kept at ${backupPath}`);
}

writeFileSync(cliPath, src, 'utf8');
log(`patched : ${applied.join(' | ')}`);

let verify = { ok: true, skipped: false, note: '' };
try {
  const check = spawnSync(process.execPath, ['--check', cliPath], { encoding: 'utf8' });
  if (check.error) {
    // Some sandboxes forbid spawning a child with piped stdio (EPERM). That is an
    // environment restriction, not a bad patch — keep the result and say so.
    verify = { ok: true, skipped: true, note: check.error.message };
  } else if (check.status !== 0) {
    verify = { ok: false, skipped: false, note: check.stderr || `node --check exited ${check.status}` };
  }
} catch (error) {
  verify = { ok: true, skipped: true, note: error.message };
}

if (!verify.ok) {
  copyFileSync(backupPath, cliPath);
  fail(`node --check failed, rolled back to the backup:\n${verify.note}`);
}
if (verify.skipped) {
  log(`verify  : skipped (${verify.note})`);
  log('          run "node --check <cli>" yourself if you want a hard syntax check');
} else {
  log('verify  : node --check OK');
}
log('');
log('Done. The official CLI now shares <token.json>.lock with the bridge.');
log('Reminder: re-run this after reinstalling/upgrading the official COROS package.');
