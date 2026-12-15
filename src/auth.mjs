import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SECRETS_DIR = path.resolve(__dirname, '..', '.secrets');
export const AUTH_FILE = path.join(SECRETS_DIR, 'auth.json');

const SESSION_URL = 'https://chatgpt.com/api/auth/session';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const EXPIRY_BUFFER_SECONDS = 300;
const DEFAULT_MAX_CONCURRENCY = 5;
const VALID_ACCOUNT_NAME_RE = /^[a-zA-Z0-9._-]+$/;

function resolveAuthFile(opts = {}) {
  if (opts?.authFile) return path.resolve(opts.authFile);
  if (process.env.DOT_BRIDGE_AUTH_FILE) {
    return path.resolve(process.env.DOT_BRIDGE_AUTH_FILE);
  }
  return AUTH_FILE;
}

function sanitizeWarningMessage(raw) {
  return String(raw ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[REDACTED_JWT]')
    .replace(/(cookie\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]');
}

function createAuthError(message, code, status) {
  const err = new Error(message);
  err.code = code;
  if (status !== undefined) err.status = status;
  return err;
}

export function validateAccountName(name) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || !VALID_ACCOUNT_NAME_RE.test(trimmed)) {
    throw createAuthError(
      `Invalid account name "${name}": must match ${VALID_ACCOUNT_NAME_RE}`,
      'INVALID_ACCOUNT_NAME',
    );
  }
  return trimmed;
}

function extractCookieValue(cookieHeader, targetName) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name === targetName) {
      return part.slice(eq + 1).trim() || null;
    }
  }
  return null;
}

function cookiesArrayToHeader(list) {
  const pairs = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const value = item.value != null ? String(item.value).trim() : '';
    if (name && value !== '') {
      pairs.set(name, value);
    }
  }
  return Array.from(pairs.entries(), ([k, v]) => `${k}=${v}`).join('; ');
}

function normalizeCookieString(text) {
  return text
    .trim()
    .replace(/^cookie:\s*/i, '')
    .replace(/[\r\n]+/g, '; ')
    .replace(/;\s*;/g, ';')
    .replace(/^;\s*|;\s*$/g, '')
    .trim();
}

export function mergeSetCookies(existingCookieHeader, setCookieHeaders = []) {
  const pairs = new Map();
  if (typeof existingCookieHeader === 'string' && existingCookieHeader.trim()) {
    for (const part of normalizeCookieString(existingCookieHeader).split(';')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const name = part.slice(0, eq).trim();
      const value = part.slice(eq + 1).trim();
      if (name && value !== '') {
        pairs.set(name, value);
      }
    }
  }

  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [];
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const segments = raw.split(';');
    const first = segments[0] ?? '';
    const eq = first.indexOf('=');
    if (eq === -1) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name) continue;

    let expired = value === '';
    for (let i = 1; i < segments.length && !expired; i++) {
      const attr = segments[i].trim();
      const attrEq = attr.indexOf('=');
      if (attrEq === -1) continue;
      const attrName = attr.slice(0, attrEq).trim().toLowerCase();
      const attrVal = attr.slice(attrEq + 1).trim();
      if (attrName === 'max-age') {
        const secs = Number(attrVal);
        if (Number.isFinite(secs) && secs <= 0) expired = true;
      } else if (attrName === 'expires') {
        const expMs = Date.parse(attrVal);
        if (Number.isFinite(expMs) && expMs <= Date.now()) expired = true;
      }
    }

    if (expired) {
      pairs.delete(name);
    } else {
      pairs.set(name, value);
    }
  }

  return Array.from(pairs.entries(), ([k, v]) => `${k}=${v}`).join('; ');
}

export function decodeJwtPayload(jwt) {
  if (!jwt || typeof jwt !== 'string') return null;
  const parts = jwt.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const raw = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(raw);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return null;
    }
    const authClaim = payload['https://api.openai.com/auth'];
    const profileClaim = payload['https://api.openai.com/profile'];
    return {
      ...payload,
      exp: typeof payload.exp === 'number' ? payload.exp : null,
      chatgpt_account_id:
        payload.chatgpt_account_id ?? authClaim?.chatgpt_account_id ?? null,
      email: payload.email ?? profileClaim?.email ?? null,
    };
  } catch {
    return null;
  }
}

