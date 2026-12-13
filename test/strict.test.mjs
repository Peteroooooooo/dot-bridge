import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBatchPaths, watchBatch } from '../src/bridge.mjs';
import { assessReceipts, validateStrictTasks } from '../src/strict.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const exec = promisify(execFile);
const task = { task_id: 't1', write_scope: ['src/lib/'] };
const success = {
  task_id: 't1', status: 'COMPLETED', files_changed: ['src/lib/a.js'],
  summary: 'Done', verification: { exit_code: 0 },
};

async function fixture(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dot-strict-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const batchId = 'strict-1';
  const paths = getBatchPaths(cwd, batchId);
  await fs.mkdir(paths.tasksDir, { recursive: true });
  await fs.mkdir(paths.resultsDir, { recursive: true });
  const manifest = (overrides = {}) => fs.writeFile(paths.manifestFile, JSON.stringify({
    batch_id: batchId, tasks: [task], accounts: [{ account: 'one', task_ids: ['t1'] }], ...overrides,
  }));
  const write = async (id, receipt) => {
    const file = path.join(paths.resultsDir, id + '.json');
    await fs.writeFile(file + '.tmp', JSON.stringify(receipt));
    await fs.rename(file + '.tmp', file);
  };
  const watchCli = (flags = [], timeout = '1') => exec(process.execPath,
    [cli, 'watch-batch', '--batch', batchId, '--cwd', cwd, '--timeout', timeout, ...flags],
    { env: { ...process.env, DOT_BRIDGE_AUTH_FILE: path.join(cwd, 'unused-auth.json') } });
  const watch = overrides => watchBatch({ cwd, batchId, strict: true, timeoutMs: 1500, pollMs: 20, ...overrides });
  return { paths, manifest, write, watchCli, watch };
}

const terminal = stdout => JSON.parse(stdout.trim().split('\n').at(-1));
const assess = (receipt, scope = task.write_scope, opts) =>
  assessReceipts({ event: 'batch_complete', results: { t1: receipt } },
    [{ ...task, write_scope: scope }], opts);
const badExit = code => err => {
  assert.equal(err.code, 1);
  assert.equal(err.stderr, '');
  const result = terminal(err.stdout);
  assert.equal(result.event, 'batch_failed');
  assert.equal(result.code ?? result.failures[0].code, code);
  return true;
};

it('strict watch accepts successful single-account and multi-account batches', async t => {
  const { manifest, write, watch } = await fixture(t);
  await manifest();
  await write('t1', success);
  assert.equal((await watch()).review_required, true);
  await manifest({
    tasks: [task, { task_id: 't2', write_scope: [] }],
    accounts: [{ account: 'one', task_ids: ['t1'] }, { account: 'two', task_ids: ['t2'] }],
  });
  await write('t2', { ...success, task_id: 't2', status: 'LOCAL_FIX_COMPLETED', files_changed: [] });
  const result = await watch();
  assert.equal(result.event, 'batch_complete');
  assert.equal(result.review_required, true);
  assert.equal(result.completed, 2);
});

it('non-success statuses fail strict CLI but not legacy collection, even with old manifest.strict', async t => {
  const { manifest, write, watchCli } = await fixture(t);
  await manifest({ strict: true });
  for (const status of ['BLOCKED', 'PLAN_DEVIATION']) {
    await write('t1', { ...success, status });
    await assert.rejects(watchCli(['--strict']), err => {
      assert.equal(terminal(err.stdout).results.t1.status, status);
      return badExit('NOT_COMPLETED')(err);
    });
    const result = terminal((await watchCli()).stdout);
    assert.equal(result.event, 'batch_complete');
    assert.equal(result.review_required, undefined);
  }
});

it('rejects empty evidence and nested explicit failure markers', () => {
  for (const verification of [' ', [], {}, { nested: [{ empty: ' ' }] }, { ok: true },
    [{ command: 'test', exitCode: 1 }], { report: { exit_code: 2 }, output: 'details' },
    { output: 'details', report: { code: -1 } }, { exit_codes: [0, 4], output: 'details' },
    { exit_code: '0' }, { exit_code: null, command: 'test' }, { exit_codes: '0', command: 'test' },
    { failed: 1, command: 'test' }, { failed_count: 1, command: 'test' },
    { failures: ['a'], command: 'test' }, { errors: 'none' }, { error_count: 2, command: 'test' },
    { errors: 1, command: 'test' }, { error: 'crashed' }, { error: {}, command: 'test' },
    { fail: true, command: 'test' },
    { result: { ok: false, output: 'details' } }, { passed: false, output: 'details' },
    { success: false, output: 'details' },
    ...['fail', 'FAILED', 'error', 'blocked', 'aborted', 'timeout'].map(status => ({ nested: { status }, logs: 'test' }))]) {
    assert.equal(assess({ ...success, verification }).failures[0].code, 'MISSING_OR_FAILED_VERIFICATION');
  }
  for (const verification of ['ran tests', { checks: [{ command: 'test', exitCode: 0 }] }, { exit_codes: [0, 0] }, { failed: 0, errors: 'none', logs: 'test' }]) {
    assert.equal(assess({ ...success, verification }).review_required, true);
  }
  for (const change of [{ summary: ' ' }, { files_changed: null }, { task_id: 'wrong' }]) {
    assert.equal(assess({ ...success, ...change }).event, 'batch_failed');
  }
});

