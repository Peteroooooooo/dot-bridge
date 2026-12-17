#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  importAuthFromFile,
  getAuthStatus,
  refreshSession,
  listAccounts,
  addAccount,
  useAccount,
  removeAccount,
} from './auth.mjs';
import {
  listDots,
  sendMessage,
  getMessages,
  waitForDotMessages,
} from './client.mjs';
import {
  dispatchTask,
  waitForTask,
  dispatchBatch,
  retryBatch,
  watchBatch,
  wrapRelayPrompt,
} from './bridge.mjs';

const HELP_TEXT = `dot-bridge - Pure HTTP CLI and atomic file mailbox for ChatGPT Dots

Usage:
  dot-bridge auth list
  dot-bridge auth add --name <name> [--token <jwt>] [--cookie-file <path>] [--file <json>] [--account-id <id>] [--room <roomId>] [--max-concurrency <n>]
  dot-bridge auth use --name <name>
  dot-bridge auth remove --name <name>
  dot-bridge auth import <file> [--account <name>]
  dot-bridge auth status [--account <name>]
  dot-bridge auth refresh [--account <name>]
  dot-bridge dots [--account <name>] [--limit <N>]
  dot-bridge messages --room <id> [--account <name>] [--limit <N>]
  dot-bridge send --room <id> (--text <msg> | --text-file <path>) [--model <hint>] [--raw] [--account <name>] [--wait] [--timeout <sec>]
  dot-bridge dispatch --room <id> --worktree <dir> --task-file <path> [--task-id <id>] [--model <hint>] [--account <name>] [--wait] [--jsonl] [--timeout <sec>]
  dot-bridge wait --room <id> --worktree <dir> --task-id <id> --after <iso> [--account <name>] [--jsonl] [--timeout <sec>]
  dot-bridge dispatch-batch [--spec <path-to-json>] [--cwd <dir>] [--shared-file <path>] [--accounts <a,b>] [--room <roomId>] [--dry-run]
  dot-bridge retry-batch --batch <batch_id> [--cwd <dir>] [--tasks <id1,id2>] [--accounts <a,b>] [--room <roomId>] [--dry-run]
  dot-bridge watch-batch --batch <batch_id> [--cwd <dir>] [--timeout <sec>] [--fallback-chat] [--strict]
  dot-bridge --help

Options:
  --account <name>      Account name in multi-account pool (default: active defaultAccount)
  --accounts <a,b>      Comma-separated account names for batch scheduling
  --name <name>         Account name for auth add/use/remove
  --token <jwt>         Bearer JWT access token
  --cookie-file <path>  Cookie file (raw header or Cookie-Editor JSON)
  --file <json>         JSON credentials file
  --account-id <id>     Explicit chatgpt-account-id header value
  --max-concurrency <n> Max concurrent tasks per account (default: 5)
  --room <id>           Target Dot messaging room ID
  --limit <N>           Maximum items to fetch
  --text <msg>          Message text to send (wrapped in Astra Ultra relay by default)
  --text-file <path>    Read message text from UTF-8 file
  --model <hint>        Target lead subagent model hint (default: "Astra 6.2 Ultra")
  --raw                 On send, bypass relay wrapper and send raw text to Dot main chat
  --worktree <dir>      Target git worktree containing .agent-bridge/
  --cwd <dir>           Working directory containing .agent-bridge/ (default: cwd)
  --spec <path>         Path to batch JSON spec (or pipe JSON via stdin)
  --shared-file <path>  Optional shared batch context markdown file (copied to shared.md)
  --batch <id>          Batch ID to watch or retry
  --tasks <id1,id2>     Comma-separated task IDs for retry-batch (default: all missing/non-completed)
  --task-file <path>    Path to task markdown file
  --task-id <id>        Task identifier (default: derived from --task-file basename)
  --after <iso>         ISO-8601 timestamp lower bound for Dot replies
  --dry-run             Write batch files and print planned dispatches without sending
  --strict              On watch-batch, validate write scope and successful receipts
  --fallback-chat       Check Dot chat for upfront refusals and fetch messages on watch-batch timeout
  --wait                Wait for Dot reply or task receipt
  --jsonl               Emit compact (<300B) JSON lines for Monitor integration
  --timeout <sec>       Wait timeout in seconds
  -h, --help            Show this help message
`;

