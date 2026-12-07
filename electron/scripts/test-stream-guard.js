const assert = require('assert');
const { createStreamGuard } = require('../stream-guard');
function mk(opts = {}) {
  const timers = []; const msgs = []; const infos = []; let starts = 0; let failStart = opts.fail || 0;
  const g = createStreamGuard({
    start: async () => { starts++; if (failStart-- > 0) throw new Error('x'); },
    notify: (m, info) => { msgs.push(m); infos.push(info); },
    maxAttempts: 3,
    setTimer: (fn, d) => { const t = { fn, d }; timers.push(t); return t; },
    clearTimer: t => { t.dead = true; },
  });
  const run = async () => { const t = timers.filter(x => !x.dead && !x.ran).shift(); if (t) { t.ran = true; await t.fn(); } };
  return { g, timers, msgs, infos, run, starts: () => starts };
}
(async () => {
  let c = mk();
  c.g.onStreamStopped(); assert.equal(c.timers.length, 0, 'not live → no restart');
  c.g.setWantLive(true); c.g.onStreamStopped(); c.g.onStreamStopped();
  assert.equal(c.timers.length, 1, 'no stacked timers');
  await c.run(); assert.equal(c.starts(), 1);
  c.g.setWantLive(false); c.g.onStreamStopped(); assert.equal(c.timers.length, 1, 'user stop → no restart');
  c = mk({ fail: 5 }); c.g.setWantLive(true); c.g.onObsReconnected();
  for (let i = 0; i < 5; i++) await c.run();
  assert.equal(c.starts(), 3, 'bounded attempts');
  assert(/press GO LIVE again/.test(c.msgs.at(-1)));
  assert.equal(c.g.isWantLive(), false);
  // UI contract: retry notices say 'still reconnecting', only the give-up notice is final
  assert.equal(c.infos.at(-1).reconnecting, false);
  assert(c.infos.slice(0, -1).every(i => i && i.reconnecting === true), 'retry notices must be flagged reconnecting');
  assert.deepEqual(c.timers.map(t => t.d), [3000, 6000, 12000]);
  console.log('stream-guard OK');
})().catch(e => { console.error(e); process.exit(1); });