it('validates portable relative scopes, trailing directory slashes and case policy', () => {
  for (const name of ['../x', 'src/../x', 'C:\\x', '\\\\server\\x', '/', '\\', '/tmp/x', '.git/config',
    'src/.SeCrEtS/x', '.agent-bridge/results', 'src/*', '.', ' .', 'src/a./x', 'src/a /x',
    'src//a', 'src//', '', null]) {
    assert.throws(() => validateStrictTasks([{ ...task, write_scope: [name] }]), { code: 'INVALID_WRITE_SCOPE' });
  }
  for (const tasks of [null, {}, [null], [[]], [{ write_scope: 'src' }]]) {
    assert.throws(() => validateStrictTasks(tasks), { code: 'INVALID_WRITE_SCOPE' });
  }
  validateStrictTasks([task, { write_scope: ['src/', 'src\\lib\\'] }, { write_scope: [] }]);
  const receipt = { ...success, files_changed: ['SRC\\Lib\\a.js'] };
  assert.equal(assess(receipt, task.write_scope, { caseInsensitive: true }).review_required, true);
  assert.equal(assess(receipt, task.write_scope, { caseInsensitive: false }).failures[0].code, 'OUT_OF_SCOPE');
  assert.equal(assess(receipt).event, process.platform === 'win32' ? 'batch_complete' : 'batch_failed');
  for (const file of ['src/library/a', 'src/lib/a/', 'src/lib/../b']) {
    assert.equal(assess({ ...success, files_changed: [file] }).event, 'batch_failed');
  }
  assert.equal(assess(success, []).failures[0].code, 'OUT_OF_SCOPE');
});

it('rejects invalid strict manifests before starting the watcher', async t => {
  const { paths, manifest, watch } = await fixture(t);
  const expectFailure = async code => {
    const result = await watch();
    assert.equal(result.event, 'batch_failed');
    assert.equal(result.batch_id, 'strict-1');
    assert.equal(result.code, code);
  };
  for (const value of [null, [], 1]) {
    await fs.writeFile(paths.manifestFile, JSON.stringify(value));
    await expectFailure('INCOMPLETE_MANIFEST');
  }
  for (const overrides of [{ batch_id: 'other' }, { dry_run: true }, { partial: true },
    { unsent_task_ids: ['t2'] }, { tasks: [] }]) {
    await manifest(overrides);
    await expectFailure('INCOMPLETE_MANIFEST');
  }
  for (const [tasks, code] of [
    [[task, { ...task, task_id: 'T1' }], 'DUPLICATE_TASK_ID'],
    [[{ ...task, write_scope: ['../other'] }], 'INVALID_WRITE_SCOPE'],
    [[{ ...task, task_id: '../other' }], 'INVALID_TASK_ID'],
    [[{ ...task, task_id: 123 }], 'INVALID_TASK_ID'],
  ]) {
    await manifest({ tasks });
    await expectFailure(code);
  }
  await fs.writeFile(paths.manifestFile, '{');
  await expectFailure('INVALID_MANIFEST');
});

it('re-reads a stale wrong-ID receipt replaced atomically before batch settlement', { timeout: 4000 }, async t => {
  const { manifest, write, watch } = await fixture(t);
  await manifest({ tasks: [task, { task_id: 't2', write_scope: [] }] });
  await write('t1', { ...success, task_id: 'wrong' });
  const abort = AbortSignal.timeout(2000);
  const ready = Promise.withResolvers();
  abort.addEventListener('abort', () => ready.reject(abort.reason), { once: true });
  const result = watch({ onReceipt: ev => { if (ev.task_id === 't1') ready.resolve(); } });
  try {
    await ready.promise;
    await write('t1', success);
    await write('t2', { ...success, task_id: 't2', files_changed: [] });
    assert.equal((await result).review_required, true);
  } finally {
    await result.catch(() => {});
  }
});

it('returns nonzero on strict timeout', async t => {
  const { manifest, watchCli } = await fixture(t);
  await manifest();
  await assert.rejects(watchCli(['--strict'], '0.1'),
    err => err.code === 1 && terminal(err.stdout).event === 'batch_timeout');
});

it('rejects strict on non-watch commands before doing any dispatch or network work', async () => {
  for (const [command, flag] of [['dispatch-batch', '--strict'], ['dots', '--strict=false'],
    ['dispatch-batch', '--strict=0']]) {
    await assert.rejects(exec(process.execPath, [cli, command, flag]), err => {
      assert.equal(err.code, 1);
      assert.equal(JSON.parse(err.stderr).code, 'INVALID_ARGS');
      assert.match(err.stderr, /--strict requires watch-batch/);
      return true;
    });
  }
});