export function parseCookieInput(rawText) {
  if (rawText == null) {
    return { cookieHeader: '', accountIdFromCookie: null, accessToken: null, roomId: null };
  }

  let parsed = null;
  if (typeof rawText === 'string') {
    const trimmed = rawText.trim();
    if (!trimmed) {
      return { cookieHeader: '', accountIdFromCookie: null, accessToken: null, roomId: null };
    }
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = null;
      }
    }
    if (parsed === null) {
      const cookieHeader = normalizeCookieString(trimmed);
      return {
        cookieHeader,
        accountIdFromCookie: extractCookieValue(cookieHeader, '_account'),
        accessToken: null,
        roomId: null,
      };
    }
  } else if (typeof rawText === 'object') {
    parsed = rawText;
  }

  if (Array.isArray(parsed)) {
    const cookieHeader = cookiesArrayToHeader(parsed);
    return {
      cookieHeader,
      accountIdFromCookie: extractCookieValue(cookieHeader, '_account'),
      accessToken: null,
      roomId: null,
    };
  }

  if (parsed && typeof parsed === 'object') {
    let cookieHeader = '';
    if (typeof parsed.cookieHeader === 'string' && parsed.cookieHeader.trim()) {
      cookieHeader = normalizeCookieString(parsed.cookieHeader);
    } else if (Array.isArray(parsed.cookies)) {
      cookieHeader = cookiesArrayToHeader(parsed.cookies);
    } else if (typeof parsed.cookies === 'string' && parsed.cookies.trim()) {
      cookieHeader = normalizeCookieString(parsed.cookies);
    } else if (parsed.cookies && typeof parsed.cookies === 'object') {
      cookieHeader = Object.entries(parsed.cookies)
        .filter(([k, v]) => k && v != null && String(v) !== '')
        .map(([k, v]) => `${k.trim()}=${String(v).trim()}`)
        .join('; ');
    }

    const accessToken =
      typeof parsed.accessToken === 'string' && parsed.accessToken.trim()
        ? parsed.accessToken.trim()
        : null;
    const accountIdFromCookie =
      extractCookieValue(cookieHeader, '_account') ??
      (typeof parsed.accountId === 'string' && parsed.accountId.trim()
        ? parsed.accountId.trim()
        : null);
    const roomId =
      typeof parsed.roomId === 'string' && parsed.roomId.trim()
        ? parsed.roomId.trim()
        : null;

    return { cookieHeader, accountIdFromCookie, accessToken, roomId };
  }

  return { cookieHeader: '', accountIdFromCookie: null, accessToken: null, roomId: null };
}

