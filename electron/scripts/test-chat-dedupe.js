// Chat reader injection: a message is emitted once, with or without a
// data-message-id, and the "seen" memory stays bounded.
const assert = require('assert');
const vm = require('vm');
const { makeInjection } = require('../chat-manager');

function run(selectors) {
  const out = []; let pollFn = null;
  const nodes = [];
  const mkNode = (id, user, text) => ({
    getAttribute: a => (a === 'data-message-id' ? id : null),
    querySelector: s => (s === '.u' ? { textContent: user } : s === '.t' ? { textContent: text } : null),
    textContent: user + ': ' + text,
  });
  const document = { querySelector: () => null, querySelectorAll: () => nodes };
  const ctx = {
    document,
    console: { log: s => { if (String(s).startsWith('__CHAT__')) out.push(JSON.parse(String(s).slice(8))); } },
    setInterval: fn => { pollFn = fn; }, setTimeout: () => {}, Date, JSON, Array, Set, WeakSet,
  };
  vm.runInNewContext(makeInjection(selectors, 'test'), ctx);
  return { out, nodes, mkNode, poll: () => pollFn() };
}

// no ids on this layout → must still be emitted exactly once each
let r = run({ message: '.m', username: '.u', text: '.t' });
r.nodes.push(r.mkNode(null, 'ann', 'hi'), r.mkNode(null, 'bob', 'yo'));
r.poll(); r.poll(); r.poll();
assert.strictEqual(r.out.length, 2, 'id-less messages re-emitted: ' + r.out.length);
r.nodes.push(r.mkNode(null, 'ann', 'hi'));           // same text, new node = a real new message
r.poll();
assert.strictEqual(r.out.length, 3);
assert.deepStrictEqual([r.out[0].username, r.out[0].text], ['ann', 'hi']);

// with ids → once per id even if the DOM node is replaced; memory bounded
r = run({ message: '.m', username: '.u', text: '.t' });
for (let i = 0; i < 5000; i++) r.nodes.push(r.mkNode('id' + i, 'u', 'm' + i));
r.poll();
assert.strictEqual(r.out.length, 5000);
r.nodes.length = 0;
for (let i = 4990; i < 5000; i++) r.nodes.push(r.mkNode('id' + i, 'u', 'm' + i));   // re-rendered nodes, same ids
r.poll();
assert.strictEqual(r.out.length, 5000, 'recent ids must still be remembered');
console.log('chat-dedupe OK');
