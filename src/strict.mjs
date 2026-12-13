import path from 'node:path';

// Lexical validation only. It is not a filesystem sandbox.
function safeRelativePath(value, directoryScope = false) {
  if (typeof value !== 'string' || !value || value.trim() !== value) return false;
  if (path.win32.isAbsolute(value) || /[<>:"|?*\x00-\x1f]/.test(value)) return false;
  const name = directoryScope ? value.replace(/[\\/]$/, '') : value;
  return name.split(/[\\/]/).every(part =>
    part && !/[. ]$/.test(part) && !['.git', '.secrets', '.agent-bridge'].includes(part.toLowerCase()),
  );
}

export function validateStrictTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.some(task =>
    !task || typeof task !== 'object' || Array.isArray(task) ||
    !Array.isArray(task.write_scope) || !task.write_scope.every(scope => safeRelativePath(scope, true)),
  )) {
    throw Object.assign(new Error('Each task needs relative write_scope paths or [] for read-only work.'), {
      code: 'INVALID_WRITE_SCOPE',
    });
  }
}

const FAILURE_COUNT_KEYS = ['failed', 'failures', 'fail', 'errors', 'failed_count', 'error_count'];

function hasFailure(value) {
  return value !== null && typeof value === 'object' && Object.entries(value).some(([key, item]) =>
    (['exit_code', 'exitCode', 'code'].includes(key) && item !== 0) ||
    (key === 'exit_codes' && (!Array.isArray(item) || item.some(code => code !== 0))) ||
    (FAILURE_COUNT_KEYS.includes(key) && ((typeof item === 'number' && item > 0) || item === true ||
      (Array.isArray(item) && item.length > 0) ||
      (typeof item === 'string' && item.trim() && !/^(0|none|false)$/i.test(item.trim())))) ||
    (key === 'error' && ((typeof item === 'string' && item.trim()) || item === true ||
      (item !== null && typeof item === 'object'))) ||
    (['ok', 'passed', 'success'].includes(key) && item === false) ||
    (key === 'status' && typeof item === 'string' && /^(fail|failed|error|blocked|aborted|timeout)$/i.test(item.trim())) ||
    hasFailure(item),
  );
}

function hasEvidence(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0 && value.every(hasEvidence);
  return value !== null && typeof value === 'object' && Object.entries(value).some(([key, item]) => {
    if (['exit_code', 'exitCode', 'code'].includes(key)) return item === 0;
    if (key === 'exit_codes') return Array.isArray(item) && item.length > 0 && item.every(code => code === 0);
    return !['ok', 'passed', 'success', 'status', 'error', ...FAILURE_COUNT_KEYS].includes(key) && hasEvidence(item);
  });
}

function receiptError(receipt, task, { caseInsensitive }) {
  if (receipt?.task_id !== task.task_id) return 'TASK_ID_MISMATCH';
  if (!['COMPLETED', 'LOCAL_FIX_COMPLETED'].includes(receipt.status)) return 'NOT_COMPLETED';
  if (typeof receipt.summary !== 'string' || !receipt.summary.trim() ||
      hasFailure(receipt.verification) || !hasEvidence(receipt.verification)) {
    return 'MISSING_OR_FAILED_VERIFICATION';
  }
  if (!Array.isArray(receipt.files_changed)) return 'INVALID_FILES_CHANGED';
  const normalize = value => {
    const name = value.replaceAll('\\', '/').replace(/\/$/, '');
    return caseInsensitive ? name.toLowerCase() : name;
  };
  const scopes = task.write_scope.map(normalize);
  for (const file of receipt.files_changed) {
    if (!safeRelativePath(file)) return 'INVALID_CHANGED_PATH';
    const name = normalize(file);
    if (!scopes.some(scope => name === scope || name.startsWith(scope + '/'))) return 'OUT_OF_SCOPE';
  }
  return null;
}

export function assessReceipts(batch, tasks, { caseInsensitive } = {}) {
  const failures = [];
  for (const task of tasks) {
    const code = receiptError(batch.results[task.task_id], task, {
      caseInsensitive: caseInsensitive ?? (process.platform === 'win32'),
    });
    if (code) failures.push({ task_id: task.task_id, code });
  }
  return failures.length
    ? { ...batch, event: 'batch_failed', failures }
    : { ...batch, review_required: true };
}
