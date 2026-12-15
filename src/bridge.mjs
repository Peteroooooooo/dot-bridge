import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { sendMessage, getMessages } from './client.mjs';
import { validateStrictTasks, assessReceipts } from './strict.mjs';
import {
  buildAccountStates,
  selectAccountsForTasks,
  markCooldown,
} from './pool.mjs';

export const TERMINAL_RE =
  /(?:RECEIPT_WRITTEN|PLAN_DEVIATION|BLOCKED|NEEDS_CLARIFICATION)(?::[\w-]+)?/;

export const REFUSAL_RE =
  /(?:未启动(?:任何)?(?:子代理|任务|批次|并发|执行)|未派发(?:任何)?(?:子代理|任务|批次|并发)|无法执行|拒绝执行|无法验证\s*\d+\s*路并发|cannot\s+dispatch|refused\s+to\s+start)/i;

export const MAX_DOT_SUBAGENTS_PER_WAVE = 6;

const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOENT']);
const RECEIPT_POLL_MS = 3000;
const BATCH_WATCH_POLL_MS = 1000;
const DEFAULT_CHAT_CHECK_INTERVAL_MS = 15000;
export const DEFAULT_MODEL_HINT = 'Astra 6.3 Ultra';
const INVALID_TASK_ID_RE = /[<>:"/\\|?*\x00-\x1f]/;

function isPositiveAckMessage(text) {
  return (
    /\bACK\b/i.test(text) &&
    /(?:已完成|已启动|已派发|已转交|已转发|正在执行|开始执行|直接执行|\bCOMPLETED\b|\bSTARTED\b|\bRUNNING\b)/i.test(text)
  );
}

function isFromDotMessage(msg) {
  return Boolean(msg?.is_dot || msg?.fromDot);
}

function computeWaveSize(accountState) {
  const raw = Number(accountState?.maxConcurrency);
  const base = Number.isInteger(raw) && raw > 0 ? raw : 5;
  return Math.min(Math.max(1, base), MAX_DOT_SUBAGENTS_PER_WAVE);
}

function chunkIntoWaves(items, waveSize) {
  const size = Math.max(1, waveSize);
  const waves = [];
  for (let i = 0; i < items.length; i += size) {
    waves.push(items.slice(i, i + size));
  }
  return waves;
}

function validateTaskId(taskId) {
  const id = String(taskId ?? '');
  if (
    !id ||
    id === '.' ||
    id === '..' ||
    id.includes('..') ||
    INVALID_TASK_ID_RE.test(id) ||
    /[. ]$/.test(id)
  ) {
    const err = new Error(
      `Invalid taskId "${id}": must be a safe single filename component without path separators or Windows-illegal characters`,
    );
    err.code = 'INVALID_TASK_ID';
    throw err;
  }
  return id;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAfterIso(candidateIso, afterIso) {
  if (!afterIso) return true;
  if (!candidateIso) return false;
  const candMs = Date.parse(candidateIso);
  const afterMs = Date.parse(afterIso);
  if (Number.isFinite(candMs) && Number.isFinite(afterMs)) {
    return candMs > afterMs;
  }
  return String(candidateIso) > String(afterIso);
}

function extractMessageText(msg) {
  if (!msg) return '';
  if (typeof msg.text === 'string') return msg.text;
  if (typeof msg.content === 'string') return msg.content;
  if (typeof msg.body === 'string') return msg.body;
  return '';
}

function emitEvent(onEvent, event) {
  if (typeof onEvent !== 'function') return;
  try {
    onEvent(event);
  } catch {
    // Never let observer errors break watchers.
  }
}

async function ensureGitignoreHasBridge(worktree) {
  const gitignorePath = path.join(path.resolve(worktree), '.gitignore');
  try {
    const content = await fsp.readFile(gitignorePath, 'utf8');
    const hasEntry = content
      .split(/\r?\n/)
      .some((line) => /^\s*\/?\.agent-bridge\/?\s*$/.test(line));
    if (!hasEntry) {
      const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
      await fsp.appendFile(gitignorePath, `${prefix}.agent-bridge/\n`, 'utf8');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

export function getBridgePaths(worktree, taskId) {
  const root = path.resolve(worktree, '.agent-bridge');
  const tasksDir = path.join(root, 'tasks');
  const receiptsDir = path.join(root, 'receipts');
  const evidenceDir = path.join(root, 'evidence');
  const id = taskId != null && taskId !== '' ? validateTaskId(taskId) : null;
  const taskFile = id ? path.join(tasksDir, `${id}.md`) : null;
  const receiptFile = id ? path.join(receiptsDir, `${id}.json`) : null;
  return { root, tasksDir, receiptsDir, evidenceDir, taskFile, receiptFile };
}

export async function ensureBridgeDirs(worktree, { updateGitignore = true } = {}) {
  const paths = getBridgePaths(worktree);
  await fsp.mkdir(paths.tasksDir, { recursive: true });
  await fsp.mkdir(paths.receiptsDir, { recursive: true });
  await fsp.mkdir(paths.evidenceDir, { recursive: true });

  if (updateGitignore) {
    await ensureGitignoreHasBridge(worktree);
  }

  return paths;
}

export function getBatchPaths(cwd, batchId) {
  const safeBatchId = validateTaskId(batchId);
  const root = path.resolve(cwd, '.agent-bridge');
  const batchesDir = path.join(root, 'batches');
  const batchDir = path.join(batchesDir, safeBatchId);
  const tasksDir = path.join(batchDir, 'tasks');
  const sharedFile = path.join(batchDir, 'shared.md');
  const manifestFile = path.join(batchDir, 'manifest.json');
  const resultsDir = path.join(root, 'results', safeBatchId);
  return { root, batchesDir, batchDir, tasksDir, sharedFile, manifestFile, resultsDir };
}

export async function readReceiptWithRetry(receiptFile, retries = 5, delayMs = 60) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const raw = await fsp.readFile(receiptFile, 'utf8');
      const cleaned = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      const parsed = JSON.parse(cleaned);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SyntaxError('Receipt JSON must be an object');
      }
      return parsed;
    } catch (err) {
      lastErr = err;
      const retryable =
        err instanceof SyntaxError || RETRYABLE_FS_CODES.has(err?.code);
      if (!retryable || attempt === retries) {
        throw err;
      }
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

const ASTRA_EXECUTION_RULES = [
  '4. Reality over plan: fix minor in-scope deviations (without changing locked public API/protocol/deps) and continue; if forced out of scope, touching locked API/deps, core premise is false, or deliverable must change, STOP immediately and report `PLAN_DEVIATION`/`BLOCKED` with `file:line` facts and minimal options (log out-of-scope issues as `Deferred`, do not edit them).',
  '5. Minimal cohesive diff: no unrelated formatting, refactoring, new deps, or premature wrapper/helper abstractions; validate at external boundaries (user input, protocol, external I/O), trust internal types/contracts, fail fast, and never swallow errors.',
  '6. Real Done: pass the actual verification commands before delivery—never weaken assertions, delete tests, or mock core logic to force a pass.',
];

function resolveModelHint(modelHint) {
  return typeof modelHint === 'string' && modelHint.trim()
    ? modelHint.trim()
    : DEFAULT_MODEL_HINT;
}

export function wrapRelayPrompt(payload, { modelHint = DEFAULT_MODEL_HINT } = {}) {
  const model = resolveModelHint(modelHint);
  const body = String(payload ?? '').trim();
  return [
    `[RELAY ONLY -> ${model} 主理人]`,
    '你（Dot 主对话框）只做纯传话筒，严格遵守：',
    '1. 禁止自己调用任何文件/终端/搜索/代码工具，禁止自己分析、改写、编译、概括、删减或缩短下面的正文，也禁止替主理人下结论。',
    `2. 本房间只对接唯一一名 **${model}** 子代理作为主理人（若尚未创建则立刻创建 1 个 **${model}** 子代理；若已有主理人则继续转发给同一名主理人）。`,
    `3. 把下方 \`<<<FORWARD_VERBATIM>>>\` 与 \`<<<END_FORWARD_VERBATIM>>>\` 之间的全部内容**原封不动、逐字转发**给该 **${model}** 主理人；是否需要再拆下级子代理、如何执行，全部由主理人自行决定。`,
    '4. 将主理人的回复原样转回给我（并标明来自主理人）；若主理人已在后台运行或写盘完成，主对话框只做简短转达，不额外加工。',
    '',
    '<<<FORWARD_VERBATIM>>>',
    body,
    '<<<END_FORWARD_VERBATIM>>>',
  ].join('\n');
}

export function buildDispatchPrompt({
  taskId,
  taskFile,
  receiptFile,
  worktree,
  modelHint = DEFAULT_MODEL_HINT,
}) {
  const model = resolveModelHint(modelHint);
  const derived = worktree && taskId ? getBridgePaths(worktree, taskId) : null;
  const absTaskFile = path.resolve(taskFile || derived?.taskFile || '');
  const absReceiptFile = path.resolve(receiptFile || derived?.receiptFile || '');
  return [
    `[DIRECT SPAWN -> 1 x ${model} Subagent | Task: ${taskId}]`,
    '你（Dot 主对话框）只做发令枪，禁止自己调用任何文件/终端/搜索/代码工具，禁止自己读文件、分析或执行任务。',
    `请立刻拉起 1 个独立的 **${model}** 子代理，并把下方任务单与回执路径原样交给它，由它直接读盘执行并写盘交差：`,
    `- ${taskId}: task_file="${absTaskFile}" | receipt_file="${absReceiptFile}"`,
    '',
    '给子代理的执行要求（原样透传）：',
    '1. 读取本地 task_file，严格在其写边界与验证预算内执行；代码实况高于规划，最小内聚改动（不做无关重构/格式化/私自加依赖，只在外部边界校验，不吞错）；若必须越界、改锁定接口/依赖或核心前提为假，立即停机并报告 `PLAN_DEVIATION`/`BLOCKED`（附 `file:line` 事实与最小建议），范围外问题只记入 `Deferred`；交付前必须跑通真实命令，不弱化断言或删测试凑通过。',
    `2. 完成后以原子方式（先写 .tmp 再 rename）将 JSON 回执写入 ${absReceiptFile}（status 取 COMPLETED|LOCAL_FIX_COMPLETED|PLAN_DEVIATION|BLOCKED）。`,
    `3. 完成后输出终态标记：RECEIPT_WRITTEN:${taskId}（若偏离/阻塞/需澄清，输出 PLAN_DEVIATION:${taskId} / BLOCKED:${taskId} / NEEDS_CLARIFICATION:${taskId}）。`,
    '',
    '派发完成后主对话框只需回复简短 `ACK`，不要复述任务内容。',
  ].join('\n');
}

function normalizeScopePath(rawPath, { cwd, caseInsensitive } = {}) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';

  const isUnc = trimmed.startsWith('\\\\') || trimmed.startsWith('//');
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(trimmed) || isUnc;
  const isPosixAbs = trimmed.startsWith('/') && !isUnc;
  let combined = trimmed;
  if (cwd && !isWinAbs && !isPosixAbs) {
    combined = path.resolve(cwd, trimmed);
  }

  let normalized = combined.replace(/\\/g, '/');
  // Strip trailing directory-glob suffixes (e.g. "src/**" or "src/*") so directory globs overlap with child paths.
  normalized = normalized.replace(/(?:\/\*+)+$/, '');
  if (!normalized && combined.trim()) {
    normalized = '.';
  }

  if (/^[a-zA-Z]:/.test(normalized)) {
    const drive = normalized.slice(0, 2);
    const rest = path.posix.normalize(normalized.slice(2) || '/');
    normalized = `${drive}${rest.startsWith('/') ? rest : `/${rest}`}`;
  } else if (isUnc || normalized.startsWith('//')) {
    const rest = path.posix.normalize(normalized.replace(/^\/+/, '/'));
    normalized = `/${rest}`;
  } else {
    normalized = path.posix.normalize(normalized);
  }

  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized) && normalized !== '//') {
    normalized = normalized.replace(/\/+$/, '');
  }

  const useCaseInsensitive =
    caseInsensitive ?? (process.platform === 'win32' || /^[a-zA-Z]:/.test(normalized) || isUnc);
  return useCaseInsensitive ? normalized.toLowerCase() : normalized;
}

function isRelativeWithinRoot(p) {
  return Boolean(p) && !p.startsWith('/') && !/^[a-zA-Z]:\//.test(p) && p !== '..' && !p.startsWith('../');
}

function pathsOverlap(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a === '.' && isRelativeWithinRoot(b)) return true;
  if (b === '.' && isRelativeWithinRoot(a)) return true;
  const prefixA = a.endsWith('/') ? a : `${a}/`;
  const prefixB = b.endsWith('/') ? b : `${b}/`;
  return b.startsWith(prefixA) || a.startsWith(prefixB);
}

