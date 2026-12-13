import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addAccount } from '../src/auth.mjs';
import { dispatchBatch, getBatchPaths, watchBatch } from '../src/bridge.mjs';
import { assessReceipts, validateStrictTasks } from '../src/strict.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const exec = promisify(execFile);
const task = { task_id: 't1', goal: 'Test', write_scope: ['src/lib'] };
const success = {
  task_id: 't1', status: 'COMPLETED', files_changed: ['src/lib/a.js'],
  summary: 'Done', verification: { exit_code: 0 },
};

async function fixture(t, maxConcurrency = 1) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dot-strict-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const authFile = path.join(cwd, 'mock.json');
  await addAccount({ name: 'solo', roomId: 'test', token: 'placeholder', maxConcurrency }, { authFile });
  const batchId = 'strict-1';
  const spec = { batch_id: batchId, tasks: [task] };
  const calls = [];
  const sendFn = async (room, text) => {
    calls.push({ room, text });
    return { id: 'test-message' };
  };
  const options = { cwd, authFile, strict: true, spec, sendFn };
  const paths = getBatchPaths(cwd, batchId);
  const watch = (flags = [], env = {}) => exec(process.execPath,
    [cli, 'watch-batch', '--batch', batchId, '--cwd', cwd, '--timeout', '1', ...flags],
    { env: { ...process.env, DOT_BRIDGE_AUTH_FILE: authFile, ...env } });
  const write = r => fs.writeFile(path.join(paths.resultsDir, 't1.json'), JSON.stringify(r));
  return { options, calls, paths, watch, write, batchId };
}

it('blocks paths outside the portable relative scope, including Windows paths on Linux', () => {
  for (const name of ['../x', 'src/../x', 'C:\\x', '\\\\server\\x', '/tmp/x', '.git/config',
    'src/.SeCrEtS/x', '.agent-bridge/results', 'src/*', ' .', '', null]) {
    assert.throws(() => validateStrictTasks([{ ...task, write_scope: [name] }]), { code: 'INVALID_WRITE_SCOPE' });
  }
  validateStrictTasks([{ ...task, write_scope: [] }, task]);
});

it('rejects extra tasks before writing a manifest or sending, even for a dry run', async t => {
  const { options, calls, paths } = await fixture(t);
  options.spec.tasks.push({ task_id: 't2', write_scope: [] });
  for (const dryRun of [true, false]) {
    await assert.rejects(dispatchBatch({ ...options, dryRun }), { code: 'BATCH_CAPACITY_EXCEEDED' });
  }
  assert.equal(calls.length, 0);
  await assert.rejects(fs.access(paths.manifestFile), { code: 'ENOENT' });
});

it('requires a single account and honors the hard wave limit', async t => {
  const { options, calls } = await fixture(t, 10);
  await addAccount({ name: 'other', roomId: 'two', token: 'placeholder' }, { authFile: options.authFile });
  await assert.rejects(dispatchBatch(options), { code: 'STRICT_ACCOUNT_REQUIRED' });
  options.accounts = ['solo', 'missing'];
  await assert.rejects(dispatchBatch(options), { code: 'STRICT_ACCOUNT_REQUIRED' });
  options.accounts = ['solo'];
  options.spec.tasks = Array.from({ length: 7 }, (_, i) => ({ task_id: `t${i}`, write_scope: [] }));
  await assert.rejects(dispatchBatch(options), { code: 'BATCH_CAPACITY_EXCEEDED' });
  assert.equal(calls.length, 0);
});

it('applies --strict to CLI previews and rejects unsafe paths before writing', async t => {
  const { options, paths } = await fixture(t);
  const specFile = path.join(options.cwd, 'spec.json');
  const preview = () => exec(process.execPath, [cli, 'dispatch-batch', '--strict', '--dry-run',
    '--cwd', options.cwd, '--spec', specFile, '--accounts', 'solo'],
    { env: { ...process.env, DOT_BRIDGE_AUTH_FILE: options.authFile } });
  await fs.writeFile(specFile, JSON.stringify({ tasks: [{ ...task, write_scope: ['../escape'] }] }));
  await assert.rejects(preview(), err => err.code === 1 && err.stderr.includes('INVALID_WRITE_SCOPE'));
  await assert.rejects(fs.access(path.join(options.cwd, '.agent-bridge')), { code: 'ENOENT' });
  await fs.writeFile(specFile, JSON.stringify(options.spec));
  await preview();
  const manifest = JSON.parse(await fs.readFile(paths.manifestFile, 'utf8'));
  assert.equal(manifest.strict, true);
  assert.equal(manifest.dry_run, true);
});