function resolveExpiryIso(accessToken, fallbackExpires = null) {
  const payload = decodeJwtPayload(accessToken);
  if (payload?.exp) {
    return new Date(payload.exp * 1000).toISOString();
  }
  if (fallbackExpires) {
    const ms = Date.parse(fallbackExpires);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  return null;
}

function getExpiryMs(auth) {
  const payload = decodeJwtPayload(auth?.accessToken);
  if (payload?.exp) return payload.exp * 1000;
  if (auth?.expiresAt) {
    const ms = Date.parse(auth.expiresAt);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}

function normalizeCookiesField(rec) {
  if (!rec || typeof rec !== 'object') return '';
  if (typeof rec.cookies === 'string' && rec.cookies.trim()) {
    return normalizeCookieString(rec.cookies);
  }
  if (typeof rec.cookieHeader === 'string' && rec.cookieHeader.trim()) {
    return normalizeCookieString(rec.cookieHeader);
  }
  if (rec.cookies && typeof rec.cookies === 'object') {
    return parseCookieInput({ cookies: rec.cookies }).cookieHeader;
  }
  return '';
}

function normalizeMaxConcurrency(val) {
  const n = Number(val);
  if (Number.isInteger(n) && n > 0) return n;
  return DEFAULT_MAX_CONCURRENCY;
}

function normalizeAccountRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cookies = normalizeCookiesField(raw);
  const accessToken =
    typeof raw.accessToken === 'string' && raw.accessToken.trim()
      ? raw.accessToken.trim()
      : null;
  const jwtPayload = decodeJwtPayload(accessToken);
  const accountId =
    raw.accountId ??
    jwtPayload?.['https://api.openai.com/auth']?.chatgpt_account_id ??
    jwtPayload?.chatgpt_account_id ??
    extractCookieValue(cookies, '_account') ??
    null;
  const expiresAt = resolveExpiryIso(accessToken, raw.expiresAt ?? null);

  return {
    accessToken,
    accountId,
    roomId: typeof raw.roomId === 'string' && raw.roomId.trim() ? raw.roomId.trim() : null,
    cookies,
    expiresAt,
    email: raw.email ?? jwtPayload?.email ?? null,
    maxConcurrency: normalizeMaxConcurrency(raw.maxConcurrency),
    cooldownUntil: raw.cooldownUntil ?? null,
    ...(raw.cooldownUntil && raw.cooldownReason ? { cooldownReason: raw.cooldownReason } : {}),
    ...(raw.source ? { source: raw.source } : {}),
    updatedAt: raw.updatedAt ?? new Date().toISOString(),
  };
}

function isV2Store(data) {
  return (
    Boolean(data) &&
    typeof data === 'object' &&
    data.version === 2 &&
    data.accounts &&
    typeof data.accounts === 'object' &&
    !Array.isArray(data.accounts)
  );
}

export function migrateLegacyAuth(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      version: 2,
      defaultAccount: null,
      accounts: {},
    };
  }

  if (isV2Store(raw)) {
    const accounts = {};
    for (const [name, rec] of Object.entries(raw.accounts)) {
      const normalized = normalizeAccountRecord(rec);
      if (normalized) accounts[name] = normalized;
    }
    const names = Object.keys(accounts);
    const defaultAccount =
      raw.defaultAccount && accounts[raw.defaultAccount]
        ? raw.defaultAccount
        : (names[0] ?? null);
    return {
      version: 2,
      defaultAccount,
      accounts,
    };
  }

  const normalized = normalizeAccountRecord(raw);
  if (!normalized || (!normalized.accessToken && !normalized.cookies && !normalized.accountId)) {
    return {
      version: 2,
      defaultAccount: null,
      accounts: {},
    };
  }

  return {
    version: 2,
    defaultAccount: 'default',
    accounts: {
      default: normalized,
    },
  };
}

export function loadAuthStore(opts = {}) {
  const authFile = resolveAuthFile(opts);
  try {
    const rawText = fs.readFileSync(authFile, 'utf8');
    const data = JSON.parse(rawText);
    return migrateLegacyAuth(data);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { version: 2, defaultAccount: null, accounts: {} };
    }
    throw err;
  }
}

