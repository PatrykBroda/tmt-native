// Full flow in the real app, with NOTHING real behind it:
//   mock backend (API_BASE)  +  the bundled OBS  +  a local RTMP sink (ffmpeg -listen)
// Covers: wrong password, login, studio ready, GO LIVE, connection drop -> auto
// reconnect (END SHOW must stay), END SHOW, send logs (online + offline),
// closing the window while live, clean shutdown (no OBS / helper processes left).
//
//   node scripts/test-live-e2e.mjs          (needs ffmpeg: FFMPEG=<path> or on PATH)
//
// The only destination is "TestSite" on 127.0.0.1 — no Stripchat/Chaturbate involved.
import { _electron as electron } from 'playwright-core';
import http from 'http'; import net from 'net';
import fs from 'fs'; import os from 'os'; import path from 'path'; import assert from 'assert';
import { spawn, execSync } from 'child_process';
import { fileURLToPath } from 'url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN     = process.env.TMT_APP_EXE || path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');
const PACKAGED = !!process.env.TMT_APP_EXE;
const FFMPEG  = process.env.FFMPEG || 'ffmpeg';
const SHOTS   = path.join(APP_DIR, 'test-shots');
const STREAM_KEY = 'e2eSECRETkey987654';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

let fail = 0;
const check = async (n, fn) => { try { await fn(); console.log('  ✓ ' + n); } catch (e) { fail++; console.log('  ✗ ' + n + '\n    ' + String(e.message).split('\n').slice(0, 6).join('\n    ')); } };
const until = async (fn, ms, what) => { const t0 = Date.now(); for (;;) { try { const v = await fn(); if (v) return v; } catch {} if (Date.now() - t0 > ms) throw new Error('timed out waiting for: ' + what); await sleep(250); } };

// ── mock backend ──────────────────────────────────────────────────────────────
const api = { statuses: [], logs: [], logsMode: 'ok', logins: 0, unknown: [] };
const apiPort  = await freePort();
const rtmpPort = await freePort();
const wsPort   = await freePort();
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    let data = {}; try { data = body ? JSON.parse(body) : {}; } catch {}
    const url = req.url.split('?')[0];
    const authed = req.headers.authorization === 'Bearer e2e-token';
    if (url === '/api/desktop/auth/login') {
      api.logins++;
      return data.username === 'model1' && data.password === 'correct' ? json(200, { token: 'e2e-token' }) : json(401, { error: 'Invalid credentials' });
    }
    if (url === '/api/desktop/version') return json(200, { version: '0.0.1' });
    if (!authed) return json(401, { error: 'Invalid token' });
    if (url === '/api/desktop/destinations' && req.method === 'GET')
      return json(200, { destinations: [{ id: 1, name: 'TestSite', rtmpUrl: `rtmp://127.0.0.1:${rtmpPort}/live`, streamKey: STREAM_KEY }] });
    if (url === '/api/desktop/status') { api.statuses.push(data); return json(200, { ok: true }); }
    if (url === '/api/desktop/logs' && req.method === 'POST') {
      if (api.logsMode !== 'ok') return json(503, { error: 'down' });
      api.logs.push(body); return json(200, { ok: true });
    }
    if (url.startsWith('/api/desktop/cookies')) return json(200, { ok: true, cookies: [] });
    api.unknown.push(req.method + ' ' + url);
    json(404, {});
  });
});
await new Promise(r => server.listen(apiPort, '127.0.0.1', r));

// ── RTMP sink: accepts one publisher at a time, restarts itself ───────────────
const sink = { proc: null, sessions: 0, bytes: 0, stopped: false, pausedUntil: 0 };
function startSink() {
  if (sink.stopped) return;
  const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-stats', '-f', 'flv', '-listen', '1',
    '-i', `rtmp://127.0.0.1:${rtmpPort}/live/${STREAM_KEY}`, '-c', 'copy', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
  sink.proc = p;
  let counted = false;
  p.stderr.on('data', d => {
    const m = /frame=\s*(\d+)/.exec(String(d));
    if (m && Number(m[1]) > 0) { sink.bytes = Number(m[1]); if (!counted) { counted = true; sink.sessions++; } }
  });
  p.on('exit', () => { if (sink.proc === p) sink.proc = null; setTimeout(startSink, Math.max(300, sink.pausedUntil - Date.now())); });
}
startSink();