it('prefers an explicit model and rejects preview manifests in strict mode', async t => {
  const { options, batchId } = await fixture(t);
  options.spec.model_hint = 'Custom model';
  const plan = await dispatchBatch({ ...options, dryRun: true });
  assert.match(plan.dispatches[0].prompt, /Custom model/);
  const result = await watchBatch({ cwd: options.cwd, batchId });
  assert.equal(result.event, 'batch_failed');
});

it('persists strict mode, accepts scoped paths and signals independent review', async t => {
  const { options, calls, watch, write } = await fixture(t);
  await dispatchBatch(options);
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /current available model/);
  await write({ ...success, status: 'LOCAL_FIX_COMPLETED', files_changed: ['src\\lib\\a.js'] });
  const { stdout } = await watch();
  const result = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.equal(result.event, 'batch_complete');
  assert.equal(result.review_required, true);
});

it('returns nonzero for BLOCKED without losing the original receipt', async t => {
  const { options, watch, write } = await fixture(t);
  await dispatchBatch(options);
  await write({ ...success, status: 'BLOCKED' });
  await assert.rejects(watch(), err => {
    const result = JSON.parse(err.stdout.trim().split('\n').at(-1));
    assert.equal(result.event, 'batch_failed');
    assert.equal(result.results.t1.status, 'BLOCKED');
    assert.equal(result.failures[0].code, 'NOT_COMPLETED');
    return err.code === 1;
  });
});

it('can enforce strict checks on legacy manifests without changing default collection', async t => {
  const { options, paths, watch, write } = await fixture(t);
  await dispatchBatch({ ...options, strict: false });
  await write({ ...success, task_id: 'wrong' });
  await watch();
  await assert.rejects(watch(['--strict']), err => err.code === 1 && err.stdout.includes('TASK_ID_MISMATCH'));
  const manifest = JSON.parse(await fs.readFile(paths.manifestFile, 'utf8'));
  await fs.writeFile(paths.manifestFile, JSON.stringify({ ...manifest, partial: true, unsent_task_ids: ['t2'] }));
  await assert.rejects(watch(['--strict']), err => err.code === 1 && err.stdout.includes('INCOMPLETE_MANIFEST'));
});

it('fails closed for invalid evidence, read-only writes and sibling prefix matches', () => {
  for (const change of [{ verification: {} }, { verification: { exit_code: 2 } }, { summary: ' ' },
    { files_changed: null }, { files_changed: ['src/library/a'] }, { files_changed: ['src/lib/../b'] }]) {
    const batch = { results: { t1: { ...success, ...change } } };
    assert.equal(assessReceipts(batch, [task]).event, 'batch_failed');
  }
  const readOnly = { ...task, write_scope: [] };
  assert.equal(assessReceipts({ results: { t1: success } }, [readOnly]).event, 'batch_failed');
});

it('keeps timeout nonzero and never treats missing results as success', async t => {
  const { options, watch } = await fixture(t);
  await dispatchBatch(options);
  await assert.rejects(watch(['--timeout', '0.1']), err => err.code === 1 && err.stdout.includes('batch_timeout'));
});

it('enables proxy settings only on request without leaking invalid proxy values', async t => {
  const { options, watch, write } = await fixture(t);
  await dispatchBatch(options);
  await write(success);
  const env = { NODE_USE_ENV_PROXY: '0', HTTPS_PROXY: 'http://invalid proxy marker', https_proxy: '' };
  await watch(['--use-env-proxy=false'], env);
  await assert.rejects(watch(['--use-env-proxy'], env), err => {
    assert.doesNotMatch(err.stderr, /invalid proxy marker/);
    return err.code === 1 && /INVALID_PROXY|PROXY_UNSUPPORTED/.test(err.stderr);
  });
});
