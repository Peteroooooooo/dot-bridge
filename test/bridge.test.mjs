import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseCookieInput,
  mergeSetCookies,
  decodeJwtPayload,
  loadAuthStore,
  listAccounts,
  addAccount,
  useAccount,
  removeAccount,
  getAuthStatus,
  refreshSession,
} from '../src/auth.mjs';
import {
  selectAccountsForTasks,
  markCooldown,
  clearCooldown,
} from '../src/pool.mjs';
import {
  getBridgePaths,
  getBatchPaths,
  readReceiptWithRetry,
  wrapRelayPrompt,
  buildDispatchPrompt,
  buildBatchDispatchPrompt,
  waitForTask,
  validateDisjointWriteScopes,
  dispatchBatch,
  retryBatch,
  watchBatch,
  TERMINAL_RE,
  REFUSAL_RE,
  MAX_DOT_SUBAGENTS_PER_WAVE,
  DEFAULT_MODEL_HINT,
} from '../src/bridge.mjs';
import { truncateUtf8, formatCompactJsonLine } from '../src/cli.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', 'src', 'cli.mjs');

function makeUnsignedJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.`;
}

function makeFutureJwt(accountId, email = 'dev@example.com') {
  const exp = Math.floor(Date.now() / 1000) + 86400;
  return makeUnsignedJwt({
    sub: `user-${accountId}`,
    exp,
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
    },
    'https://api.openai.com/profile': {
      email,
    },
  });
}

describe('parseCookieInput', () => {
  it('parses Cookie-Editor JSON array format', () => {
    const raw = JSON.stringify([
      { name: '__Secure-next-auth.session-token', value: 'sess_abc123' },
      { name: '_account', value: 'acct_editor_01' },
      { name: 'oai-did', value: 'device_xyz' },
    ]);
    const res = parseCookieInput(raw);
    assert.equal(
      res.cookieHeader,
      '__Secure-next-auth.session-token=sess_abc123; _account=acct_editor_01; oai-did=device_xyz',
    );
    assert.equal(res.accountIdFromCookie, 'acct_editor_01');
    assert.equal(res.accessToken, null);
  });

  it('parses raw cookie header string', () => {
    const raw = 'Cookie: foo=bar; _account=acct_raw_02; baz=qux\n';
    const res = parseCookieInput(raw);
    assert.equal(res.cookieHeader, 'foo=bar; _account=acct_raw_02; baz=qux');
    assert.equal(res.accountIdFromCookie, 'acct_raw_02');
    assert.equal(res.accessToken, null);
  });

  it('parses JSON object format with cookies map and accessToken', () => {
    const raw = JSON.stringify({
      cookies: {
        _account: 'acct_obj_03',
        session: 'tok_999',
      },
      accessToken: 'eyJ.payload.sig',
    });
    const res = parseCookieInput(raw);
    assert.equal(res.cookieHeader, '_account=acct_obj_03; session=tok_999');
    assert.equal(res.accountIdFromCookie, 'acct_obj_03');
    assert.equal(res.accessToken, 'eyJ.payload.sig');
  });

  it('parses object format with cookieHeader and explicit accountId fallback', () => {
    const res = parseCookieInput({
      cookieHeader: 'a=1; b=2',
      accountId: 'acct_explicit_04',
      accessToken: 'tok_explicit',
    });
    assert.equal(res.cookieHeader, 'a=1; b=2');
    assert.equal(res.accountIdFromCookie, 'acct_explicit_04');
    assert.equal(res.accessToken, 'tok_explicit');
  });
});

describe('decodeJwtPayload', () => {
  it('decodes synthetic unsigned JWT with OpenAI auth and profile claims', () => {
    const exp = 1893456000;
    const jwt = makeUnsignedJwt({
      sub: 'user-123',
      exp,
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-jwt-999',
      },
      'https://api.openai.com/profile': {
        email: 'dev@example.com',
      },
    });

    const payload = decodeJwtPayload(jwt);
    assert.ok(payload);
    assert.equal(payload.sub, 'user-123');
    assert.equal(payload.exp, exp);
    assert.equal(payload.chatgpt_account_id, 'acct-jwt-999');
    assert.equal(payload.email, 'dev@example.com');
  });

  it('returns null for malformed or empty input', () => {
    assert.equal(decodeJwtPayload(null), null);
    assert.equal(decodeJwtPayload('not-a-jwt'), null);
    assert.equal(decodeJwtPayload('a.!!!invalid!!!.c'), null);
  });
});

describe('multi-account auth store & legacy migration', () => {
  it('transparently reads legacy single-account auth.json as "default" and persists v2 on update', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-auth-legacy-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      const legacyToken = makeFutureJwt('acct-legacy-01');
      await fsp.writeFile(
        authFile,
        JSON.stringify({
          cookieHeader: '_account=acct-legacy-01; sess=secret_cookie',
          accessToken: legacyToken,
          accountId: 'acct-legacy-01',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
        'utf8',
      );

      const store = loadAuthStore({ authFile });
      assert.equal(store.version, 2);
      assert.equal(store.defaultAccount, 'default');
      assert.equal(store.accounts.default.accountId, 'acct-legacy-01');
      assert.equal(store.accounts.default.maxConcurrency, 5);

      const status = getAuthStatus({ authFile });
      assert.equal(status.name, 'default');
      assert.equal(status.configured, true);
      assert.equal(status.isExpired, false);
      assert.equal(status.isDefault, true);
      assert.equal('accessToken' in status, false);
      assert.equal('cookies' in status, false);

      // Adding a second account persists the v2 schema cleanly
      const token2 = makeFutureJwt('acct-worker-02');
      await addAccount(
        { name: 'worker2', token: token2, roomId: 'room-w2', maxConcurrency: 3 },
        { authFile },
      );
      const rawPersisted = JSON.parse(await fsp.readFile(authFile, 'utf8'));
      assert.equal(rawPersisted.version, 2);
      assert.equal(rawPersisted.defaultAccount, 'default');
      assert.ok(rawPersisted.accounts.default);
      assert.ok(rawPersisted.accounts.worker2);
      assert.equal(rawPersisted.accounts.worker2.roomId, 'room-w2');
      assert.equal(rawPersisted.accounts.worker2.maxConcurrency, 3);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports pool CRUD (add, list, use, remove) with secret redaction', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-auth-crud-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      const t1 = makeFutureJwt('acct-alpha');
      const t2 = makeFutureJwt('acct-beta');

      const added1 = await addAccount(
        { name: 'alpha', token: t1, roomId: 'room-a', maxConcurrency: 4 },
        { authFile },
      );
      assert.equal(added1.name, 'alpha');
      assert.equal(added1.isDefault, true);
      assert.equal(added1.roomId, 'room-a');
      assert.equal('accessToken' in added1, false);

      await addAccount(
        { name: 'beta', token: t2, roomId: 'room-b', maxConcurrency: 6 },
        { authFile },
      );

      let list = listAccounts({ authFile });
      assert.equal(list.length, 2);
      for (const item of list) {
        assert.equal('accessToken' in item, false);
        assert.equal('cookies' in item, false);
        assert.equal('cookieHeader' in item, false);
      }

      const switched = useAccount('beta', { authFile });
      assert.equal(switched.name, 'beta');
      assert.equal(switched.isDefault, true);

      const removed = removeAccount('beta', { authFile });
      assert.equal(removed.removed, 'beta');
      assert.equal(removed.defaultAccount, 'alpha');

      list = listAccounts({ authFile });
      assert.equal(list.length, 1);
      assert.equal(list[0].name, 'alpha');
      assert.equal(list[0].isDefault, true);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('pool scheduler (Least-In-Flight & cooldown failover)', () => {
  it('assigns tasks by lowest inFlight/maxConcurrency ratio, tie-breaking by lowest inFlight', () => {
    clearCooldown();
    const now = Date.now();
    const accounts = [
      { name: 'acc1', isExpired: false, cooldownUntil: null, inFlight: 2, maxConcurrency: 4 }, // ratio 0.5
      { name: 'acc2', isExpired: false, cooldownUntil: null, inFlight: 1, maxConcurrency: 2 }, // ratio 0.5, lower inFlight!
      { name: 'acc3', isExpired: true, cooldownUntil: null, inFlight: 0, maxConcurrency: 5 }, // expired
      {
        name: 'acc4',
        isExpired: false,
        cooldownUntil: new Date(now + 60000).toISOString(),
        inFlight: 0,
        maxConcurrency: 5,
      }, // cooled down
    ];
    const tasks = [{ task_id: 't1' }, { task_id: 't2' }, { task_id: 't3' }];

    const assigned = selectAccountsForTasks(tasks, accounts, { now });
    assert.equal(assigned.has('acc3'), false);
    assert.equal(assigned.has('acc4'), false);
    // t1 -> acc2 (tie at 0.5, acc2 has inFlight=1 < 2 -> becomes 2/2=1.0)
    // t2 -> acc1 (0.5 < 1.0 -> becomes 3/4=0.75)
    // t3 -> acc1 (0.75 < 1.0 -> becomes 4/4=1.0)
    assert.deepEqual(
      assigned.get('acc2').map((t) => t.task_id),
      ['t1'],
    );
    assert.deepEqual(
      assigned.get('acc1').map((t) => t.task_id),
      ['t2', 't3'],
    );
  });

  it('marks cooldown on 429 and fails over tasks to healthy accounts during dispatchBatch', async () => {
    clearCooldown();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-failover-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'a1', token: makeFutureJwt('acct-1'), roomId: 'room-1', maxConcurrency: 5 },
        { authFile },
      );
      await addAccount(
        { name: 'a2', token: makeFutureJwt('acct-2'), roomId: 'room-2', maxConcurrency: 5 },
        { authFile },
      );

      const sentCalls = [];
      const sendFn = async (roomId, _text, opts) => {
        sentCalls.push({ roomId, account: opts.account });
        if (opts.account === 'a1') {
          const err = new Error('Rate limited');
          err.status = 429;
          err.code = 'RATE_LIMITED';
          err.retryAfterMs = 120000;
          throw err;
        }
        return { id: `msg-${sentCalls.length}`, created_at: new Date().toISOString() };
      };

      const res = await dispatchBatch({
        spec: {
          batch_id: 'failover-01',
          tasks: [
            { task_id: 't1', goal: 'Task 1', write_scope: ['src/a.mjs'] },
            { task_id: 't2', goal: 'Task 2', write_scope: ['src/b.mjs'] },
          ],
        },
        cwd: tmpDir,
        authFile,
        sendFn,
      });

      assert.equal(res.ok, true);
      assert.equal(res.total_tasks, 2);
      // Every delivered dispatch must have landed on a2 after a1 hit 429, coalesced into 1 batch message
      assert.equal(res.dispatches.length, 1);
      assert.ok(res.dispatches.every((d) => d.account === 'a2'));
      const deliveredIds = res.dispatches.flatMap((d) => d.task_ids).sort();
      assert.deepEqual(deliveredIds, ['t1', 't2']);

      // Verify a1 is now marked in cooldown in auth.json and surfaced in warnings
      const statusA1 = getAuthStatus({ account: 'a1', authFile });
      assert.ok(statusA1.cooldownUntil);
      assert.ok(Date.parse(statusA1.cooldownUntil) > new Date().getTime());
      assert.equal(res.warnings?.length, 1);
      assert.equal(res.warnings[0].account, 'a1');
      assert.equal(res.warnings[0].code, 'RATE_LIMITED');
      assert.equal(res.warnings[0].action, 'failover');
    } finally {
      clearCooldown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('markCooldown excludes account until expiry and recovers automatically afterwards', () => {
    clearCooldown();
    const now = Date.now();
    const states = [
      { name: 'primary', isExpired: false, cooldownUntil: null, inFlight: 0, maxConcurrency: 5 },
      { name: 'backup', isExpired: false, cooldownUntil: null, inFlight: 0, maxConcurrency: 5 },
    ];
    markCooldown('primary', 30000, 'RATE_LIMITED', { now, persist: false, accountStates: states });
    const assigned = selectAccountsForTasks([{ task_id: 'x1' }], states, { now });
    assert.equal(assigned.has('primary'), false);
    assert.deepEqual(
      assigned.get('backup').map((t) => t.task_id),
      ['x1'],
    );
    // Once cooldown expires, primary is healthy again
    const recovered = selectAccountsForTasks([{ task_id: 'x2' }], states, { now: now + 30001 });
    assert.equal(recovered.has('primary'), true);
    clearCooldown();
  });
});

describe('validateDisjointWriteScopes', () => {
  it('accepts disjoint files and sibling directories with shared prefix', () => {
    const res = validateDisjointWriteScopes([
      { task_id: 't1', write_scope: ['src/auth', 'src/a.mjs'] },
      { task_id: 't2', write_scope: ['src/auth-helper', 'src/b.mjs'] },
    ]);
    assert.equal(res.ok, true);
  });

  it('rejects Windows case-insensitive exact file overlap with WRITE_SCOPE_CONFLICT', () => {
    assert.throws(
      () =>
        validateDisjointWriteScopes(
          [
            { task_id: 't1', write_scope: ['C:\\Repo\\Src\\Auth.mjs'] },
            { task_id: 't2', write_scope: ['c:/repo/src/auth.mjs'] },
          ],
          { caseInsensitive: true },
        ),
      (err) => err?.code === 'WRITE_SCOPE_CONFLICT' && err.conflicts?.length === 1,
    );
  });

  it('rejects parent/child directory overlap across tasks', () => {
    assert.throws(
      () =>
        validateDisjointWriteScopes([
          { task_id: 't1', write_scope: ['src/modules'] },
          { task_id: 't2', write_scope: ['src/modules/payments/index.mjs'] },
        ]),
      { code: 'WRITE_SCOPE_CONFLICT' },
    );
  });

  it('rejects root "." overlap, directory globs, and UNC case-insensitive overlap', () => {
    assert.throws(
      () =>
        validateDisjointWriteScopes([
          { task_id: 't1', write_scope: ['.'] },
          { task_id: 't2', write_scope: ['src/a.mjs'] },
        ]),
      { code: 'WRITE_SCOPE_CONFLICT' },
    );
    assert.throws(
      () =>
        validateDisjointWriteScopes([
          { task_id: 't1', write_scope: ['src/**'] },
          { task_id: 't2', write_scope: ['src/nested/b.mjs'] },
        ]),
      { code: 'WRITE_SCOPE_CONFLICT' },
    );
    assert.throws(
      () =>
        validateDisjointWriteScopes(
          [
            { task_id: 't1', write_scope: ['\\\\Server\\Share\\Dir'] },
            { task_id: 't2', write_scope: ['//server/share/dir/sub/file.mjs'] },
          ],
          { caseInsensitive: true },
        ),
      { code: 'WRITE_SCOPE_CONFLICT' },
    );
  });
});

describe('dispatch-batch --dry-run', () => {
  it('creates batch layout, 5-part contracts, and Astra 6.3 Ultra relay prompt via CLI --dry-run', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-batch-dry-'));
    const authFile = path.join(tmpDir, 'auth.json');
    const specFile = path.join(tmpDir, 'spec.json');
    try {
      const spec = {
        batch_id: 'batch-dry-01',
        tasks: [
          {
            task_id: 'mod-a',
            title: 'Module A',
            goal: 'Implement module A',
            write_scope: ['src/mod-a.mjs'],
            context: 'Keep zero deps',
            verification: 'node --test',
            non_goals: 'Do not touch mod-b',
          },
          {
            task_id: 'mod-b',
            title: 'Module B',
            goal: 'Implement module B',
            write_scope: ['src/mod-b.mjs'],
            context: 'Keep zero deps',
            verification: 'node --test',
            non_goals: 'Do not touch mod-a',
          },
        ],
      };
      await fsp.writeFile(specFile, JSON.stringify(spec, null, 2), 'utf8');

      const { stdout } = await execFileAsync(
        process.execPath,
        [CLI_PATH, 'dispatch-batch', '--spec', specFile, '--cwd', tmpDir, '--dry-run'],
        { env: { ...process.env, DOT_BRIDGE_AUTH_FILE: authFile } },
      );

      const summary = JSON.parse(stdout);
      assert.equal(summary.ok, true);
      assert.equal(summary.dry_run, true);
      assert.equal(summary.batch_id, 'batch-dry-01');
      assert.equal(summary.model_hint, 'Astra 6.3 Ultra');
      assert.equal(summary.total_tasks, 2);
      assert.equal(summary.dispatches.length, 1);

      const prompt = summary.dispatches[0].prompt;
      assert.ok(
        prompt.includes('[DIRECT SPAWN -> 2 x Astra 6.3 Ultra Subagents | Batch: batch-dry-01]'),
        'prompt must use direct-spawn header without lead middleman',
      );
      assert.ok(!prompt.includes('主理人'), 'batch prompt should not route through a lead middleman');
      assert.ok(prompt.includes('Astra 6.3 Ultra'), 'prompt must reference Astra 6.3 Ultra');
      assert.ok(prompt.includes('mod-a'), 'prompt must list mod-a');
      assert.ok(prompt.includes('mod-b'), 'prompt must list mod-b');
      assert.ok(prompt.includes('.tmp'), 'prompt must specify atomic .tmp rename');
      assert.ok(prompt.includes('ACK'), 'prompt must request concise ACK');
      assert.ok(prompt.includes('PLAN_DEVIATION'), 'prompt must include Astra stop-on-deviation boundary');
      assert.ok(prompt.includes('Deferred'), 'prompt must instruct logging out-of-scope issues as Deferred');

      const batchPaths = getBatchPaths(tmpDir, 'batch-dry-01');
      const manifest = JSON.parse(await fsp.readFile(batchPaths.manifestFile, 'utf8'));
      assert.equal(manifest.batch_id, 'batch-dry-01');
      assert.equal(manifest.model_hint, 'Astra 6.3 Ultra');
      assert.equal(manifest.tasks.length, 2);

      const taskMd = await fsp.readFile(path.join(batchPaths.tasksDir, 'mod-a.md'), 'utf8');
      assert.ok(taskMd.includes('## 1. 目标 (Goal)'));
      assert.ok(taskMd.includes('## 2. 写边界 (Write Scope)'));
      assert.ok(taskMd.includes('## 3. 上下文与不变量 (Context & Invariants)'));
      assert.ok(taskMd.includes('## 4. 验收与验证预算 (Verification)'));
      assert.ok(taskMd.includes('## 5. 非目标与原子回执契约 (Non-Goals & Atomic Receipt)'));
      assert.ok(taskMd.includes(path.join(batchPaths.resultsDir, 'mod-a.json')));
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('watch-batch concurrent atomic receipt collection & timeout', () => {
  it('collects 5 concurrent atomic receipts and completes cleanly', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-watch-5-'));
    try {
      const tasks = Array.from({ length: 5 }, (_, i) => ({
        task_id: `worker-${i + 1}`,
        goal: `Goal ${i + 1}`,
        write_scope: [`src/w${i + 1}.mjs`],
      }));
      await dispatchBatch({
        spec: { batch_id: 'parallel-5', tasks },
        cwd: tmpDir,
        dryRun: true,
      });

      const { resultsDir } = getBatchPaths(tmpDir, 'parallel-5');
      const receivedEvents = [];

      // Schedule 5 staggered concurrent atomic writes (.tmp -> rename)
      tasks.forEach((t, idx) => {
        setTimeout(async () => {
          const target = path.join(resultsDir, `${t.task_id}.json`);
          const tmp = `${target}.tmp`;
          const payload = {
            task_id: t.task_id,
            status: 'COMPLETED',
            files_changed: t.write_scope,
            verification: { exit_code: 0 },
            summary: `Finished ${t.task_id}`,
          };
          await fsp.writeFile(tmp, JSON.stringify(payload), 'utf8');
          await fsp.rename(tmp, target);
        }, 25 + idx * 15);
      });

      const final = await watchBatch({
        batchId: 'parallel-5',
        cwd: tmpDir,
        timeoutMs: 5000,
        pollMs: 100,
        onReceipt: (ev) => receivedEvents.push(ev),
      });

      assert.equal(final.event, 'batch_complete');
      assert.equal(final.total, 5);
      assert.equal(final.completed, 5);
      assert.equal(receivedEvents.length, 5);
      for (const t of tasks) {
        assert.equal(final.results[t.task_id]?.status, 'COMPLETED');
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles timeout with missing tasks, fallback-chat context, and CLI exit code 1', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-watch-timeout-'));
    try {
      await dispatchBatch({
        spec: {
          batch_id: 'timeout-01',
          tasks: [
            { task_id: 'done-1', goal: 'Done task', write_scope: ['src/d1.mjs'] },
            { task_id: 'stuck-2', goal: 'Stuck task', write_scope: ['src/s2.mjs'] },
          ],
        },
        cwd: tmpDir,
        roomId: 'room-fallback',
        dryRun: true,
      });

      const { resultsDir } = getBatchPaths(tmpDir, 'timeout-01');
      const doneFile = path.join(resultsDir, 'done-1.json');
      await fsp.writeFile(
        doneFile,
        JSON.stringify({
          task_id: 'done-1',
          status: 'COMPLETED',
          files_changed: ['src/d1.mjs'],
          verification: { exit_code: 0 },
          summary: 'ok',
        }),
        'utf8',
      );

      // Test API watchBatch with fallbackChat
      const timeoutRes = await watchBatch({
        batchId: 'timeout-01',
        cwd: tmpDir,
        timeoutMs: 120,
        pollMs: 40,
        fallbackChat: true,
        getMessagesFn: async (roomId) => [
          {
            id: 'm1',
            created_at: new Date().toISOString(),
            is_dot: true,
            text: `Fallback status from ${roomId}: stuck-2 still running`,
          },
        ],
      });

      assert.equal(timeoutRes.event, 'batch_timeout');
      assert.equal(timeoutRes.total, 2);
      assert.equal(timeoutRes.completed, 1);
      assert.deepEqual(timeoutRes.missing_task_ids, ['stuck-2']);
      assert.equal(timeoutRes.fallback_chat?.length, 1);
      assert.ok(timeoutRes.fallback_chat[0].messages[0].text.includes('stuck-2'));

      // Test CLI watch-batch exits with code 1 and emits JSONL lines
      let cliErr = null;
      try {
        await execFileAsync(process.execPath, [
          CLI_PATH,
          'watch-batch',
          '--batch',
          'timeout-01',
          '--cwd',
          tmpDir,
          '--timeout',
          '0.15',
        ]);
      } catch (err) {
        cliErr = err;
      }
      assert.ok(cliErr, 'CLI watch-batch should exit non-zero on timeout');
      assert.equal(cliErr.code, 1);
      const lines = cliErr.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(lines[0].event, 'task_receipt');
      assert.equal(lines[0].task_id, 'done-1');
      assert.equal(lines[lines.length - 1].event, 'batch_timeout');
      assert.deepEqual(lines[lines.length - 1].missing_task_ids, ['stuck-2']);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('stops watcher before fallbackChat so late receipts do not corrupt timeout payload', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-watch-race-'));
    try {
      await dispatchBatch({
        spec: {
          batch_id: 'race-01',
          tasks: [
            { task_id: 'done-1', goal: 'Done task', write_scope: ['src/d1.mjs'] },
            { task_id: 'late-2', goal: 'Late task', write_scope: ['src/l2.mjs'] },
          ],
        },
        cwd: tmpDir,
        roomId: 'room-race',
        dryRun: true,
      });

      const { resultsDir } = getBatchPaths(tmpDir, 'race-01');
      const lateEvents = [];
      const res = await watchBatch({
        batchId: 'race-01',
        cwd: tmpDir,
        timeoutMs: 60,
        pollMs: 20,
        fallbackChat: true,
        onReceipt: (ev) => lateEvents.push(ev),
        getMessagesFn: async () => {
          // Simulate a receipt arriving during fallbackChat network fetch
          const target = path.join(resultsDir, 'late-2.json');
          await fsp.writeFile(
            target,
            JSON.stringify({ task_id: 'late-2', status: 'COMPLETED' }),
            'utf8',
          );
          await new Promise((r) => setTimeout(r, 60));
          return [];
        },
      });

      assert.equal(res.event, 'batch_timeout');
      assert.equal(res.completed, 0);
      assert.equal(Object.keys(res.results).length, 0);
      assert.equal(lateEvents.length, 0);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('readReceiptWithRetry', () => {
  it('reads a valid JSON receipt written atomically via .tmp -> rename', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-test-'));
    try {
      const receiptFile = path.join(tmpDir, 'task-42.json');
      const tmpFile = `${receiptFile}.tmp`;
      const expected = {
        task_id: 'task-42',
        status: 'COMPLETED',
        changed_files: ['src/cli.mjs'],
        verification: { command: 'npm test', exit_code: 0 },
      };

      await fsp.writeFile(tmpFile, JSON.stringify(expected, null, 2), 'utf8');
      await fsp.rename(tmpFile, receiptFile);

      const receipt = await readReceiptWithRetry(receiptFile, 3, 20);
      assert.deepEqual(receipt, expected);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('retries until atomic rename completes', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-retry-'));
    try {
      const receiptFile = path.join(tmpDir, 'task-delayed.json');
      const tmpFile = `${receiptFile}.tmp`;
      const expected = { task_id: 'task-delayed', status: 'LOCAL_FIX_COMPLETED' };

      setTimeout(async () => {
        await fsp.writeFile(tmpFile, `${JSON.stringify(expected)}`, 'utf8');
        await fsp.rename(tmpFile, receiptFile);
      }, 40);

      const receipt = await readReceiptWithRetry(receiptFile, 8, 25);
      assert.deepEqual(receipt, expected);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('wrapRelayPrompt & buildDispatchPrompt', () => {
  it('wraps arbitrary messages in strict verbatim relay envelope targeting Astra 6.3 Ultra by default', () => {
    assert.equal(DEFAULT_MODEL_HINT, 'Astra 6.3 Ultra');
    const wrapped = wrapRelayPrompt('请检查 src/a.mjs 并给出结论');
    assert.ok(wrapped.includes('[RELAY ONLY -> Astra 6.3 Ultra 主理人]'));
    assert.ok(wrapped.includes('禁止自己调用任何文件/终端/搜索/代码工具'));
    assert.ok(wrapped.includes('<<<FORWARD_VERBATIM>>>\n请检查 src/a.mjs 并给出结论\n<<<END_FORWARD_VERBATIM>>>'));

    const custom = wrapRelayPrompt('ping', { modelHint: 'Astra 6.3 max' });
    assert.ok(custom.includes('[RELAY ONLY -> Astra 6.3 max 主理人]'));
  });

  it('includes taskId, taskFile, receiptFile, direct-spawn header, and RECEIPT_WRITTEN marker', () => {
    const worktree = path.resolve(os.tmpdir(), 'dot-bridge-wt');
    const taskId = 'feat-auth-01';
    const taskFile = path.join(worktree, '.agent-bridge', 'tasks', `${taskId}.md`);
    const receiptFile = path.join(worktree, '.agent-bridge', 'receipts', `${taskId}.json`);

    const prompt = buildDispatchPrompt({ taskId, taskFile, receiptFile, worktree });

    assert.ok(
      prompt.includes('[DIRECT SPAWN -> 1 x Astra 6.3 Ultra Subagent | Task: feat-auth-01]'),
      'prompt should use direct-spawn header',
    );
    assert.ok(!prompt.includes('主理人'), 'dispatch prompt should not route through lead middleman');
    assert.ok(prompt.includes(taskId), 'prompt should include taskId');
    assert.ok(prompt.includes(path.resolve(taskFile)), 'prompt should include taskFile');
    assert.ok(prompt.includes(path.resolve(receiptFile)), 'prompt should include receiptFile');
    assert.ok(
      prompt.includes(`RECEIPT_WRITTEN:${taskId}`),
      'prompt should include RECEIPT_WRITTEN marker with taskId',
    );
    assert.match(prompt, TERMINAL_RE);
  });

  it('builds direct-spawn single-task and multi-task batch prompts without lead middleman', () => {
    const single = buildBatchDispatchPrompt({
      batchId: 'b-single',
      tasks: [{ task_id: 'T1', task_file: '/tmp/T1.md', receipt_file: '/tmp/T1.json' }],
    });
    assert.ok(single.includes('[DIRECT SPAWN -> 1 x Astra 6.3 Ultra Subagents | Batch: b-single]'));
    assert.ok(single.includes('立刻拉起 1 个独立的 **Astra 6.3 Ultra** 子代理'));
    assert.ok(!single.includes('主理人'));

    const multi = buildBatchDispatchPrompt({
      batchId: 'b-multi',
      modelHint: 'Astra 6.3 high',
      tasks: [
        { task_id: 'T1', task_file: '/tmp/T1.md', receipt_file: '/tmp/T1.json' },
        { task_id: 'T2', task_file: '/tmp/T2.md', receipt_file: '/tmp/T2.json' },
      ],
    });
    assert.ok(multi.includes('[DIRECT SPAWN -> 2 x Astra 6.3 high Subagents | Batch: b-multi]'));
    assert.ok(multi.includes('立刻并发拉起 2 个独立的 **Astra 6.3 high** 子代理'));
    assert.ok(!multi.includes('主理人'));
  });
});

describe('getBridgePaths validation', () => {
  it('rejects path traversal and Windows-illegal taskId characters', () => {
    const wt = path.resolve(os.tmpdir(), 'dot-bridge-validate');
    for (const badId of ['../escape', 'sub/task', 'sub\\task', 'task:1', 'task*?', 'trailing.']) {
      assert.throws(() => getBridgePaths(wt, badId), { code: 'INVALID_TASK_ID' });
    }
  });
});

describe('waitForTask cleanup', () => {
  it('resolves when receipt appears atomically and cleans up watchers/timers', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-wait-'));
    try {
      const taskId = 'wait-clean-01';
      const { receiptsDir, receiptFile } = getBridgePaths(tmpDir, taskId);
      await fsp.mkdir(receiptsDir, { recursive: true });

      const expected = { task_id: taskId, status: 'COMPLETED' };
      setTimeout(async () => {
        const tmpFile = `${receiptFile}.tmp`;
        await fsp.writeFile(tmpFile, JSON.stringify(expected), 'utf8');
        await fsp.rename(tmpFile, receiptFile);
      }, 40);

      const res = await waitForTask({
        roomId: null,
        worktree: tmpDir,
        taskId,
        timeoutMs: 3000,
      });
      assert.equal(res.bridge_state, 'ok');
      assert.equal(res.protocol_status, 'COMPLETED');
      assert.deepEqual(res.receipt, expected);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('JSONL compaction', () => {
  it('truncates ASCII and UTF-8 strings without looping and respects byte budget with Windows paths', () => {
    assert.ok(Buffer.byteLength(truncateUtf8('123456789012', 10), 'utf8') <= 10);
    assert.ok(Buffer.byteLength(truncateUtf8('你好世界测试字符串很长很长', 12), 'utf8') <= 12);

    const line = formatCompactJsonLine(
      {
        event: 'done',
        bridge_state: 'ok',
        task_id: 'task-win-path-01',
        protocol_status: 'COMPLETED',
        receipt_path:
          'C:\\workspace\\example-repo\\very\\deep\\nested\\windows\\path\\with\\many\\backslashes\\.agent-bridge\\receipts\\task-win-path-01.json',
        preview: '这是一段很长的中文进度预览文本'.repeat(20),
      },
      290,
    );
    assert.ok(Buffer.byteLength(line, 'utf8') <= 290);
    assert.doesNotThrow(() => JSON.parse(line));
  });
});

describe('per-account wave chunking (<= 6 per wave)', () => {
  it('chunks 8 tasks on 1 account (maxConcurrency=5) into 5+3 waves and reflects plan in dry-run & manifest', async () => {
    clearCooldown();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-wave-5-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'solo', token: makeFutureJwt('acct-solo'), roomId: 'room-solo', maxConcurrency: 5 },
        { authFile },
      );

      const tasks = Array.from({ length: 8 }, (_, i) => ({
        task_id: `t${i + 1}`,
        goal: `Goal ${i + 1}`,
        write_scope: [`src/f${i + 1}.mjs`],
      }));

      const dryRes = await dispatchBatch({
        spec: { batch_id: 'wave-dry-8', tasks },
        cwd: tmpDir,
        authFile,
        dryRun: true,
      });

      assert.equal(dryRes.ok, true);
      assert.equal(dryRes.dispatches.length, 2);
      assert.equal(dryRes.dispatches[0].wave_index, 1);
      assert.equal(dryRes.dispatches[0].wave_count, 2);
      assert.deepEqual(dryRes.dispatches[0].task_ids, ['t1', 't2', 't3', 't4', 't5']);
      assert.ok(dryRes.dispatches[0].prompt.includes('Wave 1/2'));
      assert.equal(dryRes.dispatches[1].wave_index, 2);
      assert.equal(dryRes.dispatches[1].wave_count, 2);
      assert.deepEqual(dryRes.dispatches[1].task_ids, ['t6', 't7', 't8']);
      assert.ok(dryRes.dispatches[1].prompt.includes('Wave 2/2'));

      const { manifestFile } = getBatchPaths(tmpDir, 'wave-dry-8');
      const manifest = JSON.parse(await fsp.readFile(manifestFile, 'utf8'));
      assert.equal(manifest.accounts.length, 2);
      assert.equal(manifest.accounts[0].wave_index, 1);
      assert.equal(manifest.accounts[0].wave_count, 2);
      assert.equal(manifest.accounts[1].wave_index, 2);
      assert.equal(manifest.accounts[1].wave_count, 2);
    } finally {
      clearCooldown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('clamps maxConcurrency=10 to MAX_DOT_SUBAGENTS_PER_WAVE (6) and chunks 10 tasks into 6+4 waves', async () => {
    clearCooldown();
    assert.equal(MAX_DOT_SUBAGENTS_PER_WAVE, 6);
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-wave-6-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'big', token: makeFutureJwt('acct-big'), roomId: 'room-big', maxConcurrency: 10 },
        { authFile },
      );

      const tasks = Array.from({ length: 10 }, (_, i) => ({
        task_id: `k${i + 1}`,
        goal: `Goal ${i + 1}`,
        write_scope: [`src/k${i + 1}.mjs`],
      }));

      const sentWaves = [];
      const res = await dispatchBatch({
        spec: { batch_id: 'wave-clamp-10', tasks },
        cwd: tmpDir,
        authFile,
        sendFn: async (roomId, prompt, opts) => {
          sentWaves.push({ roomId, account: opts.account, prompt });
          return { id: `m-${sentWaves.length}`, created_at: new Date().toISOString() };
        },
      });

      assert.equal(res.dispatches.length, 2);
      assert.equal(sentWaves.length, 2);
      assert.equal(res.dispatches[0].task_ids.length, 6);
      assert.equal(res.dispatches[1].task_ids.length, 4);
      assert.equal(res.dispatches[0].wave_index, 1);
      assert.equal(res.dispatches[0].wave_count, 2);
      assert.equal(res.dispatches[1].wave_index, 2);
      assert.equal(res.dispatches[1].wave_count, 2);
    } finally {
      clearCooldown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails over mid-wave on 429 and reassigns all remaining unsent waves chunked by target waveSize', async () => {
    clearCooldown();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-wave-failover-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'a1', token: makeFutureJwt('acct-a1'), roomId: 'room-a1', maxConcurrency: 3 },
        { authFile },
      );
      await addAccount(
        { name: 'a2', token: makeFutureJwt('acct-a2'), roomId: 'room-a2', maxConcurrency: 4 },
        { authFile },
      );

      // Pin 7 tasks to a1 (waves: 3 + 3 + 1), fail a1 on wave 2 with 429 -> remaining 4 tasks move to a2 (waveSize=4 -> 1 wave)
      const tasks = Array.from({ length: 7 }, (_, i) => ({
        task_id: `wf${i + 1}`,
        goal: `Goal ${i + 1}`,
        account: 'a1',
        write_scope: [`src/wf${i + 1}.mjs`],
      }));

      let a1Calls = 0;
      const sendFn = async (_roomId, _prompt, opts) => {
        if (opts.account === 'a1') {
          a1Calls++;
          if (a1Calls === 2) {
            const err = new Error('Rate limited on wave 2');
            err.status = 429;
            err.code = 'RATE_LIMITED';
            throw err;
          }
        }
        return { id: `msg-${opts.account}-${a1Calls}`, created_at: new Date().toISOString() };
      };

      const res = await dispatchBatch({
        spec: { batch_id: 'wave-mid-failover', tasks },
        cwd: tmpDir,
        authFile,
        sendFn,
      });

      assert.equal(res.ok, true);
      assert.equal(res.dispatches.length, 2);
      const dA1 = res.dispatches.filter((d) => d.account === 'a1');
      const dA2 = res.dispatches.filter((d) => d.account === 'a2');
      assert.equal(dA1.length, 1);
      assert.deepEqual(dA1[0].task_ids, ['wf1', 'wf2', 'wf3']);
      assert.equal(dA1[0].wave_index, 1);
      assert.equal(dA1[0].wave_count, 1);
      assert.equal(dA2.length, 1);
      assert.deepEqual(dA2[0].task_ids, ['wf4', 'wf5', 'wf6', 'wf7']);
      assert.equal(dA2[0].wave_index, 1);
      assert.equal(dA2[0].wave_count, 1);
    } finally {
      clearCooldown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('addAccount room_id auto-binding', () => {
  it('auto-binds first active Dot room_id when --room is omitted', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-autobind-ok-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      const calls = [];
      const summary = await addAccount(
        { name: 'auto1', token: makeFutureJwt('acct-auto1') },
        {
          authFile,
          listDotsFn: async (args) => {
            calls.push(args);
            return [
              { dot_id: 'd1', name: 'Paused Dot', room_id: 'room-paused', status: 'paused' },
              { dot_id: 'd2', name: 'Active Dot', room_id: 'room-active-1', status: 'active' },
            ];
          },
        },
      );

      assert.equal(calls.length, 1);
      assert.equal(calls[0].account, 'auto1');
      assert.equal(calls[0].limit, 5);
      assert.equal(summary.roomId, 'room-active-1');
      assert.equal(summary.roomAutoBound, true);
      assert.equal(summary.roomAutoBindWarning, undefined);

      const persisted = loadAuthStore({ authFile });
      assert.equal(persisted.accounts.auto1.roomId, 'room-active-1');
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('skips auto-bind when explicit --room is provided', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-autobind-skip-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      let called = false;
      const summary = await addAccount(
        { name: 'explicit1', token: makeFutureJwt('acct-exp1'), roomId: 'room-manual' },
        {
          authFile,
          listDotsFn: async () => {
            called = true;
            return [{ dot_id: 'd1', room_id: 'room-other', status: 'active' }];
          },
        },
      );

      assert.equal(called, false);
      assert.equal(summary.roomId, 'room-manual');
      assert.equal(summary.roomAutoBound, undefined);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('degrades gracefully with roomAutoBindWarning when listDots fails', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-autobind-err-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      const summary = await addAccount(
        { name: 'offline1', token: makeFutureJwt('acct-off1') },
        {
          authFile,
          listDotsFn: async () => {
            throw new Error('ECONNREFUSED network offline');
          },
        },
      );

      assert.equal(summary['name'], 'offline1');
      assert.equal(summary.roomId, null);
      assert.equal(summary.roomAutoBound, undefined);
      assert.ok(summary.roomAutoBindWarning?.includes('ECONNREFUSED'));
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('redacts secrets in roomAutoBindWarning and survives malformed listDots responses', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-autobind-hardened-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      const secretJwt = makeFutureJwt('acct-secret-leak');
      const warnSummary = await addAccount(
        { name: 'leaktest', token: secretJwt },
        {
          authFile,
          listDotsFn: async () => {
            throw new Error(`Upstream failed with Authorization: Bearer ${secretJwt}`);
          },
        },
      );
      assert.equal(warnSummary.roomId, null);
      assert.ok(warnSummary.roomAutoBindWarning?.includes('[REDACTED]'));
      assert.equal(warnSummary.roomAutoBindWarning?.includes(secretJwt), false);

      const malformedSummary = await addAccount(
        { name: 'malformed1', token: makeFutureJwt('acct-malformed') },
        {
          authFile,
          listDotsFn: async () => [
            null,
            'bad-entry',
            { room_id: 12345, status: 'active' },
            { room_id: 'room-survived', status: Object.create(null) },
          ],
        },
      );
      assert.equal(malformedSummary.roomId, 'room-survived');
      assert.equal(malformedSummary.roomAutoBound, true);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('watchBatch early-abort on Dot chat refusal', () => {
  it('aborts quickly with batch_refused when Dot refuses upfront', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-refusal-abort-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'acc1', token: makeFutureJwt('acct-r1'), roomId: 'room-r1', maxConcurrency: 5 },
        { authFile },
      );

      const nowMs = new Date().getTime();
      const dispatchIso = new Date(nowMs - 5000).toISOString();
      await dispatchBatch({
        spec: {
          batch_id: 'refusal-01',
          tasks: [
            { task_id: 'r1', goal: 'Task 1', write_scope: ['src/r1.mjs'] },
            { task_id: 'r2', goal: 'Task 2', write_scope: ['src/r2.mjs'] },
          ],
        },
        cwd: tmpDir,
        authFile,
        sendFn: async () => ({ id: 'sent-1', created_at: dispatchIso }),
      });

      const afterIso = new Date(nowMs - 1000).toISOString();
      assert.match('未派发子代理，无法验证 8 路并发。', REFUSAL_RE);

      const res = await watchBatch({
        batchId: 'refusal-01',
        cwd: tmpDir,
        timeoutMs: 10000,
        pollMs: 50,
        fallbackChat: true,
        chatCheckIntervalMs: 40,
        getMessagesFn: async () => [
          {
            id: 'dot-refuse-1',
            created_at: afterIso,
            fromDot: true,
            text: '本轮未启动子代理，无法执行该并发批次。',
          },
        ],
      });

      assert.equal(res.event, 'batch_refused');
      assert.equal(res.batch_id, 'refusal-01');
      assert.equal(res['total'], 2);
      assert.equal(res.completed, 0);
      assert.deepEqual(res.missing, ['r1', 'r2']);
      assert.equal(res.refusals.length, 1);
      assert.equal(res.refusals[0].account, 'acc1');
      assert.ok(res.refusals[0].text.includes('未启动'));
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('ignores pre-dispatch refusal messages and normal completion ACKs', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-refusal-ignore-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'acc1', token: makeFutureJwt('acct-r2'), roomId: 'room-r2', maxConcurrency: 5 },
        { authFile },
      );

      const dispatchMs = new Date().getTime();
      const dispatchIso = new Date(dispatchMs).toISOString();
      await dispatchBatch({
        spec: {
          batch_id: 'refusal-ignore-01',
          tasks: [{ task_id: 'ok1', goal: 'Task 1', write_scope: ['src/ok1.mjs'] }],
        },
        cwd: tmpDir,
        authFile,
        sendFn: async () => ({ id: 'sent-2', created_at: dispatchIso }),
      });

      const { resultsDir } = getBatchPaths(tmpDir, 'refusal-ignore-01');
      setTimeout(async () => {
        const target = path.join(resultsDir, 'ok1.json');
        await fsp.writeFile(
          target,
          JSON.stringify({ task_id: 'ok1', status: 'COMPLETED' }),
          'utf8',
        );
      }, 140);

      const res = await watchBatch({
        batchId: 'refusal-ignore-01',
        cwd: tmpDir,
        timeoutMs: 3000,
        pollMs: 30,
        checkChatRefusal: true,
        chatCheckIntervalMs: 30,
        getMessagesFn: async () => [
          {
            id: 'old-refusal',
            created_at: new Date(dispatchMs - 10000).toISOString(),
            is_dot: true,
            text: '旧消息：拒绝执行',
          },
          {
            id: 'normal-ack',
            created_at: new Date(dispatchMs + 1000).toISOString(),
            is_dot: true,
            text: 'ACK，已完成（未启动额外工具）',
          },
        ],
      });

      assert.equal(res.event, 'batch_complete');
      assert.equal(res.completed, 1);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not false-abort when receipts already exist on disk', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-refusal-exists-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'acc1', token: makeFutureJwt('acct-r3'), roomId: 'room-r3', maxConcurrency: 5 },
        { authFile },
      );

      const dispatchIso = new Date(new Date().getTime() - 5000).toISOString();
      await dispatchBatch({
        spec: {
          batch_id: 'refusal-exists-01',
          tasks: [{ task_id: 'e1', goal: 'Task 1', write_scope: ['src/e1.mjs'] }],
        },
        cwd: tmpDir,
        authFile,
        sendFn: async () => ({ id: 'sent-3', created_at: dispatchIso }),
      });

      const { resultsDir } = getBatchPaths(tmpDir, 'refusal-exists-01');
      await fsp.writeFile(
        path.join(resultsDir, 'e1.json'),
        JSON.stringify({ task_id: 'e1', status: 'COMPLETED' }),
        'utf8',
      );

      const res = await watchBatch({
        batchId: 'refusal-exists-01',
        cwd: tmpDir,
        timeoutMs: 3000,
        pollMs: 30,
        fallbackChat: true,
        chatCheckIntervalMs: 20,
        getMessagesFn: async () => [
          {
            id: 'late-refusal',
            created_at: new Date().toISOString(),
            fromDot: true,
            text: 'cannot dispatch',
          },
        ],
      });

      assert.equal(res.event, 'batch_complete');
      assert.equal(res.completed, 1);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not false-trigger on normal Dot messages or in-flight refusal checks after completion', async () => {
    assert.doesNotMatch('Docker 未启动，已改用离线单测验证。', REFUSAL_RE);
    assert.doesNotMatch('已派发子代理，未启动额外后台服务。', REFUSAL_RE);

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-refusal-safe-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'acc1', token: makeFutureJwt('acct-r4'), roomId: 'room-r4', maxConcurrency: 5 },
        { authFile },
      );

      const dispatchMs = Date.now();
      await dispatchBatch({
        spec: {
          batch_id: 'refusal-safe-01',
          tasks: [{ task_id: 's1', goal: 'Single task', write_scope: ['src/s1.mjs'] }],
        },
        cwd: tmpDir,
        authFile,
        sendFn: async () => ({ id: 'sent-4', created_at: new Date(dispatchMs).toISOString() }),
      });

      const { resultsDir } = getBatchPaths(tmpDir, 'refusal-safe-01');
      let abortedSignalSeen = false;
      let pollCount = 0;

      setTimeout(async () => {
        await fsp.writeFile(
          path.join(resultsDir, 's1.json'),
          JSON.stringify({ task_id: 's1', status: 'COMPLETED' }),
          'utf8',
        );
      }, 110);

      const res = await watchBatch({
        batchId: 'refusal-safe-01',
        cwd: tmpDir,
        timeoutMs: 3000,
        pollMs: 25,
        fallbackChat: true,
        chatCheckIntervalMs: 25,
        getMessagesFn: async (_roomId, _limit, opts) => {
          pollCount++;
          if (pollCount === 1) {
            return [
              {
                id: 'direct-ack',
                created_at: new Date(dispatchMs + 500).toISOString(),
                is_dot: true,
                text: 'ACK，按单任务规则直接执行，未启动子代理。',
              },
            ];
          }
          // Second poll stays in-flight while receipt lands; verify cleanup aborts signal and ignores late refusal
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 150);
            opts?.signal?.addEventListener(
              'abort',
              () => {
                abortedSignalSeen = true;
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          return [
            {
              id: 'late-inflight-refusal',
              created_at: new Date(dispatchMs + 1000).toISOString(),
              is_dot: true,
              text: 'cannot dispatch',
            },
          ];
        },
      });

      assert.equal(res.event, 'batch_complete');
      assert.equal(res.completed, 1);
      assert.equal(abortedSignalSeen, true);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('ignores refusals belonging to another batch or preceding wave 2 dispatch', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-refusal-attr-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'acc1', token: makeFutureJwt('acct-attr'), roomId: 'room-attr', maxConcurrency: 1 },
        { authFile },
      );

      const baseMs = new Date().getTime();
      let call = 0;
      await dispatchBatch({
        spec: {
          batch_id: 'attr-batch-01',
          tasks: [
            { task_id: 'w1', goal: 'Wave 1', write_scope: ['src/w1.mjs'] },
            { task_id: 'w2', goal: 'Wave 2', write_scope: ['src/w2.mjs'] },
          ],
        },
        cwd: tmpDir,
        authFile,
        sendFn: async () => {
          call++;
          return {
            id: `msg-wave-${call}`,
            created_at: new Date(baseMs + call * 5000).toISOString(),
          };
        },
      });

      const { resultsDir } = getBatchPaths(tmpDir, 'attr-batch-01');
      // Wave 1 already completed on disk
      await fsp.writeFile(
        path.join(resultsDir, 'w1.json'),
        JSON.stringify({ task_id: 'w1', status: 'COMPLETED' }),
        'utf8',
      );
      setTimeout(async () => {
        await fsp.writeFile(
          path.join(resultsDir, 'w2.json'),
          JSON.stringify({ task_id: 'w2', status: 'COMPLETED' }),
          'utf8',
        );
      }, 120);

      const res = await watchBatch({
        batchId: 'attr-batch-01',
        cwd: tmpDir,
        timeoutMs: 3000,
        pollMs: 25,
        fallbackChat: true,
        chatCheckIntervalMs: 25,
        getMessagesFn: async () => [
          // Refusal timestamped after wave 1 but BEFORE wave 2 -> must not abort wave 2
          {
            id: 'refuse-before-w2',
            created_at: new Date(baseMs + 7000).toISOString(),
            is_dot: true,
            text: '未派发子代理，无法执行。',
          },
          // Unrelated user prompt + Dot refusal for another batch after wave 2 -> must not abort attr-batch-01
          {
            id: 'other-user-msg',
            created_at: new Date(baseMs + 11000).toISOString(),
            is_dot: false,
            text: '[NEON->ASTRA | batch=other-batch-99]',
          },
          {
            id: 'other-dot-refusal',
            created_at: new Date(baseMs + 12000).toISOString(),
            is_dot: true,
            text: 'cannot dispatch other-batch-99',
          },
        ],
      });

      assert.equal(res.event, 'batch_complete');
      assert.equal(res.completed, 2);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('hardening regressions (auth identity/race, partial manifest, CLI flags)', () => {
  it('clears stale roomId/cookies when replacing an alias with a different account, preserves for same account', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-auth-ident-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        {
          name: 'slot1',
          token: makeFutureJwt('acct-old', 'old@example.com'),
          roomId: 'room-old',
        },
        { authFile },
      );

      // Same accountId token refresh -> preserves roomId
      const sameRes = await addAccount(
        {
          name: 'slot1',
          token: makeFutureJwt('acct-old', 'old@example.com'),
        },
        {
          authFile,
          listDotsFn: async () => [{ room_id: 'room-should-not-override', status: 'active' }],
        },
      );
      assert.equal(sameRes.roomId, 'room-old');

      // Different accountId -> must NOT inherit room-old
      const diffRes = await addAccount(
        {
          name: 'slot1',
          token: makeFutureJwt('acct-new', 'new@example.com'),
        },
        {
          authFile,
          listDotsFn: async () => [],
        },
      );
      assert.equal(diffRes.accountId, 'acct-new');
      assert.equal(diffRes.roomId, null);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not resurrect a removed account during in-flight autoBindRoom', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-auth-race-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'ephemeral', token: makeFutureJwt('acct-eph') },
        {
          authFile,
          listDotsFn: async () => {
            removeAccount('ephemeral', { authFile });
            return [{ room_id: 'room-late', status: 'active' }];
          },
        },
      );

      const accounts = listAccounts({ authFile });
      assert.equal(accounts.some((a) => a['name'] === 'ephemeral'), false);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists partial manifest when a later wave fails with no healthy failover account', async () => {
    clearCooldown();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-partial-manifest-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'only1', token: makeFutureJwt('acct-only1'), roomId: 'room-only1', maxConcurrency: 1 },
        { authFile },
      );

      let calls = 0;
      let caught = null;
      try {
        await dispatchBatch({
          spec: {
            batch_id: 'partial-01',
            tasks: [
              { task_id: 'p1', goal: 'First', write_scope: ['src/p1.mjs'] },
              { task_id: 'p2', goal: 'Second', write_scope: ['src/p2.mjs'] },
            ],
          },
          cwd: tmpDir,
          authFile,
          sendFn: async () => {
            calls++;
            if (calls === 2) {
              const err = new Error('Rate limited');
              err.status = 429;
              err.code = 'RATE_LIMITED';
              throw err;
            }
            return { id: 'msg-p1', created_at: new Date().toISOString() };
          },
        });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught, 'should rethrow dispatch failure');
      assert.equal(caught.code, 'NO_HEALTHY_ACCOUNTS');
      assert.deepEqual(caught.dispatched_task_ids, ['p1']);
      assert.deepEqual(caught.unsent_task_ids, ['p2']);
      assert.ok(caught.partial_manifest_path);

      const manifest = JSON.parse(await fsp.readFile(caught.partial_manifest_path, 'utf8'));
      assert.equal(manifest.partial, true);
      const manifestTaskIds = [];
      for (const t of manifest.tasks) manifestTaskIds.push(t.task_id);
      assert.deepEqual(manifestTaskIds, ['p1']);
      assert.deepEqual(manifest.unsent_task_ids, ['p2']);

      // Watching a partial manifest must preserve partial + unsent_task_ids on batch_complete
      const { resultsDir } = getBatchPaths(tmpDir, 'partial-01');
      await fsp.writeFile(
        path.join(resultsDir, 'p1.json'),
        JSON.stringify({ task_id: 'p1', status: 'COMPLETED' }),
        'utf8',
      );
      const watched = await watchBatch({ batchId: 'partial-01', cwd: tmpDir, timeoutMs: 2000, pollMs: 25 });
      assert.equal(watched.event, 'batch_complete');
      assert.equal(watched.partial, true);
      assert.deepEqual(watched.unsent_task_ids, ['p2']);
    } finally {
      clearCooldown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses --flag=false as false and rejects invalid boolean flag values in CLI', async () => {
    let err = null;
    try {
      await execFileAsync(process.execPath, [CLI_PATH, 'send', '--room', 'r1', '--text', 'hi', '--wait=maybe']);
    } catch (e) {
      err = e;
    }
    assert.ok(err);
    const parsed = JSON.parse(err.stderr.trim());
    assert.equal(parsed.code, 'INVALID_ARGS');

    // --wait=false should fail on missing auth (not invalid timeout) while --wait=true --timeout=bad fails with INVALID_ARGS before send
    let badTimeoutErr = null;
    try {
      await execFileAsync(process.execPath, [
        CLI_PATH,
        'send',
        '--room',
        'r1',
        '--text',
        'hi',
        '--wait=true',
        '--timeout',
        'notanumber',
      ]);
    } catch (e) {
      badTimeoutErr = e;
    }
    assert.ok(badTimeoutErr);
    assert.equal(JSON.parse(badTimeoutErr.stderr.trim()).code, 'INVALID_ARGS');

    // Mutually exclusive --text and --text-file, empty --account, and --raw on non-send command
    for (const badArgs of [
      [CLI_PATH, 'send', '--room', 'r1', '--text', 'hi', '--text-file', 'a.txt'],
      [CLI_PATH, 'dots', '--account='],
      [CLI_PATH, 'dots', '--raw'],
    ]) {
      let e = null;
      try {
        await execFileAsync(process.execPath, badArgs);
      } catch (err2) {
        e = err2;
      }
      assert.ok(e);
      assert.equal(JSON.parse(e.stderr.trim()).code, 'INVALID_ARGS');
    }
  });

  it('rejects reusing a non-dry-run batch_id while allowing dry-run followed by real dispatch', async () => {
    clearCooldown();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-batch-reuse-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'acc1', token: makeFutureJwt('acct-reuse'), roomId: 'room-reuse', maxConcurrency: 5 },
        { authFile },
      );
      const spec = {
        batch_id: 'reuse-01',
        tasks: [{ task_id: 't1', goal: 'Task 1', write_scope: ['src/t1.mjs'] }],
      };
      // Dry-run first
      await dispatchBatch({ spec, cwd: tmpDir, authFile, dryRun: true });
      // Real dispatch with the same spec must succeed
      await dispatchBatch({
        spec,
        cwd: tmpDir,
        authFile,
        sendFn: async () => ({ id: 'msg-reuse-1', created_at: new Date().toISOString() }),
      });
      // Reusing the same batch_id again must fail with BATCH_ALREADY_EXISTS
      await assert.rejects(
        () =>
          dispatchBatch({
            spec,
            cwd: tmpDir,
            authFile,
            sendFn: async () => ({ id: 'msg-reuse-2', created_at: new Date().toISOString() }),
          }),
        { code: 'BATCH_ALREADY_EXISTS' },
      );
    } finally {
      clearCooldown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('emits AUTH_EXPIRED warnings on auth failover and when skipping an already-expired account', async () => {
    clearCooldown();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-auth-warn-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'a1', token: makeFutureJwt('acct-w1'), roomId: 'room-w1', maxConcurrency: 5 },
        { authFile },
      );
      await addAccount(
        { name: 'a2', token: makeFutureJwt('acct-w2'), roomId: 'room-w2', maxConcurrency: 5 },
        { authFile },
      );

      // First batch: a1 fails with AUTH_EXPIRED -> fails over to a2 and reports warning
      const res1 = await dispatchBatch({
        spec: {
          batch_id: 'auth-warn-01',
          tasks: [{ task_id: 't1', goal: 'Task 1', account: 'a1', write_scope: ['src/t1.mjs'] }],
        },
        cwd: tmpDir,
        authFile,
        sendFn: async (_roomId, _prompt, opts) => {
          if (opts.account === 'a1') {
            const err = new Error('Auth expired');
            err.status = 401;
            err.code = 'AUTH_EXPIRED';
            throw err;
          }
          return { id: 'msg-w1', created_at: new Date().toISOString() };
        },
      });
      assert.equal(res1.ok, true);
      assert.equal(res1.warnings?.length, 1);
      assert.equal(res1.warnings[0].account, 'a1');
      assert.equal(res1.warnings[0].code, 'AUTH_EXPIRED');
      assert.equal(res1.warnings[0].action, 'failover');

      // Second batch while a1 is in AUTH_EXPIRED cooldown -> reports skipped warning upfront
      const res2 = await dispatchBatch({
        spec: {
          batch_id: 'auth-warn-02',
          tasks: [{ task_id: 't2', goal: 'Task 2', write_scope: ['src/t2.mjs'] }],
        },
        cwd: tmpDir,
        authFile,
        sendFn: async () => ({ id: 'msg-w2', created_at: new Date().toISOString() }),
      });
      assert.equal(res2.ok, true);
      assert.equal(res2.warnings?.length, 1);
      assert.equal(res2.warnings[0].account, 'a1');
      assert.equal(res2.warnings[0].code, 'AUTH_EXPIRED');
      assert.equal(res2.warnings[0].action, 'skipped');
    } finally {
      clearCooldown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('merges Set-Cookie rotations, deletes expired cookies, and supports combined --file + --cookie-file addAccount', async () => {
    const merged = mergeSetCookies('a=1; __Secure-next-auth.session-token=old_tok; drop=yes', [
      '__Secure-next-auth.session-token=new_tok; Path=/; HttpOnly; Secure',
      'drop=bye; Max-Age=0; Path=/',
      'cf_clearance=fresh_cf; Path=/',
    ]);
    assert.equal(
      merged,
      'a=1; __Secure-next-auth.session-token=new_tok; cf_clearance=fresh_cf',
    );

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-cookie-refresh-'));
    const authFile = path.join(tmpDir, 'auth.json');
    const sessionFile = path.join(tmpDir, 'session.json');
    const cookieFile = path.join(tmpDir, 'cookies.json');
    try {
      const oldToken = makeFutureJwt('acct-rot-1', 'rot@example.com');
      const newToken = makeFutureJwt('acct-rot-1', 'rot@example.com');
      await fsp.writeFile(sessionFile, JSON.stringify({ accessToken: oldToken }), 'utf8');
      await fsp.writeFile(
        cookieFile,
        JSON.stringify([
          { name: '__Secure-next-auth.session-token', value: 'sess_v1' },
          { name: '_account', value: 'acct-rot-1' },
        ]),
        'utf8',
      );

      const added = await addAccount(
        { name: 'rot', file: sessionFile, cookieFile, roomId: 'room-rot' },
        { authFile },
      );
      assert.equal(added.hasAccessToken, true);
      assert.equal(added.hasCookies, true);
      assert.equal(added.roomId, 'room-rot');

      const refreshed = await refreshSession('rot', {
        authFile,
        fetchFn: async () => ({
          ok: true,
          status: 200,
          headers: {
            getSetCookie: () => [
              '__Secure-next-auth.session-token=sess_v2; Path=/; HttpOnly; Secure',
            ],
          },
          json: async () => ({ accessToken: newToken, account: { id: 'acct-rot-1' } }),
        }),
      });
      assert.equal(refreshed.accessToken, newToken);
      assert.ok(refreshed.cookies.includes('__Secure-next-auth.session-token=sess_v2'));

      const persisted = loadAuthStore({ authFile });
      assert.ok(
        persisted.accounts.rot.cookies.includes('__Secure-next-auth.session-token=sess_v2'),
      );
      assert.ok(persisted.accounts.rot.cookies.includes('_account=acct-rot-1'));
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('file-bus (shared.md, bidirectional report_file, retry-batch)', () => {
  it('writes shared.md from shared_context + --shared-file, wires report_file, and surfaces report_files on watchBatch', async () => {
    clearCooldown();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-filebus-'));
    const authFile = path.join(tmpDir, 'auth.json');
    const externalShared = path.join(tmpDir, 'global-rules.md');
    const specFile = path.join(tmpDir, 'spec.json');
    try {
      await addAccount(
        { name: 'acc1', token: makeFutureJwt('acct-fb1'), roomId: 'room-fb1', maxConcurrency: 5 },
        { authFile },
      );
      await fsp.writeFile(externalShared, '# Global Rules\n- Keep zero dependencies.\n', 'utf8');
      const spec = {
        batch_id: 'fb-01',
        shared_context: 'All modules must export ESM named functions.',
        tasks: [
          { task_id: 'T01', title: 'Audit A', goal: 'Audit A', write_scope: [] },
          { task_id: 'T02', title: 'Audit B', goal: 'Audit B', write_scope: [] },
        ],
      };
      await fsp.writeFile(specFile, JSON.stringify(spec), 'utf8');

      // CLI dry-run with --shared-file
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          CLI_PATH,
          'dispatch-batch',
          '--spec',
          specFile,
          '--cwd',
          tmpDir,
          '--shared-file',
          externalShared,
          '--dry-run',
        ],
        { env: { ...process.env, DOT_BRIDGE_AUTH_FILE: authFile } },
      );
      const drySummary = JSON.parse(stdout);
      assert.equal(drySummary.ok, true);
      assert.ok(drySummary.shared_file);

      const sharedText = await fsp.readFile(drySummary.shared_file, 'utf8');
      assert.match(sharedText, /Keep zero dependencies/);
      assert.match(sharedText, /All modules must export ESM named functions/);

      const prompt = drySummary.dispatches[0].prompt;
      assert.ok(prompt.includes(`Shared Context: "${drySummary.shared_file}"`));
      assert.match(prompt, /report_file=".*T01\.md"/);
      assert.match(prompt, /report_file=".*T02\.md"/);

      const { tasksDir, resultsDir } = getBatchPaths(tmpDir, 'fb-01');
      const t01Contract = await fsp.readFile(path.join(tasksDir, 'T01.md'), 'utf8');
      assert.ok(t01Contract.includes(drySummary.shared_file));
      assert.ok(t01Contract.includes(path.join(resultsDir, 'T01.md')));

      // Real dispatch + write receipts + T01.md report
      await dispatchBatch({
        spec,
        cwd: tmpDir,
        sharedFile: externalShared,
        authFile,
        sendFn: async () => ({ id: 'msg-fb-1', created_at: new Date().toISOString() }),
      });

      await fsp.writeFile(path.join(resultsDir, 'T01.md'), '# Detailed Audit A\nAll clear.\n', 'utf8');
      await fsp.writeFile(
        path.join(resultsDir, 'T01.json'),
        JSON.stringify({
          task_id: 'T01',
          status: 'COMPLETED',
          files_changed: [],
          verification: { exit_code: 0 },
          summary: 'See T01.md',
        }),
        'utf8',
      );
      await fsp.writeFile(
        path.join(resultsDir, 'T02.json'),
        JSON.stringify({
          task_id: 'T02',
          status: 'COMPLETED',
          files_changed: [],
          verification: { exit_code: 0 },
          summary: 'Clean',
        }),
        'utf8',
      );

      const seenEvents = [];
      const watched = await watchBatch({
        batchId: 'fb-01',
        cwd: tmpDir,
        strict: true,
        timeoutMs: 3000,
        pollMs: 25,
        onReceipt: (ev) => seenEvents.push(ev),
      });

      assert.equal(watched.event, 'batch_complete');
      assert.equal(watched.review_required, true);
      assert.equal(watched.report_files?.T01, path.join(resultsDir, 'T01.md'));
      assert.equal(watched.report_files?.T02, undefined);
      const t01Ev = seenEvents.find((e) => e.task_id === 'T01');
      assert.equal(t01Ev?.report_path, path.join(resultsDir, 'T01.md'));
    } finally {
      clearCooldown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('retries only missing, failed, and unsent tasks while preserving completed ones and clearing stale receipts', async () => {
    clearCooldown();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dot-bridge-retry-'));
    const authFile = path.join(tmpDir, 'auth.json');
    try {
      await addAccount(
        { name: 'acc1', token: makeFutureJwt('acct-rt1'), roomId: 'room-rt1', maxConcurrency: 1 },
        { authFile },
      );

      // Wave 1 (T1) succeeds, wave 2 (T2) succeeds, wave 3 (T3) hits 429 -> partial manifest with unsent T3
      let calls = 0;
      const baseMs = Date.now() - 10000;
      await assert.rejects(
        () =>
          dispatchBatch({
            spec: {
              batch_id: 'retry-01',
              shared_context: 'Shared retry rule.',
              tasks: [
                { task_id: 'T1', goal: 'Done task', write_scope: ['src/t1.mjs'] },
                { task_id: 'T2', goal: 'Blocked task', write_scope: ['src/t2.mjs'] },
                { task_id: 'T3', goal: 'Unsent task', write_scope: ['src/t3.mjs'] },
              ],
            },
            cwd: tmpDir,
            authFile,
            sendFn: async () => {
              calls++;
              if (calls === 3) {
                const err = new Error('Rate limited');
                err.status = 429;
                err.code = 'RATE_LIMITED';
                err.retryAfterMs = 60;
                throw err;
              }
              return { id: `msg-${calls}`, created_at: new Date(baseMs + calls * 1000).toISOString() };
            },
          }),
        { code: 'NO_HEALTHY_ACCOUNTS' },
      );

      await new Promise((r) => setTimeout(r, 80));
      clearCooldown();
      const { resultsDir, manifestFile } = getBatchPaths(tmpDir, 'retry-01');
      // T1 completed, T2 blocked with a stale report, T3 unsent
      await fsp.writeFile(
        path.join(resultsDir, 'T1.json'),
        JSON.stringify({
          task_id: 'T1',
          status: 'COMPLETED',
          files_changed: ['src/t1.mjs'],
          verification: { exit_code: 0 },
          summary: 'T1 ok',
        }),
        'utf8',
      );
      await fsp.writeFile(
        path.join(resultsDir, 'T2.json'),
        JSON.stringify({ task_id: 'T2', status: 'BLOCKED', summary: 'old fail' }),
        'utf8',
      );
      await fsp.writeFile(path.join(resultsDir, 'T2.md'), 'stale report', 'utf8');

      // Dry-run retry must not delete T2.json or T2.md
      const dryRetry = await retryBatch({
        batchId: 'retry-01',
        cwd: tmpDir,
        dryRun: true,
        authFile,
      });
      assert.deepEqual(dryRetry.retried_task_ids, ['T2', 'T3']);
      assert.deepEqual(dryRetry.skipped_task_ids, ['T1']);
      assert.ok(dryRetry.dispatches[0].prompt.includes('Shared Context:'));
      await fsp.access(path.join(resultsDir, 'T2.json'));
      await fsp.access(path.join(resultsDir, 'T2.md'));

      // Real retry re-dispatches T2 & T3, clears stale T2 files, and heals partial manifest
      const retryTs = new Date().toISOString();
      const sentPrompts = [];
      const realRetry = await retryBatch({
        batchId: 'retry-01',
        cwd: tmpDir,
        authFile,
        sendFn: async (_roomId, prompt) => {
          sentPrompts.push(prompt);
          return { id: `retry-msg-${sentPrompts.length}`, created_at: retryTs };
        },
      });
      assert.deepEqual(realRetry.retried_task_ids, ['T2', 'T3']);
      assert.deepEqual(realRetry.skipped_task_ids, ['T1']);
      await assert.rejects(() => fsp.access(path.join(resultsDir, 'T2.json')), { code: 'ENOENT' });
      await assert.rejects(() => fsp.access(path.join(resultsDir, 'T2.md')), { code: 'ENOENT' });

      const updatedManifest = JSON.parse(await fsp.readFile(manifestFile, 'utf8'));
      assert.equal(updatedManifest.partial, undefined);
      assert.equal(updatedManifest.unsent_task_ids, undefined);
      assert.deepEqual(
        updatedManifest.tasks.map((t) => t.task_id),
        ['T1', 'T2', 'T3'],
      );
      // Old T2 wave should have been superseded so old refusals cannot trip watchBatch
      assert.equal(
        updatedManifest.accounts.filter((a) => !a.retry && a.task_ids.includes('T2')).length,
        0,
      );

      // Write fresh receipts for T2 & T3 -> strict watch passes cleanly
      await fsp.writeFile(
        path.join(resultsDir, 'T2.json'),
        JSON.stringify({
          task_id: 'T2',
          status: 'COMPLETED',
          files_changed: ['src/t2.mjs'],
          verification: { exit_code: 0 },
          summary: 'T2 ok',
        }),
        'utf8',
      );
      await fsp.writeFile(
        path.join(resultsDir, 'T3.json'),
        JSON.stringify({
          task_id: 'T3',
          status: 'COMPLETED',
          files_changed: ['src/t3.mjs'],
          verification: { exit_code: 0 },
          summary: 'T3 ok',
        }),
        'utf8',
      );

      const watched = await watchBatch({
        batchId: 'retry-01',
        cwd: tmpDir,
        strict: true,
        timeoutMs: 2000,
        pollMs: 25,
      });
      assert.equal(watched.event, 'batch_complete');
      assert.equal(watched.review_required, true);
      assert.equal(watched.completed, 3);

      // Retrying again when all completed returns empty retried_task_ids
      const noopRetry = await retryBatch({ batchId: 'retry-01', cwd: tmpDir, authFile });
      assert.deepEqual(noopRetry.retried_task_ids, []);
      assert.deepEqual(noopRetry.skipped_task_ids, ['T1', 'T2', 'T3']);
    } finally {
      clearCooldown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects --shared-file outside dispatch-batch and --tasks outside retry-batch', async () => {
    for (const badArgs of [
      [CLI_PATH, 'dots', '--shared-file', 'a.md'],
      [CLI_PATH, 'watch-batch', '--batch', 'b1', '--tasks', 'T1'],
    ]) {
      let e = null;
      try {
        await execFileAsync(process.execPath, badArgs);
      } catch (err) {
        e = err;
      }
      assert.ok(e);
      assert.equal(JSON.parse(e.stderr.trim()).code, 'INVALID_ARGS');
    }
  });
});