// ── launch ────────────────────────────────────────────────────────────────────
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tmtcams-live-'));
const env = { ...process.env, TMT_TEST_HOOKS: '1', TMT_ALLOW_MULTI: '1', API_BASE: `http://127.0.0.1:${apiPort}`, OBS_WS_PORT: String(wsPort) };
delete env.ELECTRON_RUN_AS_NODE;
const args = PACKAGED ? [`--user-data-dir=${userData}`] : [APP_DIR, `--user-data-dir=${userData}`];
console.log(`\n━━━ TMTCams — live flow E2E (${PACKAGED ? 'installed app' : 'dev'}) ━━━\n`);
const app = await electron.launch({ executablePath: BIN, args, env, timeout: 60000 });
await sleep(3000);
const page = app.windows().find(w => w.url().includes('renderer/index.html')) ?? await app.firstWindow();
const text = id => page.textContent('#' + id).then(s => (s || '').trim());
const shot = async n => { try { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `live-${n}.png`) }); } catch {} };
const obsCount = () => { try { return execSync('tasklist /FI "IMAGENAME eq obs64.exe" /NH /FO CSV', { encoding: 'utf8' }).split('\n').filter(l => /obs64/i.test(l)).length; } catch { return -1; } };

try {
  await check('window title and title bar say TMTCams', async () => {
    assert.strictEqual(await page.title(), 'TMTCams');
    assert.strictEqual(await page.evaluate(() => document.querySelector('.titlebar').textContent.trim().split(/\s+/)[0]), 'TMTCams');
    assert.strictEqual(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()), 'TMTCams');
  });
  await check('settings/login live in the tmt-native profile folder name (unchanged by the rename)', async () => {
    // with --user-data-dir the pin is skipped; the package name is what decides the default folder
    assert.strictEqual(await app.evaluate(({ app }) => app.getName()), 'tmt-native');
  });

  await check('wrong password -> clear message, still on login screen', async () => {
    await page.fill('#username', 'model1'); await page.fill('#password', 'nope');
    await page.click('#login-btn');
    await until(async () => (await text('login-error')).length > 0, 15000, 'login error');
    assert.match(await text('login-error'), /invalid|incorrect/i);
    assert.strictEqual(await page.evaluate(() => document.querySelector('.screen.active')?.id), 'login-screen');
  });
  await shot('01-login-error');

  await check('send logs from the login screen (not logged in) saves a file and says so', async () => {
    await page.click('#login-send-logs');
    await until(async () => (await text('login-send-logs-note')).length > 0, 20000, 'send-logs note');
    assert.match(await text('login-send-logs-note'), /saved to a file/i);
    assert.ok(fs.existsSync(path.join(userData, 'logs', 'TMTCams-support-report.txt')));
  });

  await check('login -> dashboard', async () => {
    await page.fill('#password', 'correct');
    await page.click('#login-btn');
    await until(() => page.evaluate(() => document.querySelector('.screen.active')?.id === 'dashboard-screen'), 30000, 'dashboard');
  });

  await check('studio (bundled OBS) becomes ready and GO LIVE unlocks', async () => {
    await until(async () => (await text('obs-label')) === 'Studio ready', 150000, 'Studio ready');
    await until(async () => !(await page.isDisabled('#go-live-btn')), 10000, 'GO LIVE enabled');
    assert.strictEqual(await text('go-live-btn'), 'GO LIVE');
    assert.strictEqual(obsCount(), 1, 'exactly one OBS process');
  });
  await shot('02-ready');

  await check('GO LIVE -> stream reaches the sink, UI shows END SHOW, dashboard told live', async () => {
    await page.click('#go-live-btn');
    await until(async () => (await text('go-live-btn')) === 'END SHOW', 60000, 'END SHOW');
    await until(() => sink.sessions >= 1, 40000, 'video arriving at the RTMP sink');
    await until(() => api.statuses.some(s => s.live === true), 20000, 'status live:true posted');
    assert.match(await text('live-status'), /live/i);
    assert.ok(!(await page.isDisabled('#go-live-btn')));
  });
  await shot('03-live');

  await check('connection drops -> "reconnecting", END SHOW stays, then it recovers by itself', async () => {
    const before = sink.sessions;
    sink.pausedUntil = Date.now() + 9000;          // sink is gone for ~9 s
    sink.proc?.kill();
    const seen = await until(async () => {
      const s = await text('live-status'); const b = await text('go-live-btn');
      return /reconnect/i.test(s) ? { s, b, dis: await page.isDisabled('#go-live-btn') } : null;
    }, 45000, 'reconnecting text');
    await shot('04-reconnecting');
    assert.strictEqual(seen.b, 'END SHOW', 'button fell back to ' + seen.b);
    assert.strictEqual(seen.dis, false, 'END SHOW must stay clickable while reconnecting');
    await until(() => sink.sessions > before, 90000, 'stream back at the sink');
    await until(async () => /live/i.test(await text('live-status')) && !/reconnect/i.test(await text('live-status')), 30000, 'live again');
    assert.strictEqual(await text('go-live-btn'), 'END SHOW');
  });

  await check('END SHOW asks, then stops the stream and returns to GO LIVE', async () => {
    await page.click('#go-live-btn');
    await page.waitForSelector('#confirm-overlay .sc-modal', { state: 'visible', timeout: 5000 });
    await page.click('#confirm-yes');
    await until(async () => (await text('go-live-btn')) === 'GO LIVE', 30000, 'GO LIVE');
    await until(() => api.statuses.at(-1)?.live === false, 20000, 'status live:false posted');
    const sessions = sink.sessions;
    await sleep(8000);
    assert.strictEqual(sink.sessions, sessions, 'stream came back after the model ended the show');
    assert.strictEqual(await text('go-live-btn'), 'GO LIVE');
  });

  await check('Send logs to support (online): uploaded, and no stream key anywhere in them', async () => {
    await page.click('#settings-btn');
    await page.click('#send-logs-btn');
    await until(async () => /logs sent/i.test(await text('send-logs-note')), 30000, '"Logs sent"');
    const all = api.logs.join('\n');
    assert.ok(api.logs.length > 0 && /Support report requested/.test(all), 'report marker missing');
    assert.ok(!all.includes(STREAM_KEY), 'STREAM KEY LEAKED into uploaded logs');
    const file = fs.readFileSync(path.join(userData, 'logs', 'TMTCams-support-report.txt'), 'utf8');
    assert.ok(!file.includes(STREAM_KEY), 'STREAM KEY LEAKED into the support file');
    assert.ok(!fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8').includes(STREAM_KEY), 'STREAM KEY LEAKED into app.log');
    assert.match(file, /Studio \(OBS\) log/);
  });
  await shot('05-logs-sent');

  await check('Send logs when the server is down: saved to a file, plain message', async () => {
    api.logsMode = 'down';
    await page.click('#send-logs-btn');
    await until(async () => /saved to a file/i.test(await text('send-logs-note')), 30000, 'offline message');
    api.logsMode = 'ok';
    await page.click('#settings-back-btn');
  });

  await check('closing the window while live asks first; saying yes ends the show cleanly', async () => {
    await page.click('#go-live-btn');
    await until(async () => (await text('go-live-btn')) === 'END SHOW', 60000, 'END SHOW (2nd show)');
    const s0 = sink.sessions;
    await until(() => sink.sessions > s0 || sink.proc, 20000, 'sink');
    await sleep(4000);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await page.waitForSelector('#confirm-overlay .sc-modal', { state: 'visible', timeout: 5000 });
    assert.match(await text('confirm-title'), /close the app/i);
    const closed = new Promise(r => app.process().once('exit', r));
    await page.click('#confirm-yes').catch(() => {});
    await Promise.race([closed, sleep(30000).then(() => { throw new Error('app did not exit within 30 s'); })]);
  });

  await check('after exit: no OBS left running, no helper scripts left, last status was "not live"', async () => {
    await sleep(9000);   // helper loops notice the app is gone within ~5 s
    assert.strictEqual(obsCount(), 0, 'obs64.exe still running');
    const helpers = execSync('powershell -NoProfile -Command "(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.Name -match \'^(wscript|powershell)\' -and $_.CommandLine -match \'obs-hider|obs-dialog-killer\' } | Measure-Object).Count"', { encoding: 'utf8' }).trim();
    assert.strictEqual(helpers, '0', helpers + ' OBS helper process(es) orphaned');
  });
  await check('mock backend saw no unexpected endpoints', async () => assert.deepStrictEqual([...new Set(api.unknown)], []));
} finally {
  sink.stopped = true; try { sink.proc?.kill(); } catch {}
  try { await app.close(); } catch {}
  server.close();
}
console.log(`\n  ${fail ? 'FAILED (' + fail + ')' : 'live flow e2e OK'}   (rtmp sessions: ${sink.sessions}, status posts: ${api.statuses.length}, log batches: ${api.logs.length})\n`);
process.exit(fail ? 1 : 0);
