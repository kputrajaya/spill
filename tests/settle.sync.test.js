const assert = require('node:assert/strict');

// The settle component lives in a browser script. Stub just enough DOM and
// Alpine to capture its factory and exercise the sync/receive path in Node.
let factory = null;
const previousWindow = global.window;
const previousDocument = global.document;
const previousAlpine = global.Alpine;

global.window = { location: { search: '', href: 'http://localhost/settle/' } };
global.document = {
  addEventListener: (event, handler) => {
    if (event === 'alpine:init') handler();
  },
  querySelector: () => null,
  getElementById: () => null,
};
global.Alpine = {
  data: (name, definition) => {
    if (name === 'settle') factory = definition;
  },
};

require('../settle/site.js');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const snapshot = (rev, name, ledgerKey = 'k') => ({
  rev,
  ledgerKey,
  people: [
    { id: 'a', name },
    { id: 'b', name: 'B' },
  ],
  transactions: [],
});

const makeComponent = () => {
  const component = factory.call({ $persist: () => ({ as: () => true }) });
  component.syncKey = 'k';
  component.syncReady = true;
  component.published = [];
  component.persistLedger = () => { };
  component.publish = function () {
    this.published.push({ rev: this.state.rev, name: this.state.people[0]?.name });
    this.lastPublishedRev = this.state.rev;
  };
  return component;
};

test('higher remote revision is adopted without republishing', () => {
  const component = makeComponent();
  component.state = snapshot(5, 'A');
  component.applyRemote(snapshot(6, 'Z'));

  assert.equal(component.state.rev, 6);
  assert.equal(component.state.people[0].name, 'Z');
  assert.deepEqual(component.published, []);
});

test('equal revisions converge on the canonical winner', () => {
  const localWins = makeComponent();
  localWins.state = snapshot(5, 'Z');
  localWins.applyRemote(snapshot(5, 'A'));
  assert.equal(localWins.state.rev, 6);
  assert.equal(localWins.state.people[0].name, 'Z');
  assert.deepEqual(localWins.published, [{ rev: 6, name: 'Z' }]);

  const remoteWins = makeComponent();
  remoteWins.state = snapshot(5, 'A');
  remoteWins.applyRemote(snapshot(5, 'Z'));
  assert.equal(remoteWins.state.rev, 6);
  assert.equal(remoteWins.state.people[0].name, 'Z');
  assert.deepEqual(remoteWins.published, [{ rev: 6, name: 'Z' }]);
});

test('equal revisions resolve an order-only conflict', () => {
  const local = makeComponent();
  const remote = snapshot(5, 'A');
  remote.people.reverse();
  local.state = snapshot(5, 'A');
  local.applyRemote(remote);

  assert.equal(local.state.rev, 6);
  assert.equal(local.state.people[0].id, 'b');
  assert.deepEqual(local.published, [{ rev: 6, name: 'B' }]);
});

test('equal revisions with equal content are left alone', () => {
  const component = makeComponent();
  component.state = snapshot(5, 'A');
  component.applyRemote(snapshot(5, 'A'));

  assert.equal(component.state.rev, 5);
  assert.deepEqual(component.published, []);
});

test('a newer local revision republishes over a stale snapshot', () => {
  const component = makeComponent();
  component.state = snapshot(7, 'A');
  component.applyRemote(snapshot(3, 'Z'));

  assert.equal(component.state.rev, 7);
  assert.equal(component.state.people[0].name, 'A');
  assert.deepEqual(component.published, [{ rev: 7, name: 'A' }]);
});

test('snapshots from another ledger key are ignored', () => {
  const component = makeComponent();
  component.state = snapshot(5, 'A');
  component.applyRemote(snapshot(9, 'Z', 'other'));

  assert.equal(component.state.rev, 5);
  assert.deepEqual(component.published, []);
});

test('an empty payload finalizes readiness and seeds local state', () => {
  const component = makeComponent();
  component.state = snapshot(2, 'A');
  component.syncReady = false;
  component.applyRemote(null);

  assert.equal(component.syncReady, true);
  assert.deepEqual(component.published, [{ rev: 2, name: 'A' }]);
});

test('transactions render newest first', () => {
  const component = makeComponent();
  component.state = {
    ...snapshot(1, 'A'),
    transactions: [
      { id: 'old', name: 'Old', payerId: 'a', amount: 100, mode: 'manual', shares: { a: 100 }, createdAt: '2020-01-01T00:00:00.000Z' },
      { id: 'new', name: 'New', payerId: 'b', amount: 200, mode: 'manual', shares: { b: 200 }, createdAt: '2021-01-01T00:00:00.000Z' },
    ],
  };

  assert.deepEqual(component.sortedTransactions.map((entry) => entry.id), ['new', 'old']);
});

const failures = [];
tests.forEach(({ name, fn }) => {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL ${name}\n${error.message}`);
  }
});

if (previousWindow) global.window = previousWindow;
else delete global.window;
if (previousDocument) global.document = previousDocument;
else delete global.document;
if (previousAlpine) global.Alpine = previousAlpine;
else delete global.Alpine;

if (failures.length) {
  console.error(`\n${failures.length} of ${tests.length} tests failed`);
  process.exitCode = 1;
} else {
  console.log(`\n${tests.length} tests passed`);
}