export function saveAuthStore(store, opts = {}) {
  const authFile = resolveAuthFile(opts);
  const normalized = migrateLegacyAuth(store);
  fs.mkdirSync(path.dirname(authFile), { recursive: true });
  const tmpFile = `${authFile}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(normalized, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpFile, authFile);
  return normalized;
}

function hydrateAccountForCaller(name, rec) {
  if (!rec) return null;
  return {
    ...rec,
    name,
    cookieHeader: rec.cookies ?? '',
  };
}

export function redactAccountSummary(name, rec, defaultAccount) {
  const hasCookies = Boolean(rec?.cookies);
  const hasAccessToken = Boolean(rec?.accessToken);
  const expiresAt = rec?.expiresAt ?? resolveExpiryIso(rec?.accessToken);
  const expMs = getExpiryMs(rec);
  const isExpired = !hasAccessToken || (expMs !== null && Date.now() >= expMs);
  return {
    name,
    accountId: rec?.accountId ?? null,
    roomId: rec?.roomId ?? null,
    expiresAt,
    isExpired,
    maxConcurrency: normalizeMaxConcurrency(rec?.maxConcurrency),
    cooldownUntil: rec?.cooldownUntil ?? null,
    cooldownReason: rec?.cooldownReason ?? null,
    isDefault: name === defaultAccount,
    hasCookies,
    hasAccessToken,
  };
}

export function loadAuth(accountName, opts = {}) {
  const store = loadAuthStore(opts);
  const targetName = accountName || store.defaultAccount;
  if (!targetName || !store.accounts[targetName]) return null;
  return hydrateAccountForCaller(targetName, store.accounts[targetName]);
}

export function saveAuth(data, opts = {}) {
  if (isV2Store(data)) {
    return saveAuthStore(data, opts);
  }
  const store = loadAuthStore(opts);
  const targetName = opts.account || data?.name || store.defaultAccount || 'default';
  const existing = store.accounts[targetName] ?? {};
  const merged = normalizeAccountRecord({ ...existing, ...data });
  store.accounts[targetName] = merged;
  if (!store.defaultAccount) {
    store.defaultAccount = targetName;
  }
  saveAuthStore(store, opts);
  return hydrateAccountForCaller(targetName, merged);
}

export function listAccounts(opts = {}) {
  const store = loadAuthStore(opts);
  return Object.entries(store.accounts).map(([name, rec]) =>
    redactAccountSummary(name, rec, store.defaultAccount),
  );
}

export function useAccount(name, opts = {}) {
  const validName = validateAccountName(name);
  const store = loadAuthStore(opts);
  if (!store.accounts[validName]) {
    throw createAuthError(`Account "${validName}" not found.`, 'ACCOUNT_NOT_FOUND');
  }
  store.defaultAccount = validName;
  saveAuthStore(store, opts);
  return redactAccountSummary(validName, store.accounts[validName], store.defaultAccount);
}

export function removeAccount(name, opts = {}) {
  const validName = validateAccountName(name);
  const store = loadAuthStore(opts);
  if (!store.accounts[validName]) {
    throw createAuthError(`Account "${validName}" not found.`, 'ACCOUNT_NOT_FOUND');
  }
  delete store.accounts[validName];
  if (store.defaultAccount === validName) {
    const remaining = Object.keys(store.accounts);
    store.defaultAccount = remaining[0] ?? null;
  }
  saveAuthStore(store, opts);
  return {
    removed: validName,
    defaultAccount: store.defaultAccount,
    remaining: Object.keys(store.accounts),
  };
}

export function updateAccountCooldown(name, cooldownUntil, reason = null, opts = {}) {
  const store = loadAuthStore(opts);
  if (!store.accounts[name]) return null;
  store.accounts[name] = {
    ...store.accounts[name],
    cooldownUntil: cooldownUntil ?? null,
    cooldownReason: reason ?? null,
    updatedAt: new Date().toISOString(),
  };
  saveAuthStore(store, opts);
  return redactAccountSummary(name, store.accounts[name], store.defaultAccount);
}

export async function refreshSession(authOverrideOrAccount, opts = {}) {
  let accountName = opts.account ?? null;
  let current = null;

  if (typeof authOverrideOrAccount === 'string') {
    accountName = authOverrideOrAccount;
    current = loadAuth(accountName, opts);
  } else if (authOverrideOrAccount && typeof authOverrideOrAccount === 'object') {
    current = {
      ...authOverrideOrAccount,
      cookieHeader: authOverrideOrAccount.cookieHeader ?? authOverrideOrAccount.cookies ?? '',
    };
    accountName = accountName ?? authOverrideOrAccount.name ?? null;
  } else {
    current = loadAuth(accountName, opts);
    accountName = accountName ?? current?.name ?? null;
  }

  const cookieHeader = current?.cookieHeader || current?.cookies || '';
  if (!current || !cookieHeader) {
    throw createAuthError(
      'No cookie header available to refresh ChatGPT session.',
      'AUTH_EXPIRED',
    );
  }

  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : fetch;
  const res = await fetchFn(SESSION_URL, {
    method: 'GET',
    headers: {
      cookie: cookieHeader,
      'user-agent': USER_AGENT,
      accept: 'application/json',
      'oai-language': 'en-US',
    },
  });

  if (res.status === 403) {
    throw createAuthError(
      'Cloudflare challenge or forbidden response (HTTP 403) while refreshing session.',
      'CF_CHALLENGE',
      403,
    );
  }

  if (!res.ok) {
    throw createAuthError(
      `Session refresh failed with HTTP ${res.status}.`,
      res.status === 401
        ? 'AUTH_EXPIRED'
        : res.status === 429
          ? 'RATE_LIMITED'
          : 'SESSION_REFRESH_FAILED',
      res.status,
    );
  }

  let session = null;
  try {
    session = await res.json();
  } catch {
    session = null;
  }

  const accessToken =
    typeof session?.accessToken === 'string' && session.accessToken.trim()
      ? session.accessToken.trim()
      : null;

  if (!accessToken) {
    throw createAuthError(
      'Session response did not include an accessToken; cookies may be expired.',
      'AUTH_EXPIRED',
      res.status,
    );
  }

  const setCookies =
    typeof res.headers?.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const nextCookieHeader =
    setCookies.length > 0 ? mergeSetCookies(cookieHeader, setCookies) : cookieHeader;

  const jwtPayload = decodeJwtPayload(accessToken);
  const accountId =
    session?.account?.id ??
    jwtPayload?.['https://api.openai.com/auth']?.chatgpt_account_id ??
    jwtPayload?.chatgpt_account_id ??
    extractCookieValue(nextCookieHeader, '_account') ??
    current.accountId ??
    null;

  const expiresAt = resolveExpiryIso(accessToken, session?.expires ?? null);
  const clearAuthCooldown =
    current.cooldownReason === 'AUTH_EXPIRED' || current.cooldownReason === 'http_401';
  const expectedAccountId = current.accountId ?? null;

  if (accountName) {
    const freshStore = loadAuthStore(opts);
    const freshRec = freshStore.accounts[accountName];
    const cookiesChanged = Boolean(freshRec?.cookies && freshRec.cookies !== cookieHeader);
    const accountChanged = Boolean(
      expectedAccountId && freshRec?.accountId && freshRec.accountId !== expectedAccountId,
    );
    if (!freshRec || cookiesChanged || accountChanged) {
      return {
        ...current,
        cookies: nextCookieHeader,
        cookieHeader: nextCookieHeader,
        accessToken,
        accountId,
        expiresAt,
        email: session?.user?.email ?? jwtPayload?.email ?? current.email ?? null,
        ...(clearAuthCooldown ? { cooldownUntil: null, cooldownReason: null } : {}),
        updatedAt: new Date().toISOString(),
      };
    }
    const clearFreshAuthCooldown =
      freshRec.cooldownReason === 'AUTH_EXPIRED' || freshRec.cooldownReason === 'http_401';
    const merged = normalizeAccountRecord({
      ...freshRec,
      cookies: nextCookieHeader,
      accessToken,
      accountId: accountId ?? freshRec.accountId ?? null,
      expiresAt,
      email: session?.user?.email ?? jwtPayload?.email ?? freshRec.email ?? null,
      ...(clearFreshAuthCooldown ? { cooldownUntil: null, cooldownReason: null } : {}),
      updatedAt: new Date().toISOString(),
    });
    freshStore.accounts[accountName] = merged;
    saveAuthStore(freshStore, opts);
    return hydrateAccountForCaller(accountName, merged);
  }

  const updated = {
    ...current,
    cookies: nextCookieHeader,
    cookieHeader: nextCookieHeader,
    accessToken,
    accountId,
    expiresAt,
    email: session?.user?.email ?? jwtPayload?.email ?? current.email ?? null,
    ...(clearAuthCooldown ? { cooldownUntil: null, cooldownReason: null } : {}),
    updatedAt: new Date().toISOString(),
  };

  return saveAuth(updated, { ...opts, account: accountName ?? undefined });
}

export async function addAccount(
  {
    name,
    token,
    cookieFile,
    file,
    accountId,
    roomId,
    maxConcurrency,
    skipRefresh = false,
    skipRoomAutoBind = false,
  } = {},
  opts = {},
) {
  const validName = validateAccountName(name);
  let cookieHeader = '';
  let parsedAccountId = null;
  let parsedToken = null;
  let parsedRoomId = null;
  let source = null;

  if (file) {
    const resolvedPath = path.resolve(file);
    const rawText = fs.readFileSync(resolvedPath, 'utf8');
    const parsed = parseCookieInput(rawText);
    if (parsed.cookieHeader) cookieHeader = parsed.cookieHeader;
    if (parsed.accountIdFromCookie) parsedAccountId = parsed.accountIdFromCookie;
    if (parsed.accessToken) parsedToken = parsed.accessToken;
    if (parsed.roomId) parsedRoomId = parsed.roomId;
    source = resolvedPath;
  }
  if (cookieFile) {
    const resolvedCookiePath = path.resolve(cookieFile);
    const rawCookieText = fs.readFileSync(resolvedCookiePath, 'utf8');
    const parsed = parseCookieInput(rawCookieText);
    if (parsed.cookieHeader) cookieHeader = parsed.cookieHeader;
    if (!parsedAccountId && parsed.accountIdFromCookie) {
      parsedAccountId = parsed.accountIdFromCookie;
    }
    if (!parsedToken && parsed.accessToken) parsedToken = parsed.accessToken;
    if (!parsedRoomId && parsed.roomId) parsedRoomId = parsed.roomId;
    if (!source) source = resolvedCookiePath;
  }

  const finalToken = (typeof token === 'string' && token.trim() ? token.trim() : null) ?? parsedToken;
  if (!finalToken && !cookieHeader) {
    throw createAuthError(
      'addAccount requires at least one of --token, --cookie-file, or --file.',
      'INVALID_ARGS',
    );
  }

  const jwtPayload = decodeJwtPayload(finalToken);
  const store = loadAuthStore(opts);
  const existing = store.accounts[validName] ?? {};
  const explicitRoomId =
    typeof roomId === 'string' && roomId.trim() ? roomId.trim() : null;

  const incomingAccountId =
    accountId ??
    parsedAccountId ??
    jwtPayload?.['https://api.openai.com/auth']?.chatgpt_account_id ??
    jwtPayload?.chatgpt_account_id ??
    null;
  const incomingEmail = jwtPayload?.email ?? null;
  const sameAccountId =
    Boolean(incomingAccountId && existing.accountId) && incomingAccountId === existing.accountId;
  const sameEmail =
    !incomingAccountId &&
    Boolean(incomingEmail && existing.email) &&
    incomingEmail.toLowerCase() === existing.email.toLowerCase();
  const identityConfirmedSame = sameAccountId || sameEmail;

  const record = normalizeAccountRecord({
    cookies: cookieHeader || (identityConfirmedSame ? existing.cookies || '' : ''),
    accessToken: finalToken ?? (identityConfirmedSame && !cookieHeader ? existing.accessToken ?? null : null),
    accountId: incomingAccountId ?? (identityConfirmedSame ? existing.accountId ?? null : null),
    roomId: explicitRoomId ?? parsedRoomId ?? (identityConfirmedSame ? existing.roomId ?? null : null),
    maxConcurrency: maxConcurrency ?? existing.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
    cooldownUntil: null,
    cooldownReason: null,
    email: incomingEmail ?? (identityConfirmedSame ? existing.email ?? null : null),
    source: source ?? (identityConfirmedSame ? existing.source : undefined),
    updatedAt: new Date().toISOString(),
  });

  store.accounts[validName] = record;
  if (!store.defaultAccount) {
    store.defaultAccount = validName;
  }
  saveAuthStore(store, opts);

  if (cookieHeader && !finalToken && !skipRefresh) {
    await refreshSession(validName, opts);
  }

  let updatedStore = loadAuthStore(opts);
  const currentRec = updatedStore.accounts[validName];
  const hasExplicitListDots = typeof opts.listDotsFn === 'function';
  const disableAutoBind =
    Boolean(skipRoomAutoBind || opts.skipRoomAutoBind) ||
    opts.listDotsFn === null ||
    (!hasExplicitListDots && Boolean(skipRefresh || opts.skipRefresh));

  let roomAutoBound = false;
  let roomAutoBindWarning = null;

  if (!explicitRoomId && !currentRec?.roomId && Boolean(currentRec?.accessToken) && !disableAutoBind) {
    const expectedToken = currentRec.accessToken;
    const expectedCookies = currentRec.cookies ?? null;
    const expectedAccountId = currentRec.accountId ?? null;
    try {
      let dots;
      if (hasExplicitListDots) {
        dots = await opts.listDotsFn({
          account: validName,
          limit: 5,
          authFile: opts.authFile,
        });
      } else {
        const { listDots } = await import('./client.mjs');
        dots = await listDots(5, {
          account: validName,
          authFile: opts.authFile,
        });
      }
      const list = Array.isArray(dots) ? dots : [];
      const withRoom = list.filter(
        (d) => typeof d?.room_id === 'string' && d.room_id.trim(),
      );
      const picked =
        withRoom.find(
          (d) => typeof d?.status === 'string' && d.status.toLowerCase() === 'active',
        ) ??
        withRoom[0] ??
        null;
      if (picked) {
        const freshStore = loadAuthStore(opts);
        const freshRec = freshStore.accounts[validName];
        const sameCred =
          freshRec?.accessToken === expectedToken ||
          Boolean(expectedCookies && freshRec?.cookies === expectedCookies);
        const sameAccount =
          !expectedAccountId || !freshRec?.accountId || freshRec.accountId === expectedAccountId;
        const stillUnboundSameCred =
          Boolean(freshRec) && !freshRec.roomId && sameCred && sameAccount;
        if (stillUnboundSameCred) {
          freshStore.accounts[validName] = {
            ...freshRec,
            roomId: picked.room_id.trim(),
            updatedAt: new Date().toISOString(),
          };
          saveAuthStore(freshStore, opts);
          updatedStore = loadAuthStore(opts);
          roomAutoBound = true;
        } else {
          updatedStore = freshStore;
        }
      } else {
        roomAutoBindWarning = 'No Dot with a room_id was found for this account.';
      }
    } catch (err) {
      roomAutoBindWarning = sanitizeWarningMessage(err?.message ?? String(err));
    }
  }

  const summary = redactAccountSummary(
    validName,
    updatedStore.accounts[validName],
    updatedStore.defaultAccount,
  );
  if (roomAutoBound) {
    summary.roomAutoBound = true;
  }
  if (roomAutoBindWarning) {
    summary.roomAutoBindWarning = roomAutoBindWarning;
  }
  return summary;
}

export async function importAuthFromFile(filePath, opts = {}) {
  const resolvedPath = path.resolve(filePath);
  const rawText = fs.readFileSync(resolvedPath, 'utf8');
  const { cookieHeader, accountIdFromCookie, accessToken, roomId } =
    parseCookieInput(rawText);

  const store = loadAuthStore(opts);
  const accountName = opts.account
    ? validateAccountName(opts.account)
    : (store.defaultAccount || 'default');
  const existing = store.accounts[accountName] ?? null;
  const jwtPayload = decodeJwtPayload(accessToken);
  const incomingAccountId =
    accountIdFromCookie ??
    jwtPayload?.['https://api.openai.com/auth']?.chatgpt_account_id ??
    jwtPayload?.chatgpt_account_id ??
    null;
  const incomingEmail = jwtPayload?.email ?? null;
  const identityConfirmedSame = Boolean(
    existing &&
      ((incomingAccountId && existing.accountId && incomingAccountId === existing.accountId) ||
        (!incomingAccountId &&
          incomingEmail &&
          existing.email &&
          incomingEmail.toLowerCase() === String(existing.email).toLowerCase())),
  );
  const preserved = identityConfirmedSame ? existing : {};

  const initialAuth = saveAuth(
    {
      maxConcurrency: existing?.maxConcurrency ?? 5,
      cookies: cookieHeader,
      cookieHeader,
      accessToken,
      accountId: incomingAccountId ?? preserved.accountId ?? null,
      roomId: roomId ?? preserved.roomId ?? null,
      expiresAt: resolveExpiryIso(accessToken),
      cooldownUntil: null,
      cooldownReason: null,
      email: incomingEmail ?? preserved.email ?? null,
      source: resolvedPath,
      updatedAt: new Date().toISOString(),
    },
    { ...opts, account: accountName },
  );

  const finalAuth =
    cookieHeader && !opts.skipRefresh
      ? await refreshSession(initialAuth, { ...opts, account: accountName })
      : initialAuth;

  return {
    ok: Boolean(finalAuth.accessToken),
    account: accountName,
    hasAccessToken: Boolean(finalAuth.accessToken),
    accountId: finalAuth.accountId ?? null,
    roomId: finalAuth.roomId ?? null,
    expiresAt: finalAuth.expiresAt ?? null,
    source: resolvedPath,
  };
}

export async function getValidAuth(forceRefresh = false, opts = {}) {
  const accountName = typeof opts === 'string' ? opts : opts?.account;
  const storeOpts = typeof opts === 'object' && opts !== null ? opts : {};
  let auth = loadAuth(accountName, storeOpts);
  if (!auth) {
    throw createAuthError(
      accountName
        ? `Authentication for account "${accountName}" is not configured.`
        : 'Authentication is not configured. Import cookies or credentials first.',
      'AUTH_EXPIRED',
    );
  }

  const expMs = getExpiryMs(auth);
  const isExpiringSoon =
    expMs !== null && expMs - Date.now() <= EXPIRY_BUFFER_SECONDS * 1000;
  const needsRefresh = forceRefresh || !auth.accessToken || isExpiringSoon;

  if (needsRefresh && auth.cookieHeader) {
    auth = await refreshSession(auth, { ...storeOpts, account: auth.name });
  }

  if (!auth.accessToken) {
    throw createAuthError(
      'No valid accessToken available and no cookies configured to refresh.',
      'AUTH_EXPIRED',
    );
  }

  return {
    name: auth.name,
    accessToken: auth.accessToken,
    accountId: auth.accountId ?? null,
    roomId: auth.roomId ?? null,
    cookieHeader: auth.cookieHeader ?? '',
    expiresAt: auth.expiresAt ?? resolveExpiryIso(auth.accessToken),
  };
}

export function getAuthHeaders(auth) {
  const headers = {
    authorization: `Bearer ${auth.accessToken}`,
    'content-type': 'application/json',
    'user-agent': USER_AGENT,
    'oai-language': 'en-US',
  };
  if (auth.accountId) {
    headers['chatgpt-account-id'] = auth.accountId;
  }
  return headers;
}

export function getAuthStatus(accountNameOrOpts, maybeOpts = {}) {
  let accountName = null;
  let opts = maybeOpts;
  if (typeof accountNameOrOpts === 'string') {
    accountName = accountNameOrOpts;
  } else if (accountNameOrOpts && typeof accountNameOrOpts === 'object') {
    accountName = accountNameOrOpts.account ?? null;
    opts = accountNameOrOpts;
  }

  const store = loadAuthStore(opts);
  const targetName = accountName || store.defaultAccount;
  const rec = targetName ? store.accounts[targetName] : null;
  if (!rec) {
    return {
      name: targetName ?? null,
      configured: false,
      hasCookies: false,
      hasAccessToken: false,
      accountId: null,
      roomId: null,
      expiresAt: null,
      isExpired: true,
      maxConcurrency: DEFAULT_MAX_CONCURRENCY,
      cooldownUntil: null,
      isDefault: false,
    };
  }

  const summary = redactAccountSummary(targetName, rec, store.defaultAccount);
  return {
    ...summary,
    configured: summary.hasCookies || summary.hasAccessToken,
  };
}
