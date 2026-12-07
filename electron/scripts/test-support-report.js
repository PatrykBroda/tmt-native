// The "Send logs to support" report must never contain stream keys / passwords / tokens.
const assert = require('assert');
const { scrubText, buildReport } = require('../support-report');

const dirty = [
  '{"settings":{"server":"rtmp://live.example.com/app","key":"sk_live_ABCDEF123456"}}',
  'connecting to rtmps://edge.example.net/live-origin/secretkey9876543',
  'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def',
  '"bearer_token": "zzzzzzzzzzzz", "eventsToken":"qqqqqqqqqqqq"',
  'stream key = hunter2hunter2   password: letmein123',
].join('\n');
const clean = scrubText(dirty);
for (const s of ['sk_live_ABCDEF123456', 'secretkey9876543', 'eyJhbGciOiJIUzI1NiJ9', 'zzzzzzzzzzzz', 'qqqqqqqqqqqq', 'hunter2hunter2', 'letmein123']) {
  assert(!clean.includes(s), 'leaked: ' + s + '\n' + clean);
}
assert(clean.includes('rtmp://live.example.com/app'), 'server url must stay readable');
assert(clean.includes('rtmps://edge.example.net/live-origin/***'));
assert.strictEqual(scrubText(null), '');

const report = buildReport({
  version: '1.5.0', platform: 'win32', sessionId: 's1', obsConnected: true, live: false, wantLive: true,
  destinations: [{ name: 'Chaturbate', enabled: true }, { name: 'Stripchat', enabled: false }],
  appLog: 'line1\n' + dirty, obsLog: 'obs says hi ' + dirty,
});
assert(/^TMTCams support report/.test(report));
assert(/Version:\s+1\.5\.0/.test(report) && /Chaturbate \(on\)/.test(report) && /Stripchat \(off\)/.test(report));
assert(/trying to reconnect/.test(report));
assert(!/sk_live_ABCDEF123456|secretkey9876543|hunter2hunter2/.test(report));
assert(/\(no log found\)/.test(buildReport({})));
console.log('support-report OK');
