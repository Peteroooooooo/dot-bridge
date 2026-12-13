import { listAccounts, updateAccountCooldown } from './auth.mjs';

const runtimeCooldowns = new Map();

function toEpochMs(value) {
  if (value == null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function getCooldown(accountName) {
  return runtimeCooldowns.get(accountName) ?? null;
}

export function clearCooldown(accountName) {
  if (accountName) {
    runtimeCooldowns.delete(accountName);
  } else {
    runtimeCooldowns.clear();
  }
}

export function markCooldown(accountName, durationMs, reason = 'rate_limited', opts = {}) {
  const now = opts.now ?? Date.now();
  const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 60000;
  const untilMs = now + safeDuration;
  const untilIso = new Date(untilMs).toISOString();

  const entry = {
    accountName,
    cooldownUntil: untilIso,
    cooldownUntilMs: untilMs,
    reason,
  };
  runtimeCooldowns.set(accountName, entry);

  if (opts.accountStates) {
    const list = Array.isArray(opts.accountStates)
      ? opts.accountStates
      : Object.values(opts.accountStates);
    for (const st of list) {
      if (st && st.name === accountName) {
        st.cooldownUntil = untilIso;
        st.cooldownReason = reason;
      }
    }
  }

  if (opts.persist !== false) {
    try {
      updateAccountCooldown(accountName, untilIso, reason, opts);
    } catch {
      // Ignore persistence errors if store does not exist (e.g. in-memory tests).
    }
  }

  return entry;
}

export function isAccountHealthy(state, now = Date.now()) {
  if (!state || typeof state !== 'object') return false;
  if (state.isExpired === true) return false;

  const expMs = toEpochMs(state.expiresAt);
  if (expMs !== null && expMs <= now) return false;

  const stateCooldownMs = toEpochMs(state.cooldownUntil);
  if (stateCooldownMs !== null && stateCooldownMs > now) return false;

  const memCooldown = state.name ? runtimeCooldowns.get(state.name) : null;
  if (memCooldown && memCooldown.cooldownUntilMs > now) return false;

  return true;
}

export function buildAccountStates(opts = {}) {
  const accounts = listAccounts(opts);
  const filterNames = Array.isArray(opts.accounts) && opts.accounts.length > 0
    ? new Set(opts.accounts)
    : null;
  const inFlightMap = opts.inFlightMap ?? {};

  return accounts
    .filter((acc) => !filterNames || filterNames.has(acc.name))
    .map((acc) => ({
      ...acc,
      inFlight: Number.isFinite(inFlightMap[acc.name]) ? inFlightMap[acc.name] : 0,
    }));
}

function normalizeStatesInput(accountStates) {
  if (Array.isArray(accountStates)) {
    return accountStates.map((st, idx) => ({
      ...st,
      name: st.name ?? `account-${idx}`,
      inFlight: Number.isFinite(st.inFlight) ? st.inFlight : 0,
      maxConcurrency:
        Number.isInteger(st.maxConcurrency) && st.maxConcurrency > 0 ? st.maxConcurrency : 5,
    }));
  }
  if (accountStates && typeof accountStates === 'object') {
    return Object.entries(accountStates).map(([name, st]) => ({
      ...st,
      name: st?.name ?? name,
      inFlight: Number.isFinite(st?.inFlight) ? st.inFlight : 0,
      maxConcurrency:
        Number.isInteger(st?.maxConcurrency) && st.maxConcurrency > 0 ? st.maxConcurrency : 5,
    }));
  }
  return [];
}

export function selectAccountsForTasks(tasks, accountStates, opts = {}) {
  const now = opts.now ?? Date.now();
  const assignment = new Map();
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return assignment;
  }

  const normalized = normalizeStatesInput(accountStates);
  const healthy = normalized.filter((st) => isAccountHealthy(st, now));
  const healthyByName = new Map(healthy.map((st) => [st.name, st]));

  if (healthy.length === 0) {
    const err = new Error('No healthy accounts available for task scheduling.');
    err.code = 'NO_HEALTHY_ACCOUNTS';
    throw err;
  }

  const pickLeastInFlight = () => {
    let best = healthy[0];
    let bestRatio = best.inFlight / best.maxConcurrency;
    for (let i = 1; i < healthy.length; i++) {
      const candidate = healthy[i];
      const ratio = candidate.inFlight / candidate.maxConcurrency;
      if (
        ratio < bestRatio - 1e-12 ||
        (Math.abs(ratio - bestRatio) <= 1e-12 && candidate.inFlight < best.inFlight)
      ) {
        best = candidate;
        bestRatio = ratio;
      }
    }
    return best;
  };

  for (const task of tasks) {
    let chosen = null;
    if (task && typeof task.account === 'string' && task.account.trim()) {
      const pinned = healthyByName.get(task.account.trim());
      if (!pinned) {
        const err = new Error(
          `Pinned account "${task.account}" for task "${task.task_id ?? '(unknown)'}" is unavailable, expired, or in cooldown.`,
        );
        err.code = 'ACCOUNT_UNAVAILABLE';
        throw err;
      }
      chosen = pinned;
    } else {
      chosen = pickLeastInFlight();
    }

    chosen.inFlight += 1;
    let bucket = assignment.get(chosen.name);
    if (!bucket) {
      bucket = [];
      assignment.set(chosen.name, bucket);
    }
    bucket.push(task);
  }

  return assignment;
}
