// backend/routes/desktopValidation.js — bad bodies become a 400, never a 500.
import assert from 'assert';
import { validateDestination as v } from '../../backend/routes/desktopValidation.js';

for (const bad of [undefined, null, 'x', {}, { name: 1, rtmpUrl: 'rtmp://a/b', streamKey: 'k' }, { name: 'a', rtmpUrl: ['rtmp://a'], streamKey: 'k' },
  { name: 'a', rtmpUrl: 'rtmp://a/b', streamKey: {} }, { name: '  ', rtmpUrl: 'rtmp://a/b', streamKey: 'k' }, { name: 'a'.repeat(61), rtmpUrl: 'rtmp://a/b', streamKey: 'k' }]) {
  assert.ok(v(bad).error, 'should reject ' + JSON.stringify(bad));
}
assert.match(v({ name: 'a', rtmpUrl: 'http://evil/x', streamKey: 'k' }).error, /rtmp/);
assert.match(v({ name: 'a', rtmpUrl: 'file:///c:/x', streamKey: 'k' }).error, /rtmp/);
assert.match(v({ name: 'a', rtmpUrl: 'rtmp://a/b', streamKey: 'k k' }).error, /spaces/);
assert.deepStrictEqual(v({ name: ' Chaturbate ', rtmpUrl: ' rtmps://global.live.mmcdn.com/live-origin ', streamKey: ' abc-123 ' }).value,
  { name: 'Chaturbate', rtmpUrl: 'rtmps://global.live.mmcdn.com/live-origin', streamKey: 'abc-123' });
console.log('backend-validation OK');