const BOOLEAN_FLAGS = new Set(['wait', 'jsonl', 'help', 'h', 'dry-run', 'fallback-chat', 'strict', 'raw']);

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      if (eq !== -1) {
        const key = body.slice(0, eq);
        const val = body.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          const norm = val.trim().toLowerCase();
          if (norm === 'true' || norm === '1') {
            flags[key] = true;
          } else if (norm === 'false' || norm === '0') {
            flags[key] = false;
          } else {
            throw createCliError(`Invalid boolean value for --${key}: ${val}`, 'INVALID_ARGS');
          }
        } else {
          flags[key] = val;
        }
      } else if (BOOLEAN_FLAGS.has(body)) {
        flags[body] = true;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw createCliError(`Missing value for --${body}`, 'INVALID_ARGS');
        }
        flags[body] = next;
        i++;
      }
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, flags };
}

function createCliError(message, code = 'CLI_ERROR') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function requireFlag(flags, name) {
  const val = flags[name];
  if (val === undefined || val === null || val === '' || val === true) {
    throw createCliError(`Missing required flag --${name}`, 'INVALID_ARGS');
  }
  return String(val);
}

function parsePositiveInt(raw, name) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw createCliError(`Invalid --${name}: expected positive integer`, 'INVALID_ARGS');
  }
  return n;
}

function parseTimeoutMs(raw) {
  if (raw === undefined) return undefined;
  const sec = Number(raw);
  if (!Number.isFinite(sec) || sec <= 0) {
    throw createCliError('Invalid --timeout: expected positive number of seconds', 'INVALID_ARGS');
  }
  return Math.round(sec * 1000);
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function truncateUtf8(str, maxBytes) {
  if (typeof str !== 'string') return '';
  const clean = str.replace(/\s+/g, ' ').trim();
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean;
  if (maxBytes <= 3) return '.'.repeat(Math.max(0, maxBytes));
  let end = clean.length;
  while (end > 0) {
    const candidate = `${clean.slice(0, end)}...`;
    const byteLen = Buffer.byteLength(candidate, 'utf8');
    if (byteLen <= maxBytes) return candidate;
    const step = Math.max(1, Math.ceil((byteLen - maxBytes) / 3));
    end = Math.max(0, end - step);
  }
  return '...';
}

export function formatCompactJsonLine(obj, maxBytes = 290) {
  const copy = { ...obj };
  let line = JSON.stringify(copy);
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) return line;

  for (const field of ['preview', 'error', 'report_path', 'receipt_path']) {
    if (typeof copy[field] !== 'string') continue;
    const overhead = Buffer.byteLength(JSON.stringify({ ...copy, [field]: '' }), 'utf8');
    let budget = maxBytes - overhead;
    if (budget <= 4) {
      delete copy[field];
    } else {
      const original = copy[field];
      while (budget > 4) {
        copy[field] = truncateUtf8(original, budget);
        line = JSON.stringify(copy);
        const overflow = Buffer.byteLength(line, 'utf8') - maxBytes;
        if (overflow <= 0) return line;
        budget -= Math.max(1, Math.ceil(overflow / 2));
      }
      delete copy[field];
    }
    line = JSON.stringify(copy);
    if (Buffer.byteLength(line, 'utf8') <= maxBytes) return line;
  }

  return line;
}