export function validateDisjointWriteScopes(tasks, opts = {}) {
  if (!Array.isArray(tasks)) return { ok: true, scopes: [] };

  const entries = [];
  for (let taskIdx = 0; taskIdx < tasks.length; taskIdx++) {
    const task = tasks[taskIdx];
    const taskId = String(task?.task_id ?? '(unknown)');
    const rawScopes = Array.isArray(task?.write_scope)
      ? task.write_scope
      : typeof task?.write_scope === 'string' && task.write_scope.trim()
        ? [task.write_scope]
        : [];
    for (const raw of rawScopes) {
      const normalized = normalizeScopePath(raw, opts);
      if (!normalized) continue;
      entries.push({ taskIdx, taskId, raw: String(raw), normalized });
    }
  }

  const conflicts = [];
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const left = entries[i];
      const right = entries[j];
      if (left.taskIdx === right.taskIdx) continue;
      if (pathsOverlap(left.normalized, right.normalized)) {
        conflicts.push({
          taskA: left.taskId,
          pathA: left.raw,
          taskB: right.taskId,
          pathB: right.raw,
        });
      }
    }
  }

  if (conflicts.length > 0) {
    const summary = conflicts
      .map((c) => `${c.taskA}(${c.pathA}) <-> ${c.taskB}(${c.pathB})`)
      .join('; ');
    const err = new Error(`Overlapping write_scope across batch tasks: ${summary}`);
    err.code = 'WRITE_SCOPE_CONFLICT';
    err.conflicts = conflicts;
    throw err;
  }

  return { ok: true, scopes: entries };
}

function formatListOrText(value, emptyFallback = '(none)') {
  if (Array.isArray(value)) {
    if (value.length === 0) return `- ${emptyFallback}`;
    return value.map((item) => `- ${String(item)}`).join('\n');
  }
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  return emptyFallback;
}

export function renderTaskContractMarkdown(
  task,
  { batchId, modelHint, receiptFile, sharedFile = null, reportFile = null },
) {
  const scopes = Array.isArray(task.write_scope)
    ? task.write_scope
    : task.write_scope
      ? [task.write_scope]
      : [];

  const headerMeta = [
    `> Batch: \`${batchId}\` | Model Hint: \`${modelHint}\``,
    ...(sharedFile
      ? [`> Shared Context: \`${sharedFile}\`（先读此文件获取批次公共背景与全局约束）`]
      : []),
    '> 声明：本任务单中的规划与路径描述均为待真实代码验证的假设，请以代码库现状与实际运行结果为唯一事实。',
  ];

  const reportBlock = reportFile
    ? [
        '',
        '### 长报告落盘（可选，双向文件总线）',
        `若本任务产出长篇分析、审查报告或设计文档，请先以原子方式（先写 \`${reportFile}.tmp\` 再 rename）写入：`,
        `\`${reportFile}\``,
        '然后在 JSON 回执的 `summary` 中写 1–2 句结论并附 `report_file` 路径，切勿在 Dot 聊天框中倾倒长正文。',
      ]
    : [];

  return [
    `# Task Contract: ${task.task_id}${task.title ? ` — ${task.title}` : ''}`,
    '',
    ...headerMeta,
    '',
    '## 1. 目标 (Goal)',
    formatListOrText(task.goal, 'Complete the assigned task.'),
    '',
    '## 2. 写边界 (Write Scope)',
    '仅允许在以下路径内修改或新建文件，严禁越界触碰其他任务文件：',
    formatListOrText(scopes, '(read-only)'),
    '',
    '## 3. 上下文与不变量 (Context & Invariants)',
    formatListOrText(task.context, '遵循代码库既有约定与接口不变量。'),
    '',
    '## 4. 验收与验证预算 (Verification)',
    formatListOrText(task.verification, '运行相关构建与单测并确认退出码为 0。'),
    '',
    '## 5. 非目标与原子回执契约 (Non-Goals & Atomic Receipt)',
    '### 非目标',
    formatListOrText(task.non_goals, '不做范围外的顺手重构或额外抽象。'),
    '',
    '### 原子回执要求',
    `完成后必须以原子方式（先写 \`${receiptFile}.tmp\`，再 rename 为最终文件）将 JSON 回执写入：`,
    `\`${receiptFile}\``,
    '',
    '回执 JSON 必须包含字段：`task_id`, `status` (`COMPLETED` | `LOCAL_FIX_COMPLETED` | `PLAN_DEVIATION` | `BLOCKED`), `files_changed`, `verification`, `summary`。',
    ...reportBlock,
    '',
  ].join('\n');
}

