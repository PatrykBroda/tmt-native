// logger: local file + rotation, bounded queue, secret redaction, flushAll.
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const logger = require('../logger');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmtcams-log-'));
  logger.setLogDir(dir);

  // 1. secrets never reach the log (file or queue)
  logger.info('dest added', { name: 'Chaturbate', streamKey: 'SUPERSECRET', nested: { password: 'pw', token: 't0k', ok: 1 }, list: [{ key: 'k1' }] });
  const text = fs.readFileSync(path.join(dir, 'app.log'), 'utf8');
  assert(!/SUPERSECRET|"pw"|t0k|k1/.test(text), 'secret leaked to file: ' + text);
  assert(/"streamKey":"\*\*\*"/.test(text) && /"ok":1/.test(text));
  assert.deepStrictEqual(logger.redact({ a: { Authorization: 'x', b: [1, { cookie: 'c' }] } }), { a: { Authorization: '***', b: [1, { cookie: '***' }] } });
  assert.strictEqual(logger.redact({ key: '' }).key, '', 'empty stays empty');

  // 2. queue is bounded while nobody is logged in
  for (let i = 0; i < 2600; i++) logger.debug('x' + i);
  assert(logger.queued <= 2000, 'queue unbounded: ' + logger.queued);
  assert(logger.dropped >= 600, 'dropped not counted');

  // 3. rotation at 2 MB keeps exactly one old file
  const big = 'y'.repeat(7000);
  for (let i = 0; i < 700; i++) logger.info(big);
  assert(fs.existsSync(path.join(dir, 'app.old.log')), 'no rotation');
  assert(fs.statSync(path.join(dir, 'app.log')).size <= 2 * 1024 * 1024 + 8000);
  assert(logger.readLocalTail(5000).length <= 5000);

  // 4. flushAll: false without token; with token sends everything in batches of <=100
  assert.strictEqual(await logger.flushAll(500), false);
  const realFetch = global.fetch;
  const sent = [];
  let failOnce = true;
  global.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    assert(/\/api\/desktop\/logs$/.test(url));
    assert.strictEqual(opts.headers.Authorization, 'Bearer T');
    assert(body.logs.length <= 100);
    sent.push(body.logs.length);
    return { ok: true, status: 200 };
  };
  logger.setBase('http://127.0.0.1:1');
  logger.setToken('T');
  assert.strictEqual(await logger.flushAll(20000), true);
  assert.strictEqual(logger.queued, 0);
  assert(sent.reduce((a, b) => a + b, 0) >= 2000);

  // 5. server down → flushAll reports failure and keeps the entries
  global.fetch = async () => { throw new Error('offline'); };
  logger.info('kept');
  assert.strictEqual(await logger.flushAll(2000), false);
  assert.strictEqual(logger.queued, 1);
  global.fetch = realFetch;
  logger.clearToken();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('logger OK');
})().catch(e => { console.error(e); process.exit(1); });
