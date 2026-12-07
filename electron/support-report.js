'use strict';
// Builds the text file behind "Send logs to support". Pure (no Electron) so it
// can be unit-tested. Everything that goes in is scrubbed of stream keys,
// passwords and tokens first — a model must be able to share this safely.

const SECRET_JSON = /("(?:key|stream_?key|streamKey|password|pass|token|events_?token|eventsToken|authorization|bearer_token|cookie)"\s*:\s*")((?:[^"\\]|\\.)+)(")/gi;
const SECRET_KV   = /\b(stream[_ ]?key|password|token|authorization)(\s*[=:]\s*)(?!["{[])(\S+)/gi;
const RTMP_URL    = /\b(rtmps?:\/\/[^\s"'/]+(?:\/[^\s"'/]+)?)\/([^\s"']{6,})/gi;
const BEARER      = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g;

function scrubText(text) {
  if (text == null) return '';
  return String(text)
    .replace(SECRET_JSON, '$1***$3')
    .replace(BEARER, '$1***')
    .replace(RTMP_URL, '$1/***')
    .replace(SECRET_KV, '$1$2***');
}

function tail(text, maxBytes) {
  const s = String(text || '');
  return s.length > maxBytes ? '…(earlier lines cut)…\n' + s.slice(-maxBytes) : s;
}

// info: { appName, version, platform, osVersion, sessionId, username, obsConnected,
//         live, wantLive, destinations:[{name,enabled}], appLog, obsLog, extra }
function buildReport(info = {}) {
  const dests = (info.destinations || [])
    .map(d => `  - ${d.name || '?'} (${d.enabled === false ? 'off' : 'on'})`).join('\n') || '  (none)';
  const head = [
    `${info.appName || 'TMTCams'} support report`,
    `Created:      ${info.ts || new Date().toISOString()}`,
    `Version:      ${info.version || '?'}`,
    `System:       ${info.platform || '?'} ${info.osVersion || ''}`.trimEnd(),
    `Session:      ${info.sessionId || '?'}`,
    `Account:      ${info.username || '(not logged in)'}`,
    `Studio (OBS): ${info.obsConnected ? 'connected' : 'not connected'}`,
    `Live:         ${info.live ? 'yes' : 'no'}${info.wantLive && !info.live ? ' (trying to reconnect)' : ''}`,
    'Sites:',
    dests,
  ];
  if (info.extra) head.push('', scrubText(typeof info.extra === 'string' ? info.extra : JSON.stringify(info.extra, null, 2)));
  return [
    head.join('\n'),
    '',
    '──────── App log ────────',
    scrubText(tail(info.appLog, 400000)) || '(empty)',
    '',
    '──────── Studio (OBS) log ────────',
    scrubText(tail(info.obsLog, 300000)) || '(no log found)',
    '',
  ].join('\n');
}

module.exports = { scrubText, buildReport, tail };