export function buildBatchDispatchPrompt({
  batchId,
  modelHint = DEFAULT_MODEL_HINT,
  tasks = [],
  sharedFile = null,
  waveIndex,
  waveCount,
}) {
  const model = resolveModelHint(modelHint);
  const count = tasks.length;
  const waveTag =
    Number.isInteger(waveIndex) && Number.isInteger(waveCount) && waveCount > 1
      ? ` | Wave ${waveIndex}/${waveCount}`
      : '';
  const lines = [
    `[DIRECT SPAWN -> ${count} x ${model} Subagents | Batch: ${batchId}${waveTag}]`,
    '你（Dot 主对话框）只做发令枪，严格遵守：',
    '1. 禁止自己调用任何文件/终端/搜索/代码工具，禁止自己读任务单或代做任何任务。',
    count === 1
      ? `2. 立刻拉起 1 个独立的 **${model}** 子代理，把下方文件路径原样交给它执行。`
      : `2. 立刻并发拉起 ${count} 个独立的 **${model}** 子代理（严格 1 个 task_id 对应 1 个子代理，禁止合并任务或降级模型），只把各自对应的文件路径交给对应子代理。`,
    '3. 派发完成后主对话框只回复一句简短 `ACK`（例如 `ACK，已并发派发 N 个子代理`），不要在聊天框倾倒长报告或 diff。',
    '',
    'Rules to pass to EVERY subagent:',
    sharedFile
      ? '1. Read the shared context file first, then read your assigned local task_file at the exact absolute path below.'
      : '1. Read your assigned local task_file at the exact absolute path below.',
    '2. Execute strictly within its declared `write_scope` (do not touch files outside write_scope).',
    '3. Atomically write your JSON receipt (write `<receipt_file>.tmp` then rename to `<receipt_file>`) with fields: `task_id`, `status`, `files_changed`, `verification`, `summary` (if producing a long Markdown report, write it atomically to `report_file` instead of chat).',
    ...ASTRA_EXECUTION_RULES,
  ];

  if (sharedFile) {
    lines.push('', `Shared Context: "${sharedFile}"`);
  }

  lines.push('', 'Tasks (1 subagent per line):');

  for (const t of tasks) {
    const reportPart = t.report_file ? ` | report_file="${t.report_file}"` : '';
    lines.push(
      `- ${t.task_id}: task_file="${t.task_file}" | receipt_file="${t.receipt_file}"${reportPart}`,
    );
  }

  return lines.join('\n');
}

async function writeFileAtomic(filePath, content) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await fsp.writeFile(tmpPath, content, 'utf8');
  await fsp.rename(tmpPath, filePath);
}

async function resolveSharedContextContent(specSharedContext, sharedFilePath) {
  const parts = [];
  if (typeof sharedFilePath === 'string' && sharedFilePath.trim()) {
    const raw = await fsp.readFile(path.resolve(sharedFilePath), 'utf8');
    if (raw.trim()) parts.push(raw.trim());
  }
  if (Array.isArray(specSharedContext)) {
    const items = specSharedContext.map((s) => String(s ?? '').trim()).filter(Boolean);
    if (items.length > 0) {
      parts.push(items.map((item) => `- ${item}`).join('\n'));
    }
  } else if (typeof specSharedContext === 'string' && specSharedContext.trim()) {
    parts.push(specSharedContext.trim());
  }
  return parts.join('\n\n');
}

function normalizeDispatchWaves(dispatches) {
  const dispatchesByAccount = new Map();
  for (const d of dispatches) {
    let list = dispatchesByAccount.get(d.account);
    if (!list) {
      list = [];
      dispatchesByAccount.set(d.account, list);
    }
    list.push(d);
  }
  for (const list of dispatchesByAccount.values()) {
    const count = list.length;
    for (let i = 0; i < count; i++) {
      list[i].wave_index = i + 1;
      list[i].wave_count = count;
    }
  }
}

async function executePoolDispatch({
  batchId,
  modelHint,
  tasks,
  sharedFile = null,
  accounts,
  roomId,
  dryRun = false,
  authFile,
  sendFn = sendMessage,
}) {
  let accountStates = buildAccountStates({ accounts, authFile });
  if (accountStates.length === 0 && dryRun) {
    const names = Array.isArray(accounts) && accounts.length > 0 ? accounts : ['default'];
    accountStates = names.map((name) => ({
      name,
      accountId: null,
      roomId: roomId ?? null,
      expiresAt: null,
      isExpired: false,
      maxConcurrency: 5,
      cooldownUntil: null,
      inFlight: 0,
    }));
  }

  const stateByName = new Map(accountStates.map((st) => [st.name, st]));
  const initialAssignment = selectAccountsForTasks(tasks, accountStates);

  const warnings = [];
  const nowMs = new Date().getTime();
  for (const st of accountStates) {
    const cooldownMs = st.cooldownUntil ? Date.parse(st.cooldownUntil) : 0;
    const inAuthCooldown =
      cooldownMs > nowMs &&
      (st.cooldownReason === 'AUTH_EXPIRED' || st.cooldownReason === 'http_401');
    if (st.isExpired === true || inAuthCooldown) {
      warnings.push({
        account: st['name'],
        code: 'AUTH_EXPIRED',
        action: 'skipped',
        message: `Account "${st['name']}" is expired or needs re-login; skipped for this batch.`,
      });
    }
  }

  const dispatches = [];
  const pendingQueue = Array.from(initialAssignment.entries()).map(([accountName, assigned]) => {
    const st = stateByName.get(accountName);
    if (st) st.inFlight = (st.inFlight ?? 0) + assigned.length;
    return { accountName, tasks: assigned };
  });

  try {
    while (pendingQueue.length > 0) {
      const { accountName, tasks: accountTasks } = pendingQueue.shift();
      if (!Array.isArray(accountTasks) || accountTasks.length === 0) continue;

      const state = stateByName.get(accountName);
      const targetRoomId = roomId || state?.roomId || null;
      const waveSize = computeWaveSize(state);
      const waves = chunkIntoWaves(accountTasks, waveSize);

      if (dryRun) {
        for (let w = 0; w < waves.length; w++) {
          const waveTasks = waves[w];
          const prompt = buildBatchDispatchPrompt({
            batchId,
            modelHint,
            tasks: waveTasks,
            sharedFile,
            waveIndex: w + 1,
            waveCount: waves.length,
          });
          dispatches.push({
            account: accountName,
            room_id: targetRoomId,
            wave_index: w + 1,
            wave_count: waves.length,
            task_ids: waveTasks.map((t) => t.task_id),
            message_id: null,
            created_at: null,
            prompt,
          });
        }
        continue;
      }

      if (!targetRoomId) {
        const err = new Error(
          `No room_id configured for account "${accountName}". Pass --room or configure roomId on the account.`,
        );
        err.code = 'MISSING_ROOM_ID';
        throw err;
      }

      for (let w = 0; w < waves.length; w++) {
        const waveTasks = waves[w];
        const prompt = buildBatchDispatchPrompt({
          batchId,
          modelHint,
          tasks: waveTasks,
          sharedFile,
          waveIndex: w + 1,
          waveCount: waves.length,
        });

        try {
          const sent = await sendFn(targetRoomId, prompt, { account: accountName, authFile });
          dispatches.push({
            account: accountName,
            room_id: targetRoomId,
            wave_index: w + 1,
            wave_count: waves.length,
            task_ids: waveTasks.map((t) => t.task_id),
            message_id: sent?.id ?? null,
            created_at: sent?.created_at ?? new Date().toISOString(),
          });
        } catch (err) {
          if (
            err?.status === 429 ||
            err?.code === 'RATE_LIMITED' ||
            err?.status === 401 ||
            err?.code === 'AUTH_EXPIRED'
          ) {
            const remainingTasks = waves.slice(w).flat();
            if (state) {
              state.inFlight = Math.max(0, (state.inFlight ?? 0) - remainingTasks.length);
            }
            const durationMs =
              err?.status === 429 || err?.code === 'RATE_LIMITED'
                ? (err.retryAfterMs ?? 60000)
                : 300000;
            const reason = err?.code || `http_${err?.status}`;
            const isAuthErr = err?.status === 401 || err?.code === 'AUTH_EXPIRED';
            warnings.push({
              account: accountName,
              code: reason,
              action: 'failover',
              message: isAuthErr
                ? `Account "${accountName}" returned auth error (${reason}); tasks failed over. Re-login / re-import cookies required.`
                : `Account "${accountName}" hit rate limit (${reason}); tasks failed over.`,
            });
            markCooldown(accountName, durationMs, reason, {
              authFile,
              accountStates,
            });

            const unpinnedTasks = remainingTasks.map((t) => ({ ...t, account: undefined }));
            const reassigned = selectAccountsForTasks(unpinnedTasks, accountStates);
            for (const [nextAccount, nextTasks] of reassigned.entries()) {
              const nextState = stateByName.get(nextAccount);
              if (nextState) {
                nextState.inFlight = (nextState.inFlight ?? 0) + nextTasks.length;
              }
              const existingPending = pendingQueue.find((item) => item.accountName === nextAccount);
              if (existingPending) {
                existingPending.tasks.push(...nextTasks);
              } else {
                pendingQueue.push({ accountName: nextAccount, tasks: nextTasks });
              }
            }
            break;
          }
          throw err;
        }
      }
    }
  } catch (err) {
    normalizeDispatchWaves(dispatches);
    if (err && typeof err === 'object') {
      err._partialDispatches = dispatches;
      err._warnings = warnings;
    }
    throw err;
  }

  normalizeDispatchWaves(dispatches);
  return { dispatches, warnings };
}

