import path from 'node:path';

export const CURRENT_MODEL = 'the current available model (no model switch or verification required)';

function reject(code, message) {
  throw Object.assign(new Error(message), { code });
}

// A portable lexical check, not a sandbox. Links and actual changes still need review.
function safeRelativePath(value) {
  if (typeof value !== 'string' || !value || value.trim() !== value) return false;
  if (path.win32.isAbsolute(value) || /[<>:"|?*\x00-\x1f]/.test(value)) return false;
  return value.split(/[\\/]/).every(part =>
    part && !/[. ]$/.test(part) && !['.git', '.secrets', '.agent-bridge'].includes(part.toLowerCase()),
  );
}

export function validateStrictTasks(tasks) {
  for (const task of tasks) {
    if (!Array.isArray(task.write_scope) || !task.write_scope.every(safeRelativePath)) {
      reject('INVALID_WRITE_SCOPE', `Task ${task.task_id} needs relative write_scope paths or [] for read-only work.`);
    }
  }
}

export function checkCapacity(states, count, waveLimit, accounts) {
  if (states.length !== 1 || (accounts && accounts.length !== 1)) {
    reject('STRICT_ACCOUNT_REQUIRED', 'Select exactly one account with --accounts <name>.');
  }
  const limit = Math.min(states[0].maxConcurrency, waveLimit);
  if (count > limit) {
    reject('BATCH_CAPACITY_EXCEEDED', `Strict batches allow ${limit} tasks for this account. Finish one batch before sending another.`);
  }
}

function hasEvidence(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0 && value.every(hasEvidence);
  return value && typeof value === 'object' && Object.keys(value).length > 0 &&
    (!Object.hasOwn(value, 'exit_code') || value.exit_code === 0);
}

function receiptError(receipt, task) {
  if (receipt?.task_id !== task.task_id) return 'TASK_ID_MISMATCH';
  if (!['COMPLETED', 'LOCAL_FIX_COMPLETED'].includes(receipt.status)) return 'NOT_COMPLETED';
  if (typeof receipt.summary !== 'string' || !receipt.summary.trim() || !hasEvidence(receipt.verification)) {
    return 'MISSING_OR_FAILED_VERIFICATION';
  }
  if (!Array.isArray(receipt.files_changed)) return 'INVALID_FILES_CHANGED';
  const scopes = task.write_scope.map(s => s.replaceAll('\\', '/'));
  for (const file of receipt.files_changed) {
    if (!safeRelativePath(file)) return 'INVALID_CHANGED_PATH';
    const name = file.replaceAll('\\', '/');
    if (!scopes.some(scope => name === scope || name.startsWith(scope + '/'))) return 'OUT_OF_SCOPE';
  }
  return null;
}

export function assessReceipts(batch, tasks) {
  const failures = [];
  for (const task of tasks) {
    const code = receiptError(batch.results[task.task_id], task);
    if (code) failures.push({ task_id: task.task_id, code });
  }
  return failures.length
    ? { ...batch, event: 'batch_failed', failures }
    : { ...batch, review_required: true };
}
