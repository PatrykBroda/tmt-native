'use strict';
const fs   = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const pkg = require('./package.json');

const SESSION_ID  = randomUUID();
const APP_VERSION = pkg.version;
const PLATFORM    = process.platform === 'win32' ? 'windows'
                  : process.platform === 'darwin' ? 'macos' : 'linux';

const FLUSH_INTERVAL_MS = 8000;
const FLUSH_THRESHOLD   = 50;   // flush early when queue hits this
const MAX_BATCH         = 100;  // API hard limit
const MAX_MSG_LEN       = 8000;
const MAX_CTX_LEN       = 16384;
const VALID_LEVELS      = new Set(['debug', 'info', 'warn', 'error']);
const MAX_QUEUE         = 2000;            // logged out / offline for hours must not eat memory
const MAX_FILE_BYTES    = 2 * 1024 * 1024; // app.log rotates to app.old.log at 2 MB
const SECRET_KEYS       = /^(streamkey|stream_key|key|password|pass|token|eventstoken|authorization|cookie|cookies)$/i;

let _token     = null;
let _base      = process.env.API_BASE || 'https://admin.agencytmt.com';
let _queue     = [];
let _timer     = null;
let _backoffMs = 0;
let _failedAt  = 0;
let _flushing  = false;
let _logDir    = null;
let _fileBytes = -1;
let _dropped   = 0;

// ── local log file ─────────────────────────────────────────────────────────────
// Everything is also written to <userData>/logs/app.log, so there is something to
// send to support even when the app can't reach the server (or nobody is logged in).

function setLogDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); _logDir = dir; _fileBytes = -1; }
  catch { _logDir = null; }
}
function logFilePath() { return _logDir ? path.join(_logDir, 'app.log') : null; }

// Deep copy with stream keys / passwords / tokens blanked, so logs are safe to share.
function redact(value, depth = 0) {
  if (value == null || depth > 6) return value;
  if (Array.isArray(value)) return value.map(v => redact(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = (SECRET_KEYS.test(k) && v) ? '***' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

function writeLocal(entry) {
  const file = logFilePath();
  if (!file) return;
  try {
    let line = `${entry.clientTs} [${entry.level.toUpperCase()}] ${entry.message}`;
    if (entry.context != null) { try { line += ' ' + JSON.stringify(entry.context); } catch {} }
    line += '\n';
    if (_fileBytes < 0) { try { _fileBytes = fs.statSync(file).size; } catch { _fileBytes = 0; } }
    if (_fileBytes + line.length > MAX_FILE_BYTES) {
      try { fs.renameSync(file, path.join(_logDir, 'app.old.log')); } catch {}
      _fileBytes = 0;
    }
    fs.appendFileSync(file, line);
    _fileBytes += Buffer.byteLength(line);
  } catch {}
}

// The last `maxBytes` of the local log (older file first), for the support report.
function readLocalTail(maxBytes = 200000) {
  if (!_logDir) return '';
  let out = '';
  for (const name of ['app.old.log', 'app.log']) {
    try { out += fs.readFileSync(path.join(_logDir, name), 'utf8'); } catch {}
  }
  return out.length > maxBytes ? out.slice(-maxBytes) : out;
}

// ── public ─────────────────────────────────────────────────────────────────────

function setToken(token) { _token = token; }
function clearToken()    { _token = null; }
function setBase(base)   { if (base) _base = base; }

function push(level, message, context) {
  if (!message || typeof message !== 'string') return;
  if (!VALID_LEVELS.has(level)) level = 'info';

  const entry = {
    level,
    message:  message.slice(0, MAX_MSG_LEN),
    clientTs: new Date().toISOString(),
  };

  if (context != null) {
    try {
      const safe = redact(context);
      const s = JSON.stringify(safe);
      if (s.length <= MAX_CTX_LEN) entry.context = safe;
    } catch {}
  }

  writeLocal(entry);
  _queue.push(entry);
  // Bounded: drop the oldest when nobody can receive them (logged out / offline).
  if (_queue.length > MAX_QUEUE) {
    _dropped += _queue.length - MAX_QUEUE;
    _queue.splice(0, _queue.length - MAX_QUEUE);
  }
  if (_queue.length >= FLUSH_THRESHOLD) flush().catch(() => {});
}

// Sends one batch. Resolves true when the server accepted it.
async function flush(force = false) {
  if (!_token || _queue.length === 0 || _flushing) return false;

  // Respect backoff after failures (unless the user explicitly asked to send now)
  if (!force && _backoffMs > 0 && Date.now() - _failedAt < _backoffMs) return false;

  _flushing = true;
  const batch = _queue.splice(0, MAX_BATCH);

  try {
    const res = await fetch(`${_base}/api/desktop/logs`, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${_token}`,
      },
      body: JSON.stringify({
        appVersion: APP_VERSION,
        sessionId:  SESSION_ID,
        platform:   PLATFORM,
        logs:       batch,
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (res.status === 429 || res.status >= 500) {
      _queue.unshift(...batch);
      _backoffMs = Math.min((_backoffMs || 5000) * 2, 120000);
      _failedAt  = Date.now();
      return false;
    }
    _backoffMs = 0;
    return res.ok;
  } catch {
    _queue.unshift(...batch);
    _backoffMs = Math.min((_backoffMs || 5000) * 2, 120000);
    _failedAt  = Date.now();
    return false;
  } finally {
    _flushing = false;
  }
}

// Push everything that is queued, now. Resolves true only if the whole queue went
// out successfully (used by "Send logs to support" and on quit).
async function flushAll(maxMs = 10000) {
  if (!_token) return false;
  const deadline = Date.now() + maxMs;
  while (_flushing && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
  while (_queue.length && Date.now() < deadline) {
    if (!(await flush(true))) return false;
  }
  return _queue.length === 0;
}

function start(token, base) {
  if (token) _token = token;
  if (base)  _base  = base;
  if (_timer) return;
  _timer = setInterval(() => flush().catch(() => {}), FLUSH_INTERVAL_MS);
  if (_timer.unref) _timer.unref();
}

function stop() {
  clearInterval(_timer);
  _timer = null;
  flush().catch(() => {});
}

async function getLogs(params = {}) {
  if (!_token) return null;
  const qs = new URLSearchParams();
  if (params.level)  qs.set('level',  params.level);
  if (params.since)  qs.set('since',  params.since);
  if (params.until)  qs.set('until',  params.until);
  if (params.limit)  qs.set('limit',  String(params.limit));
  if (params.before) qs.set('before', String(params.before));
  try {
    const res = await fetch(`${_base}/api/desktop/logs?${qs}`, {
      headers: { 'Authorization': `Bearer ${_token}` },
      signal:  AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return res.json();
  } catch {
    return null;
  }
}

// ── exports ────────────────────────────────────────────────────────────────────

const logger = {
  debug: (msg, ctx) => push('debug', msg, ctx),
  info:  (msg, ctx) => push('info',  msg, ctx),
  warn:  (msg, ctx) => push('warn',  msg, ctx),
  error: (msg, ctx) => push('error', msg, ctx),
  setToken,
  clearToken,
  setBase,
  start,
  stop,
  flush,
  flushAll,
  getLogs,
  setLogDir,
  logFilePath,
  readLocalTail,
  redact,
  get logDir()     { return _logDir; },
  get queued()     { return _queue.length; },
  get dropped()    { return _dropped; },
  get sessionId()  { return SESSION_ID; },
  get appVersion() { return APP_VERSION; },
  get platform()   { return PLATFORM; },
};

module.exports = logger;