function serializeManifestTask(t) {
  return {
    task_id: t.task_id,
    title: t.title ?? null,
    write_scope: Array.isArray(t.write_scope)
      ? t.write_scope
      : t.write_scope
        ? [t.write_scope]
        : [],
    task_file: t.task_file,
    receipt_file: t.receipt_file,
    ...(t.report_file ? { report_file: t.report_file } : {}),
  };
}

export async function dispatchBatch({
  spec,
  cwd = process.cwd(),
  sharedFile,
  accounts,
  roomId,
  dryRun = false,
  authFile,
  sendFn = sendMessage,
} = {}) {
  if (!spec || typeof spec !== 'object' || !Array.isArray(spec.tasks) || spec.tasks.length === 0) {
    const err = new Error('Batch spec must include a non-empty "tasks" array.');
    err.code = 'INVALID_BATCH_SPEC';
    throw err;
  }

  const resolvedCwd = path.resolve(cwd);
  const batchId = validateTaskId(spec.batch_id || `batch-${Date.now()}`);
  const modelHint =
    typeof spec.model_hint === 'string' && spec.model_hint.trim()
      ? spec.model_hint.trim()
      : DEFAULT_MODEL_HINT;

  const seenTaskIds = new Set();
  for (const task of spec.tasks) {
    const id = validateTaskId(task?.task_id);
    const idKey = id.toLowerCase();
    if (seenTaskIds.has(idKey)) {
      const err = new Error(`Duplicate task_id "${id}" in batch "${batchId}".`);
      err.code = 'DUPLICATE_TASK_ID';
      throw err;
    }
    seenTaskIds.add(idKey);
  }

  validateDisjointWriteScopes(spec.tasks, { cwd: resolvedCwd });

  const batchPaths = getBatchPaths(resolvedCwd, batchId);
  try {
    const existingRaw = await fsp.readFile(batchPaths.manifestFile, 'utf8');
    const existingManifest = JSON.parse(existingRaw);
    if (existingManifest?.dry_run !== true) {
      const err = new Error(
        `Batch "${batchId}" already exists. Use a new batch_id (or retry-batch) to avoid consuming stale receipts.`,
      );
      err.code = 'BATCH_ALREADY_EXISTS';
      throw err;
    }
  } catch (err) {
    if (err?.code === 'BATCH_ALREADY_EXISTS') throw err;
    if (err?.code !== 'ENOENT') {
      const wrapped = new Error(`Batch "${batchId}" already has an unreadable manifest.`);
      wrapped.code = 'BATCH_ALREADY_EXISTS';
      throw wrapped;
    }
  }
  try {
    const existingResults = await fsp.readdir(batchPaths.resultsDir);
    if (existingResults.some((f) => f.toLowerCase().endsWith('.json'))) {
      const err = new Error(
        `Batch "${batchId}" already has receipt files in ${batchPaths.resultsDir}. Use a new batch_id (or retry-batch).`,
      );
      err.code = 'BATCH_ALREADY_EXISTS';
      throw err;
    }
  } catch (err) {
    if (err?.code === 'BATCH_ALREADY_EXISTS') throw err;
    if (err?.code !== 'ENOENT') throw err;
  }

  const sharedContent = await resolveSharedContextContent(spec.shared_context, sharedFile);

  await fsp.mkdir(batchPaths.tasksDir, { recursive: true });
  await fsp.mkdir(batchPaths.resultsDir, { recursive: true });
  await ensureGitignoreHasBridge(resolvedCwd);

  let resolvedSharedFile = null;
  if (sharedContent) {
    const formattedShared = sharedContent.startsWith('#')
      ? `${sharedContent}\n`
      : `# Shared Batch Context: ${batchId}\n\n${sharedContent}\n`;
    await fsp.writeFile(batchPaths.sharedFile, formattedShared, 'utf8');
    resolvedSharedFile = batchPaths.sharedFile;
  }

  const enrichedTasks = [];
  for (const task of spec.tasks) {
    const taskId = validateTaskId(task.task_id);
    const taskFile = path.join(batchPaths.tasksDir, `${taskId}.md`);
    const receiptFile = path.join(batchPaths.resultsDir, `${taskId}.json`);
    const reportFile = path.join(batchPaths.resultsDir, `${taskId}.md`);
    const md = renderTaskContractMarkdown(task, {
      batchId,
      modelHint,
      receiptFile,
      sharedFile: resolvedSharedFile,
      reportFile,
    });
    await fsp.writeFile(taskFile, md, 'utf8');
    enrichedTasks.push({
      ...task,
      task_id: taskId,
      task_file: taskFile,
      receipt_file: receiptFile,
      report_file: reportFile,
    });
  }

  const buildManifest = (dispatches, extra = {}) => {
    const dispatchedSet = extra.partial
      ? new Set(dispatches.flatMap((d) => d.task_ids))
      : null;
    const manifestTasks = dispatchedSet
      ? enrichedTasks.filter((t) => dispatchedSet.has(t.task_id))
      : enrichedTasks;
    return {
      batch_id: batchId,
      created_at: new Date().toISOString(),
      model_hint: modelHint,
      cwd: resolvedCwd,
      dry_run: Boolean(dryRun),
      ...(resolvedSharedFile ? { shared_file: resolvedSharedFile } : {}),
      ...extra,
      accounts: dispatches.map((d) => ({
        account: d.account,
        room_id: d.room_id,
        wave_index: d.wave_index,
        wave_count: d.wave_count,
        task_ids: d.task_ids,
        message_id: d.message_id,
        created_at: d.created_at,
      })),
      tasks: manifestTasks.map(serializeManifestTask),
    };
  };

  let dispatches;
  let warnings;
  try {
    ({ dispatches, warnings } = await executePoolDispatch({
      batchId,
      modelHint,
      tasks: enrichedTasks,
      sharedFile: resolvedSharedFile,
      accounts,
      roomId,
      dryRun,
      authFile,
      sendFn,
    }));
  } catch (dispatchErr) {
    const partialDispatches = Array.isArray(dispatchErr?._partialDispatches)
      ? dispatchErr._partialDispatches
      : [];
    if (!dryRun && partialDispatches.length > 0) {
      const dispatchedTaskIds = partialDispatches.flatMap((d) => d.task_ids);
      const dispatchedSet = new Set(dispatchedTaskIds);
      const unsentTasks = enrichedTasks.filter((t) => !dispatchedSet.has(t.task_id));
      const unsentTaskIds = unsentTasks.map((t) => t.task_id);
      const partialManifest = buildManifest(partialDispatches, {
        partial: true,
        unsent_task_ids: unsentTaskIds,
        unsent_tasks: unsentTasks.map(serializeManifestTask),
        dispatch_error: dispatchErr?.message ?? String(dispatchErr),
      });
      await writeFileAtomic(
        batchPaths.manifestFile,
        `${JSON.stringify(partialManifest, null, 2)}\n`,
      );
      if (dispatchErr && typeof dispatchErr === 'object') {
        dispatchErr.partial_manifest_path = batchPaths.manifestFile;
        dispatchErr.dispatched_task_ids = dispatchedTaskIds;
        dispatchErr.unsent_task_ids = unsentTaskIds;
      }
    }
    throw dispatchErr;
  }

  const manifest = buildManifest(dispatches);
  await writeFileAtomic(batchPaths.manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    ok: true,
    dry_run: Boolean(dryRun),
    batch_id: batchId,
    model_hint: modelHint,
    manifest_path: batchPaths.manifestFile,
    ...(resolvedSharedFile ? { shared_file: resolvedSharedFile } : {}),
    results_dir: batchPaths.resultsDir,
    total_tasks: enrichedTasks.length,
    dispatches,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function retryBatch({
  batchId,
  cwd = process.cwd(),
  taskIds,
  accounts,
  roomId,
  dryRun = false,
  authFile,
  sendFn = sendMessage,
} = {}) {
  const safeBatchId = validateTaskId(batchId);
  const resolvedCwd = path.resolve(cwd);
  const batchPaths = getBatchPaths(resolvedCwd, safeBatchId);

  let manifest;
  try {
    const raw = await fsp.readFile(batchPaths.manifestFile, 'utf8');
    manifest = JSON.parse(raw);
  } catch (err) {
    const wrapped = new Error(
      `Failed to read batch manifest at ${batchPaths.manifestFile}: ${err?.message ?? err}`,
    );
    wrapped.code = err instanceof SyntaxError ? 'INVALID_MANIFEST' : 'MANIFEST_NOT_FOUND';
    throw wrapped;
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    const err = new Error(`Invalid manifest for batch "${safeBatchId}".`);
    err.code = 'INVALID_MANIFEST';
    throw err;
  }
  if (manifest.dry_run === true) {
    const err = new Error(
      `Batch "${safeBatchId}" is a dry-run manifest. Run dispatch-batch without --dry-run instead.`,
    );
    err.code = 'INVALID_MANIFEST';
    throw err;
  }

  const existingTasks = Array.isArray(manifest.tasks) ? manifest.tasks : [];
  const unsentTaskEntries = Array.isArray(manifest.unsent_tasks) ? manifest.unsent_tasks : [];
  const unsentIdsSet = new Set(
    Array.isArray(manifest.unsent_task_ids) ? manifest.unsent_task_ids : [],
  );

  const allTasks = [];
  const taskById = new Map();
  for (const t of [...existingTasks, ...unsentTaskEntries]) {
    if (!t?.task_id || taskById.has(t.task_id)) continue;
    const normalized = {
      ...t,
      task_file: t.task_file || path.join(batchPaths.tasksDir, `${t.task_id}.md`),
      receipt_file: t.receipt_file || path.join(batchPaths.resultsDir, `${t.task_id}.json`),
      report_file: t.report_file || path.join(batchPaths.resultsDir, `${t.task_id}.md`),
    };
    allTasks.push(normalized);
    taskById.set(normalized.task_id, normalized);
  }

  // Handle legacy partial manifests that only stored unsent_task_ids without unsent_tasks
  for (const unsentId of unsentIdsSet) {
    if (taskById.has(unsentId)) continue;
    const normalized = {
      task_id: unsentId,
      title: null,
      write_scope: [],
      task_file: path.join(batchPaths.tasksDir, `${unsentId}.md`),
      receipt_file: path.join(batchPaths.resultsDir, `${unsentId}.json`),
      report_file: path.join(batchPaths.resultsDir, `${unsentId}.md`),
    };
    allTasks.push(normalized);
    taskById.set(unsentId, normalized);
  }

  const toRetry = [];
  const skippedTaskIds = [];

  if (Array.isArray(taskIds) && taskIds.length > 0) {
    const requested = Array.from(new Set(taskIds.map((id) => String(id).trim()).filter(Boolean)));
    for (const id of requested) {
      const task = taskById.get(id);
      if (!task) {
        const err = new Error(`Task "${id}" not found in batch "${safeBatchId}".`);
        err.code = 'UNKNOWN_TASK_ID';
        throw err;
      }
      toRetry.push(task);
    }
    const retrySet = new Set(requested);
    for (const t of allTasks) {
      if (!retrySet.has(t.task_id)) skippedTaskIds.push(t.task_id);
    }
  } else {
    for (const task of allTasks) {
      if (unsentIdsSet.has(task.task_id)) {
        toRetry.push(task);
        continue;
      }
      try {
        const receipt = await readReceiptWithRetry(task.receipt_file, 1, 20);
        if (['COMPLETED', 'LOCAL_FIX_COMPLETED'].includes(receipt?.status)) {
          skippedTaskIds.push(task.task_id);
          continue;
        }
      } catch {
        // Missing or unreadable receipt -> retry.
      }
      toRetry.push(task);
    }
  }

  const modelHint = resolveModelHint(manifest.model_hint);

  if (toRetry.length === 0) {
    return {
      ok: true,
      dry_run: Boolean(dryRun),
      batch_id: safeBatchId,
      model_hint: modelHint,
      manifest_path: batchPaths.manifestFile,
      results_dir: batchPaths.resultsDir,
      retried_task_ids: [],
      skipped_task_ids: skippedTaskIds,
      dispatches: [],
      message: 'All tasks already completed.',
    };
  }

  for (const task of toRetry) {
    try {
      await fsp.access(task.task_file);
    } catch {
      const err = new Error(`Task contract file not found for "${task.task_id}": ${task.task_file}`);
      err.code = 'TASK_FILE_NOT_FOUND';
      throw err;
    }
  }

  let resolvedSharedFile = null;
  const candidateShared = manifest.shared_file || batchPaths.sharedFile;
  try {
    await fsp.access(candidateShared);
    resolvedSharedFile = candidateShared;
  } catch {
    resolvedSharedFile = null;
  }

  if (!dryRun) {
    await fsp.mkdir(batchPaths.resultsDir, { recursive: true });
    for (const task of toRetry) {
      await fsp.rm(task.receipt_file, { force: true });
      await fsp.rm(`${task.receipt_file}.tmp`, { force: true });
      if (task.report_file) {
        await fsp.rm(task.report_file, { force: true });
        await fsp.rm(`${task.report_file}.tmp`, { force: true });
      }
    }
  }

  const persistRetryManifest = async (newDispatches, dispatchErr = null) => {
    if (dryRun || newDispatches.length === 0) return;
    const sentSet = new Set(newDispatches.flatMap((d) => d.task_ids));
    const currentTaskIds = new Set(existingTasks.map((t) => t.task_id));
    const mergedTasks = [...existingTasks];
    for (const task of toRetry) {
      if (sentSet.has(task.task_id) && !currentTaskIds.has(task.task_id)) {
        mergedTasks.push(serializeManifestTask(task));
        currentTaskIds.add(task.task_id);
      }
    }
    const remainingUnsentIds = Array.from(unsentIdsSet).filter((id) => !sentSet.has(id));
    const remainingUnsentTasks = unsentTaskEntries.filter((t) => !sentSet.has(t.task_id));

    const retainedAccounts = (Array.isArray(manifest.accounts) ? manifest.accounts : [])
      .map((acc) => {
        const keptIds = (Array.isArray(acc.task_ids) ? acc.task_ids : []).filter(
          (id) => !sentSet.has(id),
        );
        return keptIds.length > 0 ? { ...acc, task_ids: keptIds } : null;
      })
      .filter(Boolean);

    const updatedManifest = {
      ...manifest,
      updated_at: new Date().toISOString(),
      accounts: [
        ...retainedAccounts,
        ...newDispatches.map((d) => ({
          account: d.account,
          room_id: d.room_id,
          wave_index: d.wave_index,
          wave_count: d.wave_count,
          task_ids: d.task_ids,
          message_id: d.message_id,
          created_at: d.created_at,
          retry: true,
        })),
      ],
      tasks: mergedTasks,
    };

    if (remainingUnsentIds.length > 0) {
      updatedManifest.partial = true;
      updatedManifest.unsent_task_ids = remainingUnsentIds;
      if (remainingUnsentTasks.length > 0) {
        updatedManifest.unsent_tasks = remainingUnsentTasks;
      }
      if (dispatchErr) {
        updatedManifest.dispatch_error = dispatchErr?.message ?? String(dispatchErr);
      }
    } else {
      delete updatedManifest.partial;
      delete updatedManifest.unsent_task_ids;
      delete updatedManifest.unsent_tasks;
      delete updatedManifest.dispatch_error;
    }

    await writeFileAtomic(batchPaths.manifestFile, `${JSON.stringify(updatedManifest, null, 2)}\n`);
  };

  let dispatches;
  let warnings;
  try {
    ({ dispatches, warnings } = await executePoolDispatch({
      batchId: safeBatchId,
      modelHint,
      tasks: toRetry,
      sharedFile: resolvedSharedFile,
      accounts,
      roomId,
      dryRun,
      authFile,
      sendFn,
    }));
  } catch (dispatchErr) {
    const partialDispatches = Array.isArray(dispatchErr?._partialDispatches)
      ? dispatchErr._partialDispatches
      : [];
    await persistRetryManifest(partialDispatches, dispatchErr);
    throw dispatchErr;
  }

  await persistRetryManifest(dispatches);

  return {
    ok: true,
    dry_run: Boolean(dryRun),
    batch_id: safeBatchId,
    model_hint: modelHint,
    manifest_path: batchPaths.manifestFile,
    ...(resolvedSharedFile ? { shared_file: resolvedSharedFile } : {}),
    results_dir: batchPaths.resultsDir,
    retried_task_ids: toRetry.map((t) => t.task_id),
    skipped_task_ids: skippedTaskIds,
    dispatches,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function groupManifestAccounts(manifestAccounts) {
  const groups = new Map();
  if (!Array.isArray(manifestAccounts)) return [];

  for (const acc of manifestAccounts) {
    if (!acc || !acc.room_id) continue;
    const key = `${acc.account ?? ''}::${acc.room_id}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        account: acc.account ?? null,
        room_id: acc.room_id,
        earliestCreatedAt: null,
        taskIds: [],
        waves: [],
      };
      groups.set(key, group);
    }
    const waveTaskIds = Array.isArray(acc.task_ids) ? acc.task_ids : [];
    group.waves.push({
      wave_index: acc.wave_index ?? group.waves.length + 1,
      task_ids: waveTaskIds,
      message_id: acc.message_id ?? null,
      created_at: acc.created_at ?? null,
    });
    for (const id of waveTaskIds) {
      if (!group.taskIds.includes(id)) {
        group.taskIds.push(id);
      }
    }
    if (acc.created_at) {
      if (!group.earliestCreatedAt || isAfterIso(group.earliestCreatedAt, acc.created_at)) {
        group.earliestCreatedAt = acc.created_at;
      }
    }
  }
  return Array.from(groups.values());
}

export async function watchBatch({
  batchId,
  cwd = process.cwd(),
  timeoutMs = 1500000,
  pollMs = BATCH_WATCH_POLL_MS,
  fallbackChat = false,
  strict = false,
  checkChatRefusal = false,
  chatCheckIntervalMs = DEFAULT_CHAT_CHECK_INTERVAL_MS,
  authFile,
  getMessagesFn = getMessages,
  onReceipt,
} = {}) {
  const safeBatchId = validateTaskId(batchId);
  const batchPaths = getBatchPaths(cwd, safeBatchId);

  let manifest;
  try {
    const raw = await fsp.readFile(batchPaths.manifestFile, 'utf8');
    manifest = JSON.parse(raw);
  } catch (err) {
    const wrapped = new Error(
      `Failed to read batch manifest at ${batchPaths.manifestFile}: ${err?.message ?? err}`,
    );
    wrapped.code = 'MANIFEST_NOT_FOUND';
    if (strict) {
      return { event: 'batch_failed', batch_id: safeBatchId,
        code: err instanceof SyntaxError ? 'INVALID_MANIFEST' : wrapped.code, error: wrapped.message };
    }
    throw wrapped;
  }

  let expectedTaskIds;
  if (strict) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
        manifest.batch_id !== safeBatchId || manifest.dry_run || manifest.partial ||
        manifest.unsent_task_ids?.length || !Array.isArray(manifest.tasks) || !manifest.tasks.length) {
      return { event: 'batch_failed', batch_id: safeBatchId, code: 'INCOMPLETE_MANIFEST' };
    }
    try {
      validateStrictTasks(manifest.tasks);
      expectedTaskIds = manifest.tasks.map(task => {
        if (typeof task.task_id !== 'string') {
          throw Object.assign(new Error('Invalid taskId: must be a string'), { code: 'INVALID_TASK_ID' });
        }
        return validateTaskId(task.task_id);
      });
    } catch (err) {
      return { event: 'batch_failed', batch_id: safeBatchId,
        code: err?.code ?? 'INVALID_MANIFEST', error: err?.message ?? String(err) };
    }
    if (new Set(expectedTaskIds.map(id => id.toLowerCase())).size !== expectedTaskIds.length) {
      return { event: 'batch_failed', batch_id: safeBatchId, code: 'DUPLICATE_TASK_ID' };
    }
  } else {
    expectedTaskIds = (manifest.tasks ?? []).map(task => task.task_id);
  }
  const total = expectedTaskIds.length;
  const partialMeta = manifest.partial
    ? {
        partial: true,
        unsent_task_ids: Array.isArray(manifest.unsent_task_ids) ? manifest.unsent_task_ids : [],
      }
    : {};
  await fsp.mkdir(batchPaths.resultsDir, { recursive: true });

  const canonicalByFileLower = new Map();
  for (const id of expectedTaskIds) {
    canonicalByFileLower.set(`${id}.json`.toLowerCase(), id);
  }

  const results = strict ? Object.create(null) : {};
  const reportFiles = strict ? Object.create(null) : {};
  const reportMeta = () =>
    Object.keys(reportFiles).length > 0 ? { report_files: reportFiles } : {};
  if (total === 0) {
    return {
      event: 'batch_complete',
      batch_id: safeBatchId,
      total: 0,
      completed: 0,
      ...partialMeta,
      results,
    };
  }

  const accountGroups = groupManifestAccounts(manifest.accounts);
  const enableChatRefusalCheck =
    Boolean(fallbackChat || checkChatRefusal) &&
    accountGroups.length > 0 &&
    Number.isFinite(chatCheckIntervalMs) &&
    chatCheckIntervalMs > 0;

  let settled = false;
  let timedOut = false;
  let watcher = null;
  let pollTimer = null;
  let hardTimer = null;
  let chatCheckTimer = null;
  let chatCheckInFlight = false;
  const chatAbort = new AbortController();
  const inFlightReads = new Map();

  const cleanup = () => {
    if (!chatAbort.signal.aborted) {
      chatAbort.abort();
    }
    if (hardTimer) {
      clearTimeout(hardTimer);
      hardTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (chatCheckTimer) {
      clearInterval(chatCheckTimer);
      chatCheckTimer = null;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors.
      }
      watcher = null;
    }
  };

  try {
    return await new Promise((resolve) => {
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!strict || payload.event !== 'batch_complete') {
          resolve(payload);
          return;
        }
        resolve((async () => {
          const first = assessReceipts(payload, manifest.tasks);
          if (first.event === 'batch_failed') {
            // A worker may have replaced an invalid receipt since it was first read.
            await Promise.all(first.failures.map(async ({ task_id }) => {
              const receiptFile = path.join(batchPaths.resultsDir, `${task_id}.json`);
              try {
                results[task_id] = await readReceiptWithRetry(receiptFile, 5, 50);
              } catch {
                // Keep the original receipt and its failure when the re-read fails.
              }
            }));
            return assessReceipts(payload, manifest.tasks);
          }
          return first;
        })());
      };

      const checkTaskFile = (taskId) => {
        if (settled || timedOut || Object.hasOwn(results, taskId)) {
          return Promise.resolve();
        }
        const existing = inFlightReads.get(taskId);
        if (existing) {
          return existing;
        }
        const receiptFile = path.join(batchPaths.resultsDir, `${taskId}.json`);
        const reportFile = path.join(batchPaths.resultsDir, `${taskId}.md`);
        const run = (async () => {
          try {
            const receipt = await readReceiptWithRetry(receiptFile, 5, 50);
            let hasReport = false;
            try {
              await fsp.access(reportFile);
              hasReport = true;
            } catch {
              hasReport = false;
            }
            if (settled || timedOut || Object.hasOwn(results, taskId)) return;
            results[taskId] = receipt;
            if (hasReport) {
              reportFiles[taskId] = reportFile;
            }
            const completed = Object.keys(results).length;
            emitEvent(onReceipt, {
              event: 'task_receipt',
              batch_id: safeBatchId,
              task_id: taskId,
              status: receipt.status ?? 'UNKNOWN',
              completed,
              total,
              receipt_path: receiptFile,
              ...(hasReport ? { report_path: reportFile } : {}),
            });

            if (completed >= total) {
              finish({
                event: 'batch_complete',
                batch_id: safeBatchId,
                total,
                completed,
                ...partialMeta,
                ...reportMeta(),
                results,
              });
            }
          } catch {
            // Receipt not ready or partial write; rescan will retry.
          } finally {
            inFlightReads.delete(taskId);
          }
        })();
        inFlightReads.set(taskId, run);
        return run;
      };

      const scanDir = async () => {
        if (settled || timedOut) return;
        let entries;
        try {
          entries = await fsp.readdir(batchPaths.resultsDir);
        } catch {
          return;
        }
        const checks = [];
        for (const name of entries) {
          if (settled || timedOut) break;
          if (!name.toLowerCase().endsWith('.json')) continue;
          const canonicalId = canonicalByFileLower.get(name.toLowerCase());
          if (canonicalId && !Object.hasOwn(results, canonicalId)) {
            checks.push(checkTaskFile(canonicalId));
          }
        }
        await Promise.all(checks);
      };

      const getPendingZeroReceiptWaves = (group) =>
        group.waves.filter(
          (w) =>
            w.task_ids.length > 0 &&
            w.task_ids.every((id) => !Object.hasOwn(results, id)),
        );

      const getEarliestPendingCreatedAt = (group, pendingWaves) => {
        let earliest = null;
        for (const w of pendingWaves) {
          if (w.created_at && (!earliest || isAfterIso(earliest, w.created_at))) {
            earliest = w.created_at;
          }
        }
        return earliest ?? group.earliestCreatedAt;
      };

      const matchRefusalPendingWaves = (ordered, idx, text, pendingWaves) => {
        const mentionedBatch = text.match(/\bbatch(?:[_ -]?id)?\s*[:=]\s*([A-Za-z0-9._-]+)/i);
        if (mentionedBatch && mentionedBatch[1] !== safeBatchId) {
          return [];
        }
        const waveByMsgId = new Map();
        for (const w of pendingWaves) {
          if (w.message_id) waveByMsgId.set(w.message_id, w);
        }
        let precedingUserMsg = null;
        for (let i = idx - 1; i >= 0; i--) {
          if (!isFromDotMessage(ordered[i])) {
            precedingUserMsg = ordered[i];
            break;
          }
        }
        const prevId = precedingUserMsg ? precedingUserMsg['id'] : null;
        if (text.includes(safeBatchId)) {
          const byTask = pendingWaves.filter((w) =>
            w.task_ids.some((id) => text.includes(id)),
          );
          if (byTask.length > 0) return byTask;
          if (prevId && waveByMsgId.has(prevId)) {
            return [waveByMsgId.get(prevId)];
          }
          return pendingWaves;
        }
        if (precedingUserMsg) {
          if (prevId && waveByMsgId.has(prevId)) {
            return [waveByMsgId.get(prevId)];
          }
          const prevText = extractMessageText(precedingUserMsg);
          if (prevText.includes(safeBatchId)) {
            const byTask = pendingWaves.filter((w) =>
              w.task_ids.some((id) => prevText.includes(id) || text.includes(id)),
            );
            return byTask.length > 0 ? byTask : pendingWaves;
          }
          // Preceding user message belongs to another batch/wave in the same room.
          return [];
        }
        const byTask = pendingWaves.filter((w) =>
          w.task_ids.some((id) => text.includes(id)),
        );
        if (byTask.length > 0) return byTask;
        return ordered.every(isFromDotMessage) ? pendingWaves : [];
      };

      const checkChatRefusals = async () => {
        if (settled || timedOut || chatCheckInFlight) return;
        chatCheckInFlight = true;
        try {
          await scanDir();
          if (settled || timedOut) return;

          const candidateRefusals = [];
          for (const group of accountGroups) {
            if (settled || timedOut) return;
            const groupMissing = group.taskIds.filter((id) => !Object.hasOwn(results, id));
            if (groupMissing.length === 0) continue;
            const pendingWaves = getPendingZeroReceiptWaves(group);
            if (pendingWaves.length === 0) continue;

            let msgs;
            try {
              msgs = await getMessagesFn(group.room_id, 16, {
                account: group.account,
                authFile,
                signal: chatAbort.signal,
              });
            } catch {
              // Swallow transient network errors during periodic polling.
              continue;
            }
            if (settled || timedOut) return;

            const list = Array.isArray(msgs) ? msgs : [];
            const ordered = [...list].sort((a, b) => {
              const ta = Date.parse(a?.created_at ?? '') || 0;
              const tb = Date.parse(b?.created_at ?? '') || 0;
              return ta - tb;
            });
            const floorCreatedAt = getEarliestPendingCreatedAt(group, pendingWaves);

            for (let i = 0; i < ordered.length; i++) {
              const m = ordered[i];
              if (!isFromDotMessage(m)) continue;
              if (!isAfterIso(m.created_at, floorCreatedAt)) continue;
              const text = extractMessageText(m);
              if (!text || isPositiveAckMessage(text)) continue;
              if (!REFUSAL_RE.test(text)) continue;
              const matchedWaves = matchRefusalPendingWaves(ordered, i, text, pendingWaves);
              if (matchedWaves.length === 0) continue;
              candidateRefusals.push({
                group,
                matchedWaves,
                entry: {
                  account: group.account,
                  room_id: group.room_id,
                  message_id: m['id'] ?? null,
                  created_at: m.created_at ?? null,
                  text: text.slice(0, 500),
                },
              });
              break;
            }
          }

          if (candidateRefusals.length === 0 || settled || timedOut) return;

          // Fresh rescan before aborting so receipts that landed during network fetch win.
          await scanDir();
          if (settled || timedOut) return;

          const activeRefusals = [];
          for (const { group, matchedWaves, entry } of candidateRefusals) {
            const groupMissing = group.taskIds.filter((id) => !Object.hasOwn(results, id));
            if (groupMissing.length === 0) continue;
            const stillZeroReceipt = matchedWaves.some(
              (w) =>
                w.task_ids.length > 0 &&
                w.task_ids.every((id) => !Object.hasOwn(results, id)),
            );
            if (stillZeroReceipt) {
              activeRefusals.push(entry);
            }
          }

          if (activeRefusals.length === 0) return;

          const missing = expectedTaskIds.filter((id) => !Object.hasOwn(results, id));
          if (missing.length === 0) return;

          finish({
            event: 'batch_refused',
            batch_id: safeBatchId,
            total,
            completed: Object.keys(results).length,
            missing,
            ...partialMeta,
            ...reportMeta(),
            refusals: activeRefusals,
            results,
          });
        } catch {
          // Never throw unhandled errors from periodic refusal polling.
        } finally {
          chatCheckInFlight = false;
        }
      };

      hardTimer = setTimeout(async () => {
        if (settled || timedOut) return;
        await scanDir();
        if (settled) return;

        timedOut = true;
        cleanup();

        const missingTaskIds = expectedTaskIds.filter((id) => !Object.hasOwn(results, id));
        const timeoutPayload = {
          event: 'batch_timeout',
          batch_id: safeBatchId,
          total,
          completed: Object.keys(results).length,
          missing_task_ids: missingTaskIds,
          ...partialMeta,
          ...reportMeta(),
          results,
        };

        if (fallbackChat && accountGroups.length > 0) {
          const fallbackEntries = [];
          for (const group of accountGroups) {
            const hasMissing = group.taskIds.some((id) => !Object.hasOwn(results, id));
            if (!hasMissing) continue;
            try {
              const msgs = await getMessagesFn(group.room_id, 16, {
                account: group.account,
                authFile,
              });
              const relevant = (Array.isArray(msgs) ? msgs : [])
                .filter((m) => isFromDotMessage(m) && isAfterIso(m.created_at, group.earliestCreatedAt))
                .slice(0, 5)
                .map((m) => ({
                  id: m.id ?? null,
                  created_at: m.created_at ?? null,
                  text: extractMessageText(m).slice(0, 500),
                }));
              fallbackEntries.push({
                account: group.account,
                room_id: group.room_id,
                messages: relevant,
              });
            } catch (err) {
              fallbackEntries.push({
                account: group.account,
                room_id: group.room_id,
                error: err?.message ?? String(err),
              });
            }
          }
          timeoutPayload.fallback_chat = fallbackEntries;
        }

        finish(timeoutPayload);
      }, timeoutMs);

      try {
        watcher = fs.watch(batchPaths.resultsDir, (_eventType, filename) => {
          if (settled || timedOut) return;
          if (!filename) {
            void scanDir();
            return;
          }
          const lower = String(filename).toLowerCase();
          if (!lower.endsWith('.json')) return;
          const canonicalId = canonicalByFileLower.get(lower);
          if (canonicalId) {
            void checkTaskFile(canonicalId);
          }
        });
        watcher.on('error', () => {
          // Periodic rescan fallback remains active.
        });
      } catch {
        // Periodic rescan fallback remains active.
      }

      pollTimer = setInterval(() => {
        void scanDir();
      }, pollMs);

      if (enableChatRefusalCheck) {
        chatCheckTimer = setInterval(() => {
          void checkChatRefusals();
        }, chatCheckIntervalMs);
      }

      void scanDir();
    });
  } finally {
    cleanup();
  }
}

export async function waitForTask({
  roomId,
  worktree,
  taskId,
  afterIso,
  timeoutMs = 1500000,
  pollMs = 2500,
  graceMs = 5000,
  account,
  authFile,
  onEvent,
} = {}) {
  if (!worktree || !taskId) {
    const err = new Error('waitForTask requires both worktree and taskId');
    err.code = 'INVALID_ARGS';
    throw err;
  }
  const { receiptsDir, receiptFile } = getBridgePaths(worktree, taskId);
  await fsp.mkdir(receiptsDir, { recursive: true });
  const receiptBasenameLower = path.basename(receiptFile).toLowerCase();

  let settled = false;
  let watcher = null;
  let hardTimer = null;
  let receiptPollTimer = null;
  let msgPollTimer = null;
  let graceTimer = null;
  let activeCheckPromise = null;
  let currentPollMs = pollMs;
  const pollAbort = new AbortController();
  let newDotMsgs = [];
  let latestTerminalReply = null;
  const seenMsgKeys = new Set();

  const cleanup = () => {
    if (!pollAbort.signal.aborted) {
      pollAbort.abort();
    }
    if (hardTimer) {
      clearTimeout(hardTimer);
      hardTimer = null;
    }
    if (receiptPollTimer) {
      clearInterval(receiptPollTimer);
      receiptPollTimer = null;
    }
    if (msgPollTimer) {
      clearTimeout(msgPollTimer);
      msgPollTimer = null;
    }
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors.
      }
      watcher = null;
    }
  };

  try {
    return await new Promise((resolve) => {
      const finish = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const checkReceipt = async (retries = 5, { waitInFlight = false } = {}) => {
        if (settled) return true;
        if (activeCheckPromise) {
          if (!waitInFlight) return false;
          const prevOk = await activeCheckPromise;
          if (prevOk || settled) return true;
        }
        const run = (async () => {
          try {
            const receipt = await readReceiptWithRetry(receiptFile, retries, 60);
            finish({
              bridge_state: 'ok',
              task_id: taskId,
              receipt_path: receiptFile,
              receipt,
              protocol_status: receipt.status || 'UNKNOWN',
            });
            return true;
          } catch {
            return false;
          } finally {
            activeCheckPromise = null;
          }
        })();
        activeCheckPromise = run;
        return run;
      };

      const armGraceFallback = (replyText) => {
        latestTerminalReply = replyText;
        if (graceTimer || settled) return;
        graceTimer = setTimeout(async () => {
          graceTimer = null;
          if (settled) return;
          const ok = await checkReceipt(3, { waitInFlight: true });
          if (!ok && !settled) {
            finish({
              bridge_state: 'web_reply_fallback',
              task_id: taskId,
              latest_reply: latestTerminalReply,
              messages: newDotMsgs,
            });
          }
        }, graceMs);
      };

      const pollMessages = async () => {
        if (settled || !roomId) return;
        let nextDelay = pollMs;
        try {
          const raw = await getMessages(roomId, 16, {
            signal: pollAbort.signal,
            account,
            authFile,
          });
          if (settled) return;
          currentPollMs = pollMs;
          const list = Array.isArray(raw)
            ? raw
            : Array.isArray(raw?.messages)
              ? raw.messages
              : [];

          const dotMsgs = list
            .filter((m) => m?.is_dot && isAfterIso(m.created_at, afterIso))
            .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));

          newDotMsgs = dotMsgs;

          for (const msg of dotMsgs) {
            const text = extractMessageText(msg);
            const key = msg.id ?? msg.message_id ?? `${msg.created_at || ''}:${text}`;
            if (seenMsgKeys.has(key)) continue;
            seenMsgKeys.add(key);

            if (TERMINAL_RE.test(text)) {
              const ok = await checkReceipt(3, { waitInFlight: true });
              if (!ok && !settled) {
                armGraceFallback(text);
              }
            } else {
              emitEvent(onEvent, {
                type: 'progress',
                bridge_state: 'delegated_running',
                preview: text.slice(0, 200),
              });
            }
          }
        } catch (err) {
          if (settled || pollAbort.signal.aborted) return;
          if (err?.code === 'RATE_LIMITED' || err?.status === 429) {
            currentPollMs =
              typeof err.retryAfterMs === 'number' && err.retryAfterMs > 0
                ? Math.min(err.retryAfterMs, 60000)
                : Math.min(currentPollMs * 2, 30000);
            nextDelay = currentPollMs;
          }
          emitEvent(onEvent, {
            type: 'poll_error',
            error: err?.message || String(err),
          });
        } finally {
          if (!settled) {
            msgPollTimer = setTimeout(pollMessages, nextDelay);
          }
        }
      };

      hardTimer = setTimeout(() => {
        finish({
          bridge_state: 'timeout',
          task_id: taskId,
          messages: newDotMsgs,
        });
      }, timeoutMs);

      try {
        watcher = fs.watch(receiptsDir, (_eventType, filename) => {
          if (settled) return;
          if (!filename || String(filename).toLowerCase() === receiptBasenameLower) {
            void checkReceipt(5);
          }
        });
        watcher.on('error', () => {
          // Periodic poll fallback remains active.
        });
      } catch {
        // Fallback to periodic polling if fs.watch fails.
      }

      receiptPollTimer = setInterval(() => {
        void checkReceipt(2);
      }, RECEIPT_POLL_MS);

      void checkReceipt(1);
      if (roomId) {
        msgPollTimer = setTimeout(pollMessages, pollMs);
      }
    });
  } finally {
    cleanup();
  }
}

export async function dispatchTask({
  roomId,
  worktree,
  taskId,
  taskFile,
  prompt,
  modelHint,
  wait = false,
  timeoutMs,
  pollMs,
  graceMs,
  account,
  authFile,
  onEvent,
} = {}) {
  const paths = worktree ? getBridgePaths(worktree, taskId) : null;
  const resolvedTaskFile = taskFile || paths?.taskFile || null;
  const receiptPath = paths?.receiptFile || null;
  const text =
    prompt ||
    buildDispatchPrompt({
      taskId,
      taskFile: resolvedTaskFile,
      receiptFile: receiptPath,
      worktree,
      modelHint,
    });

  const beforeSendIso = new Date().toISOString();
  const sent = await sendMessage(roomId, text, { account, authFile });
  const messageId = sent?.id ?? sent?.message_id ?? sent?.message?.id ?? null;
  const createdAt =
    sent?.created_at ?? sent?.message?.created_at ?? beforeSendIso;

  if (!wait) {
    return {
      bridge_state: 'dispatched',
      task_id: taskId,
      room_id: roomId,
      message_id: messageId,
      created_at: createdAt,
      receipt_path: receiptPath,
    };
  }

  return await waitForTask({
    roomId,
    worktree,
    taskId,
    afterIso: createdAt,
    timeoutMs,
    pollMs,
    graceMs,
    account,
    authFile,
    onEvent,
  });
}
