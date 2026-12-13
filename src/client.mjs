import { randomUUID } from 'node:crypto';
import { getValidAuth, getAuthHeaders } from './auth.mjs';

const BASE_ORIGIN = 'https://chatgpt.com';

function resolveUrl(path) {
  if (path.startsWith('http://') || path.startsWith('https://')) return path;
  if (path.startsWith('/')) return `${BASE_ORIGIN}${path}`;
  return `${BASE_ORIGIN}/backend-api/${path}`;
}

function isJsonBody(body) {
  return (
    body !== undefined &&
    body !== null &&
    typeof body === 'object' &&
    !(body instanceof Uint8Array) &&
    !(body instanceof ArrayBuffer) &&
    !(body instanceof FormData) &&
    !(body instanceof URLSearchParams) &&
    !(body instanceof Blob)
  );
}

function isAfterTimestamp(candidateIso, afterIso) {
  if (!candidateIso) return false;
  if (!afterIso) return true;
  const candidateMs = Date.parse(candidateIso);
  const afterMs = Date.parse(afterIso);
  if (!Number.isNaN(candidateMs) && !Number.isNaN(afterMs)) {
    return candidateMs > afterMs;
  }
  return String(candidateIso) > String(afterIso);
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function apiFetch(path, opts = {}) {
  const url = resolveUrl(path);
  const { account, authFile, ...fetchOpts } = opts;
  const authOpts = {};
  if (account) authOpts.account = account;
  if (authFile) authOpts.authFile = authFile;

  const send = async (forceRefresh) => {
    const auth = await getValidAuth(forceRefresh, authOpts);
    const headers = {
      accept: 'application/json',
      ...getAuthHeaders(auth),
      ...(fetchOpts.headers ?? {}),
    };

    let body = fetchOpts.body;
    if (isJsonBody(body)) {
      body = JSON.stringify(body);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
      }
    }

    return fetch(url, { ...fetchOpts, headers, body });
  };

  let res = await send(false);
  if (res.status === 401) {
    res.body?.cancel?.().catch(() => {});
    res = await send(true);
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    const snippet = raw
      .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[REDACTED_JWT]')
      .replace(/\b(?:cookie|set-cookie)\s*[:=]\s*[^\r\n;]+/gi, '[REDACTED_COOKIE]')
      .slice(0, 300);
    const err = new Error(`ChatGPT API ${res.status} on ${path}${snippet ? `: ${snippet}` : ''}`);
    err.status = res.status;
    if (res.status === 401) err.code = 'AUTH_EXPIRED';
    else if (res.status === 403) err.code = 'CF_CHALLENGE';
    else if (res.status === 429) {
      err.code = 'RATE_LIMITED';
      const retryAfter = res.headers?.get?.('retry-after');
      if (retryAfter) {
        const secs = Number(retryAfter);
        if (Number.isFinite(secs) && secs >= 0) {
          err.retryAfterMs = Math.round(secs * 1000);
        } else {
          const untilMs = Date.parse(retryAfter);
          if (Number.isFinite(untilMs)) {
            err.retryAfterMs = Math.max(0, untilMs - Date.now());
          }
        }
      }
    } else err.code = 'HTTP_ERROR';
    throw err;
  }

  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function listDots(limit = 20, opts = {}) {
  const data = await apiFetch(
    `/backend-api/tbo?limit=${encodeURIComponent(limit)}&include_room_preview=false`,
    opts,
  );
  const items = Array.isArray(data?.items)
    ? data.items.filter((item) => item && typeof item === 'object')
    : [];
  return items.map((item) => ({
    dot_id: item.id,
    name: item.display_name ?? item.name ?? '',
    room_id: item.messaging_room_id ?? null,
    status: item.status ?? null,
    active_root_thread_id: item.active_root_thread_id ?? null,
    is_primary: Boolean(item.is_primary),
  }));
}

export async function getRoom(roomId, opts = {}) {
  return apiFetch(`/backend-api/messaging/rooms/${encodeURIComponent(roomId)}`, opts);
}

export async function getMessages(roomId, limit = 32, opts = {}) {
  const fetchOpts = {};
  if (opts.signal) fetchOpts.signal = opts.signal;
  if (opts.account) fetchOpts.account = opts.account;
  if (opts.authFile) fetchOpts.authFile = opts.authFile;

  const data = await apiFetch(
    `/backend-api/messaging/rooms/${encodeURIComponent(roomId)}/messages?limit=${encodeURIComponent(limit)}`,
    fetchOpts,
  );
  const items = Array.isArray(data?.items)
    ? data.items.filter((m) => m && typeof m === 'object')
    : [];
  return items.map((m) => ({
    id: m.id,
    created_at: m.created_at,
    is_dot: String(m.account_user_id ?? '').startsWith('calpico-member-'),
    text: m.content?.text ?? '',
    attachments: Array.isArray(m.content?.attachments) ? m.content.attachments : [],
    meta: m.message_metadata ?? null,
    request_id: m.request_id ?? null,
  }));
}

export async function sendMessage(roomId, text, opts = {}) {
  const requestId = opts.request_id ?? randomUUID();
  const timezoneOffsetMin = opts.timezone_offset_min ?? new Date().getTimezoneOffset();
  const data = await apiFetch(
    `/backend-api/messaging/rooms/${encodeURIComponent(roomId)}/messages`,
    {
      method: 'POST',
      body: {
        content: { text },
        request_id: requestId,
        idempotency_token: requestId,
        timezone_offset_min: timezoneOffsetMin,
      },
      signal: opts.signal,
      account: opts.account,
      authFile: opts.authFile,
    },
  );
  const msg = data?.message ?? data ?? {};
  return {
    id: msg.id ?? null,
    created_at: msg.created_at ?? new Date().toISOString(),
    request_id: msg.request_id ?? requestId,
    room_id: roomId,
  };
}

export async function getWsUrl(opts = {}) {
  const data = await apiFetch('/backend-api/celsius/ws/user', opts);
  if (!data?.websocket_url) {
    throw new Error('Missing websocket_url in /backend-api/celsius/ws/user response');
  }
  return data.websocket_url;
}

export async function waitForDotMessages(
  roomId,
  afterIso,
  { timeoutMs = 60000, pollMs = 1500, settleMs = 0, signal, account, authFile } = {},
) {
  const deadline = Date.now() + timeoutMs;

  const fetchMatching = async () => {
    const remaining = deadline - new Date().getTime();
    if (remaining <= 0) {
      const err = new Error(`Timed out after ${timeoutMs}ms waiting for Dot messages in room ${roomId}`);
      err.code = 'TIMEOUT';
      throw err;
    }
    const timeoutSig = AbortSignal.timeout(remaining);
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
    let messages;
    try {
      messages = await getMessages(roomId, 16, { account, authFile, signal: reqSignal });
    } catch (err) {
      if (timeoutSig.aborted && !signal?.aborted) {
        const timeoutErr = new Error(`Timed out after ${timeoutMs}ms waiting for Dot messages in room ${roomId}`);
        timeoutErr.code = 'TIMEOUT';
        throw timeoutErr;
      }
      throw err;
    }
    return messages.filter((m) => m.is_dot && isAfterTimestamp(m.created_at, afterIso));
  };

  while (true) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error('Aborted');
    }

    const matched = await fetchMatching();
    if (matched.length > 0) {
      if (settleMs > 0) {
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          await sleep(Math.min(settleMs, remaining), signal);
          return fetchMatching();
        }
      }
      return matched;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const err = new Error(`Timed out after ${timeoutMs}ms waiting for Dot messages in room ${roomId}`);
      err.code = 'TIMEOUT';
      throw err;
    }

    await sleep(Math.min(pollMs, remaining), signal);
  }
}