function writeJson(data) {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function writeJsonl(obj) {
  process.stdout.write(`${formatCompactJsonLine(obj, 290)}\n`);
}

function writeRawJsonl(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function createJsonlEventEmitter(taskId) {
  return (ev) => {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'progress') {
      writeJsonl({
        event: 'progress',
        task_id: taskId,
        bridge_state: ev.bridge_state ?? 'delegated_running',
        preview: ev.preview ?? '',
      });
    } else if (ev.type === 'poll_error') {
      writeJsonl({
        event: 'poll_error',
        task_id: taskId,
        error: ev.error ?? 'poll_error',
      });
    }
  };
}

function formatTaskResultJsonl(result) {
  if (result.bridge_state === 'ok') {
    return {
      event: 'done',
      bridge_state: 'ok',
      task_id: result.task_id,
      protocol_status: result.protocol_status ?? result.receipt?.status ?? 'UNKNOWN',
      receipt_path: result.receipt_path,
    };
  }
  if (result.bridge_state === 'web_reply_fallback') {
    return {
      event: 'done',
      bridge_state: 'web_reply_fallback',
      task_id: result.task_id,
      preview: result.latest_reply ?? '',
    };
  }
  if (result.bridge_state === 'timeout') {
    return {
      event: 'done',
      bridge_state: 'timeout',
      task_id: result.task_id,
      messages_count: Array.isArray(result.messages) ? result.messages.length : 0,
    };
  }
  return {
    event: result.bridge_state ?? 'dispatched',
    bridge_state: result.bridge_state ?? 'dispatched',
    task_id: result.task_id,
    room_id: result.room_id,
    created_at: result.created_at,
  };
}

function deriveTaskId(taskFile) {
  const base = path.basename(taskFile, path.extname(taskFile)).trim();
  return base || `task-${Date.now()}`;
}

async function runAuth(subArgs, flags) {
  const sub = subArgs[0];
  if (sub === 'list') {
    writeJson(listAccounts());
    return;
  }
  if (sub === 'add') {
    const name = requireFlag(flags, 'name');
    const maxConcurrency = parsePositiveInt(flags['max-concurrency'], 'max-concurrency');
    const summary = await addAccount({
      name,
      token: flags.token,
      cookieFile: flags['cookie-file'],
      file: flags.file,
      accountId: flags['account-id'],
      roomId: flags.room,
      maxConcurrency,
    });
    writeJson(summary);
    return;
  }
  if (sub === 'use') {
    const name = requireFlag(flags, 'name');
    writeJson(useAccount(name));
    return;
  }
  if (sub === 'remove') {
    const name = requireFlag(flags, 'name');
    writeJson(removeAccount(name));
    return;
  }
  if (sub === 'import') {
    const file = subArgs[1];
    if (!file) {
      throw createCliError('Usage: dot-bridge auth import <file> [--account <name>]', 'INVALID_ARGS');
    }
    const summary = await importAuthFromFile(file, { account: flags.account });
    writeJson(summary);
    return;
  }
  if (sub === 'status') {
    writeJson(getAuthStatus({ account: flags.account }));
    return;
  }
  if (sub === 'refresh') {
    await refreshSession(flags.account);
    writeJson(getAuthStatus({ account: flags.account }));
    return;
  }
  throw createCliError(
    `Unknown auth subcommand: ${sub ?? '(none)'}. Expected list, add, use, remove, import, status, or refresh.`,
    'INVALID_ARGS',
  );
}

async function runDots(flags) {
  const limit = parsePositiveInt(flags.limit, 'limit') ?? 20;
  const dots = await listDots(limit, { account: flags.account });
  const summary = dots.map((d) => ({
    dot_id: d.dot_id,
    name: d.name,
    room_id: d.room_id,
    status: d.status,
  }));
  writeJson(summary);
}

async function runMessages(flags) {
  const roomId = requireFlag(flags, 'room');
  const limit = parsePositiveInt(flags.limit, 'limit') ?? 32;
  const messages = await getMessages(roomId, limit, { account: flags.account });
  writeJson(messages);
}

async function runSend(flags) {
  const roomId = requireFlag(flags, 'room');
  if (flags['text-file'] !== undefined && flags.text !== undefined) {
    throw createCliError('Cannot specify both --text and --text-file', 'INVALID_ARGS');
  }
  let text;
  if (flags['text-file'] !== undefined) {
    const filePath = requireFlag(flags, 'text-file');
    text = fs.readFileSync(path.resolve(filePath), 'utf8');
  } else {
    text = requireFlag(flags, 'text');
  }

  const timeoutMs = flags.wait ? (parseTimeoutMs(flags.timeout) ?? 60000) : null;
  const payload = flags.raw ? text : wrapRelayPrompt(text, { modelHint: flags.model });
  const sent = await sendMessage(roomId, payload, { account: flags.account });
  if (!flags.wait) {
    writeJson(sent);
    return;
  }
  const replies = await waitForDotMessages(roomId, sent.created_at, {
    timeoutMs,
    account: flags.account,
  });
  writeJson({ sent, replies });
}

async function runDispatch(flags) {
  const roomId = requireFlag(flags, 'room');
  const worktree = path.resolve(requireFlag(flags, 'worktree'));
  const taskFile = path.resolve(requireFlag(flags, 'task-file'));
  const taskId = flags['task-id'] ? String(flags['task-id']) : deriveTaskId(taskFile);
  const wait = Boolean(flags.wait);
  const jsonl = Boolean(flags.jsonl);
  const timeoutMs = parseTimeoutMs(flags.timeout);

  const result = await dispatchTask({
    roomId,
    worktree,
    taskId,
    taskFile,
    modelHint: flags.model,
    wait,
    timeoutMs,
    account: flags.account,
    onEvent: jsonl ? createJsonlEventEmitter(taskId) : undefined,
  });

  if (jsonl) {
    writeJsonl(formatTaskResultJsonl(result));
  } else {
    writeJson(result);
  }

  if (result.bridge_state === 'timeout') {
    process.exitCode = 124;
  }
}

async function runWait(flags) {
  const roomId = requireFlag(flags, 'room');
  const worktree = path.resolve(requireFlag(flags, 'worktree'));
  const taskId = requireFlag(flags, 'task-id');
  const afterIso = requireFlag(flags, 'after');
  const jsonl = Boolean(flags.jsonl);
  const timeoutMs = parseTimeoutMs(flags.timeout);

  const result = await waitForTask({
    roomId,
    worktree,
    taskId,
    afterIso,
    timeoutMs,
    account: flags.account,
    onEvent: jsonl ? createJsonlEventEmitter(taskId) : undefined,
  });

  if (jsonl) {
    writeJsonl(formatTaskResultJsonl(result));
  } else {
    writeJson(result);
  }

  if (result.bridge_state === 'timeout') {
    process.exitCode = 124;
  }
}

async function runDispatchBatch(flags) {
  let rawSpec;
  if (flags.spec !== undefined) {
    const specPath = path.resolve(requireFlag(flags, 'spec'));
    rawSpec = fs.readFileSync(specPath, 'utf8');
  } else {
    rawSpec = await readStdinText();
  }

  let spec;
  try {
    spec = JSON.parse(rawSpec);
  } catch (err) {
    throw createCliError(`Invalid batch spec JSON: ${err?.message ?? err}`, 'INVALID_BATCH_SPEC');
  }

  const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const accounts = flags.accounts
    ? String(flags.accounts)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const sharedFile = flags['shared-file'] ? path.resolve(requireFlag(flags, 'shared-file')) : undefined;
  const roomId = flags.room ? String(flags.room) : undefined;
  const dryRun = Boolean(flags['dry-run']);

  const summary = await dispatchBatch({
    spec,
    cwd,
    sharedFile,
    accounts,
    roomId,
    dryRun,
  });
  writeJson(summary);
}

async function runRetryBatch(flags) {
  const batchId = requireFlag(flags, 'batch');
  const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const taskIds = flags.tasks
    ? String(flags.tasks)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const accounts = flags.accounts
    ? String(flags.accounts)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const roomId = flags.room ? String(flags.room) : undefined;
  const dryRun = Boolean(flags['dry-run']);

  const summary = await retryBatch({
    batchId,
    cwd,
    taskIds,
    accounts,
    roomId,
    dryRun,
  });
  writeJson(summary);
}

async function runWatchBatch(flags) {
  const batchId = requireFlag(flags, 'batch');
  const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const timeoutMs = parseTimeoutMs(flags.timeout) ?? 1500000;
  const fallbackChat = Boolean(flags['fallback-chat']);

  const result = await watchBatch({
    batchId,
    cwd,
    timeoutMs,
    fallbackChat,
    strict: Boolean(flags.strict),
    onReceipt: (ev) => writeJsonl(ev),
  });

  writeRawJsonl(result);
  if (result.event !== 'batch_complete') {
    process.exitCode = 1;
  }
}

async function main() {
  const { positionals, flags } = parseCliArgs(process.argv.slice(2));
  const [command, ...rest] = positionals;

  if (flags.help || !command || command === 'help') {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (flags.account !== undefined && !String(flags.account).trim()) {
    throw createCliError('Invalid --account: value cannot be empty', 'INVALID_ARGS');
  }

  if (flags.strict !== undefined && command !== 'watch-batch') {
    throw createCliError('--strict requires watch-batch.', 'INVALID_ARGS');
  }

  if (flags.raw !== undefined && command !== 'send') {
    throw createCliError('--raw requires send.', 'INVALID_ARGS');
  }

  if (flags['shared-file'] !== undefined && command !== 'dispatch-batch') {
    throw createCliError('--shared-file requires dispatch-batch.', 'INVALID_ARGS');
  }

  if (flags.tasks !== undefined && command !== 'retry-batch') {
    throw createCliError('--tasks requires retry-batch.', 'INVALID_ARGS');
  }

  switch (command) {
    case 'auth':
      await runAuth(rest, flags);
      break;
    case 'dots':
      await runDots(flags);
      break;
    case 'messages':
      await runMessages(flags);
      break;
    case 'send':
      await runSend(flags);
      break;
    case 'dispatch':
      await runDispatch(flags);
      break;
    case 'wait':
      await runWait(flags);
      break;
    case 'dispatch-batch':
      await runDispatchBatch(flags);
      break;
    case 'retry-batch':
      await runRetryBatch(flags);
      break;
    case 'watch-batch':
      await runWatchBatch(flags);
      break;
    default:
      throw createCliError(`Unknown command: ${command}. Run with --help for usage.`, 'INVALID_ARGS');
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const argvPath = path.resolve(process.argv[1]);
  const selfPath = fileURLToPath(import.meta.url);
  return process.platform === 'win32'
    ? argvPath.toLowerCase() === selfPath.toLowerCase()
    : argvPath === selfPath;
})();

if (isMain) {
  main().catch((err) => {
    const payload = {
      ok: false,
      code: err?.code ?? 'ERROR',
      error: err?.message ?? String(err),
    };
    if (err?.status !== undefined) {
      payload.status = err.status;
    }
    if (err?.conflicts !== undefined) {
      payload.conflicts = err.conflicts;
    }
    if (err?.partial_manifest_path !== undefined) {
      payload.partial_manifest_path = err.partial_manifest_path;
      payload.dispatched_task_ids = err.dispatched_task_ids;
      payload.unsent_task_ids = err.unsent_task_ids;
    }
    process.stderr.write(`${JSON.stringify(payload)}\n`);
    process.exitCode = err?.code === 'TIMEOUT' ? 124 : 1;
  });
}
