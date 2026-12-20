const assert = require('node:assert/strict');
const spill = require('../site.js');
const shared = require('../shared.js');
const settle = require('../settle/ledger.js');
const {
  MINOR_UNIT,
  settleBalances,
  settleGreedy,
  EXACT_LIMIT,
} = require('../shared.js');

const {
  parseNumber,
  parseItems,
  parseScanResult,
  parseNames,
  sanitizeName,
  clampShare,
  toMinor,
  fromMinor,
  roundAmount,
  formatAmount,
  calculateBill,
  parseShares,
  encodeShares,
} = spill;

const {
  cleanPersonName,
  cleanTransactionName,
  newPersonId,
  splitEvenly,
  buildShares,
  computeLedger,
  balanceBoundaryIds,
  computeTransfers,
  readHandoff,
  normalizeState,
  createState,
  sameRoster,
  cloneLedgerState,
  normalizeLedgerIndex,
  shortLedgerId,
  loadIndex,
  loadLedger,
} = settle;


const validState = (overrides = {}) => ({
  ledgerKey: 'k',
  people: [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ],
  transactions: [],
  ...overrides,
});

const validTransaction = (overrides = {}) => ({
  id: 't1',
  name: 'Bill',
  payerId: 'a',
  amount: 100,
  mode: 'manual',
  shares: { b: 100 },
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const sum = (values) => Object.values(values).reduce((total, value) => total + value, 0);
const sumCents = (values) =>
  Object.values(values).reduce((total, value) => total + Math.round(value * 100), 0);

const apply = (balances) => {
  const net = balances.map((value) => Math.round(value * 100));
  const transfers = settleBalances(balances);
  transfers.forEach((transfer) => {
    net[transfer.from] += Math.round(transfer.amount * 100);
    net[transfer.to] -= Math.round(transfer.amount * 100);
  });
  return { transfers, net };
};

const assertSettled = (balances, label) => {
  const { transfers, net } = apply(balances);
  net.forEach((cents) => assert.equal(cents, 0, `${label}: account left at ${cents} cents`));
  const debt = balances.reduce((sum, value) => sum + (value < 0 ? -Math.round(value * 100) : 0), 0);
  const paid = transfers.reduce((sum, transfer) => sum + Math.round(transfer.amount * 100), 0);
  assert.equal(paid, debt, `${label}: transferred ${paid} cents for ${debt} cents of debt`);
  return transfers;
};

const bruteMinimum = (balances) => {
  const debt = balances.map((value) => Math.round(value * 100)).filter((cents) => cents !== 0);
  const solve = (start) => {
    while (start < debt.length && debt[start] === 0) start++;
    if (start === debt.length) return 0;

    let best = Infinity;
    for (let i = start + 1; i < debt.length; i++) {
      if (debt[i] * debt[start] >= 0) continue;
      const amount = debt[start];
      debt[i] += amount;
      const candidate = 1 + solve(start + 1);
      debt[i] -= amount;
      if (candidate < best) best = candidate;
    }
    return best;
  };
  return solve(0);
};

test('parseNumber handles thousand and decimal units', () => {
  const cases = [
    ['2.000', 2000],
    ['2,000', 2000],
    ['2,000.00', 2000],
    ['2.000,00', 2000],
    ['6.000', 6000],
    ['6,000.00', 6000],
    ['6 000', 6],
    ['Rp 73.150', 73150],
    ['1.234.567,89', 1234567.89],
    ['2,5', 2.5],
  ];
  cases.forEach(([input, expected]) => assert.equal(parseNumber(input), expected, input));
});

test('parseItems normalizes the first amount and skips broken or blank lines', () => {
  const result = parseItems(
    [
      '6000',
      '6.000',
      '6,000',
      '6000 le minerale 330',
      'Le minerale 6000',
      'Le minerale 6000 (330ml)',
      '6.000,00',
      '6,000.00',
    ].join('\n')
  );
  assert.deepEqual(
    result.items.map((item) => item.price),
    [6000, 6000, 6000, 6000, 6000, 6000, 6000, 6000]
  );
  assert.equal(result.skipped, 0);

  const broken = parseItems('6x0j00\n6*0+00');
  assert.deepEqual(broken.items, []);
  assert.equal(broken.skipped, 2);
  assert.deepEqual(broken.lineIndexes, [null, null]);

  const blank = parseItems('6000\n\n27500');
  assert.deepEqual(
    blank.items.map((item) => item.price),
    [6000, 27500]
  );
  assert.equal(blank.skipped, 0);
  assert.deepEqual(blank.lineIndexes, [0, null, 1]);

  const trailing = parseItems('6000\n27500\n');
  assert.deepEqual(
    trailing.items.map((item) => item.price),
    [6000, 27500]
  );
  assert.equal(trailing.skipped, 0);
});

test('parseScanResult validates totals and drops blank items', () => {
  assert.equal(parseScanResult(null), null);
  assert.equal(parseScanResult({}), null);
  assert.equal(parseScanResult({ total: '0', items: [{ name: 'X', amount: '1' }] }), null);
  assert.equal(parseScanResult({ total: '10', items: [] }), null);
  assert.equal(parseScanResult({ total: '10', items: [{ name: null, amount: null }] }), null);
  assert.equal(parseScanResult({ total: 'abc', items: [{ name: 'X', amount: '1' }] }), null);

  const scan = parseScanResult({
    total: '12.50',
    items: [
      { name: 'Coffee', amount: '2.50' },
      { name: null, amount: null },
      { name: 'null', amount: '5' },
      { name: 'Tea', amount: '0' },
    ],
  });
  assert.deepEqual(scan, { total: 12.5, itemText: '2.5 - Coffee\n5' });
});

test('parseNames normalizes, deduplicates and caps names', () => {
  assert.deepEqual(parseNames(' ani budi ANI 123 '), ['ANI', 'BUDI']);
  assert.deepEqual(parseNames('budi ani'), ['BUDI', 'ANI']);
  assert.equal(sanitizeName('a-b c'), 'ABC');

  const names = Array.from({ length: 30 }, (_, index) =>
    String.fromCharCode(65 + Math.floor(index / 26)) +
    String.fromCharCode(65 + (index % 26))
  );
  const parsed = parseNames(names.join(' '));
  assert.equal(parsed.length, 25);
  assert.deepEqual(parsed, names.slice(0, 25));
});

test('share weights cap at 2', () => {
  assert.equal(clampShare(''), 1);
  assert.equal(clampShare('1'), 1);
  assert.equal(clampShare('2'), 2);
  assert.equal(clampShare('3'), 2);
});

test('share links round-trip through encode and parse', () => {
  const shares = [{ PP: 2, MJ: 1 }, {}, { PP: 1 }];
  const text = shares.map(encodeShares).join('|');
  assert.deepEqual(parseShares(text), shares);
});

test('calculateBill shares items and applies the fee', () => {
  const { bill, error } = calculateBill({
    total: '55000',
    items: [20000, 30000],
    people: ['PP', 'MJ'],
    shares: [{}, {}],
    roundWhole: true,
  });

  assert.equal(error, null);
  assert.equal(bill.subtotal, 50000);
  assert.equal(bill.total, 55000);
  assert.equal(bill.feePercent, 10);
  assert.deepEqual(bill.totals, { PP: 27500, MJ: 27500 });
  assert.equal(bill.items[0].priceWithFee, 22000);
  assert.equal(bill.items[1].priceWithFee, 33000);
  assert.deepEqual(bill.items[0].shares, { PP: 11000, MJ: 11000 });
  assert.deepEqual(bill.items[1].shares, { PP: 16500, MJ: 16500 });
});

test('calculateBill honors weighted assignments', () => {
  const { bill, error } = calculateBill({
    total: '',
    items: [30000],
    people: ['PP', 'MJ'],
    shares: [{ PP: 2, MJ: 1 }],
    roundWhole: false,
  });

  assert.equal(error, null);
  assert.equal(bill.feePercent, 0);
  assert.deepEqual(bill.totals, { PP: 20000, MJ: 10000 });
});

test('calculateBill keeps exact cents regardless of display rounding', () => {
  for (const roundWhole of [false, true]) {
    const { bill } = calculateBill({
      total: '',
      items: [10000, 10000],
      people: ['PP', 'MJ', 'AB'],
      shares: [{}, {}],
      roundWhole,
    });

    assert.deepEqual(bill.items[0].shares, { PP: 3333.34, MJ: 3333.33, AB: 3333.33 });
    assert.deepEqual(bill.items[1].shares, { PP: 3333.33, MJ: 3333.34, AB: 3333.33 });
    assert.deepEqual(bill.totals, { PP: 6666.67, MJ: 6666.67, AB: 6666.66 });
    assert.equal(sumCents(bill.totals), sumCents({ total: bill.total }));
  }
  assert.equal(
    calculateBill({
      total: '10000.40',
      items: [10000],
      people: ['PP'],
      shares: [{}],
      roundWhole: true,
    }).bill.total,
    10000.4
  );
});

test('calculateBill rounds a fractional fee split', () => {
  const { bill } = calculateBill({
    total: '10000',
    items: [9000],
    people: ['PP', 'MJ', 'AB'],
    shares: [{}],
    roundWhole: false,
  });

  assert.equal(bill.feePercent, 11.1);
  assert.deepEqual(bill.totals, { PP: 3333.34, MJ: 3333.33, AB: 3333.33 });
  assert.equal(bill.total, 10000);
  assert.equal(sumCents(bill.totals), sumCents({ total: bill.total }));
});

test('calculateBill keeps each row total equal to its shares', () => {
  const { bill } = calculateBill({
    total: '55000',
    items: [20000, 30000],
    people: ['PP', 'MJ'],
    shares: [{ PP: 2, MJ: 1 }, { PP: 1, MJ: 2 }],
    roundWhole: true,
  });

  bill.items.forEach((item) => {
    assert.equal(sumCents(item.shares), sumCents({ total: item.priceWithFee }));
  });
  assert.equal(sumCents(bill.totals), sumCents({ total: bill.total }));
  assert.equal(
    bill.items.reduce((sum, item) => sum + Math.round(item.priceWithFee * 100), 0),
    Math.round(bill.total * 100)
  );
});

test('calculateBill uses the assignment roster when people are absent', () => {
  const { bill } = calculateBill({
    total: '',
    items: [10000],
    people: [],
    shares: [{ PP: 1, MJ: 1 }],
    roundWhole: false,
  });

  assert.deepEqual(bill.people, ['MJ', 'PP']);
  assert.deepEqual(bill.totals, { PP: 5000, MJ: 5000 });
});

test('calculateBill handles empty, invalid and unsafe inputs', () => {
  assert.deepEqual(calculateBill({ total: '', items: [] }), { bill: null, error: null });
  assert.deepEqual(calculateBill({ total: '', items: [100], people: [] }), {
    bill: null,
    error: null,
  });
  assert.deepEqual(calculateBill({ total: '0', items: [100], people: ['PP'] }), {
    bill: null,
    error: 'Enter a valid total.',
  });

  const valid = calculateBill({
    total: 'Rp 73.150',
    items: [73150],
    people: ['PP'],
    shares: [{}],
    roundWhole: true,
  });
  assert.equal(valid.error, null);
  assert.equal(valid.bill.total, 73150);

  assert.deepEqual(
    calculateBill({ total: '6x0j00', items: [6000], people: ['PP'], shares: [{}] }),
    { bill: null, error: 'Enter a valid total.' }
  );
  assert.deepEqual(
    calculateBill({ total: 'Rp73.150', items: [73150], people: ['PP'], shares: [{}] }),
    { bill: null, error: 'Enter a valid total.' }
  );

  const huge = '9'.repeat(20);
  assert.deepEqual(
    calculateBill({ total: huge, items: [100], people: ['PP'], shares: [{}] }),
    { bill: null, error: 'Enter a valid total.' }
  );
  assert.deepEqual(
    calculateBill({ total: '', items: [huge], people: ['PP'], shares: [{}] }),
    { bill: null, error: null }
  );
});

test('round and format helpers honor the rounding switch', () => {
  assert.equal(toMinor('2.000'), 200000);
  assert.equal(fromMinor(200000), 2000);
  assert.equal(roundAmount(1234.567, false), 1234.57);
  assert.equal(roundAmount(1234.567, true), 1235);
  assert.equal(formatAmount(1234567.8, true), '1,234,568');
  assert.equal(formatAmount(1234567.8, false), '1,234,567.80');
});

test('four accounts use the old largest-first pairing', () => {
  const transfers = assertSettled([-10, -9, 9, 10], 'four accounts');
  assert.equal(transfers.length, 2);
  assert.deepEqual(
    transfers.map((transfer) => [transfer.from, transfer.to, transfer.amount]),
    [
      [0, 3, 10],
      [1, 2, 9],
    ]
  );
});

test('exact opposites are settled directly first', () => {
  const balances = [9, -9, 11, -11, 10, -10, 12, -8, -4];
  const transfers = assertSettled(balances, 'exact opposites');
  assert.equal(transfers.length, 5);
  assert.deepEqual(
    transfers.slice(0, 3).map((transfer) => transfer.amount),
    [9, 11, 10]
  );
});

test('exact-opposite filtering keeps large stacks exact', () => {
  const balances = Array.from({ length: 10 }, (_, index) => index + 1).flatMap((value) => [
    value,
    -value,
  ]);
  assert.equal(settleBalances(balances).length, 10);
  assert.equal(balances.length, 20);
});

test('greedy alone is not minimal; exact grouping is', () => {
  const balances = [-16, 9, -25, 29, -21, 33, -9];
  assert.equal(settleGreedy(balances).length, 6);
  const transfers = assertSettled(balances, 'greedy counterexample');
  assert.equal(transfers.length, 5);
});

test('simple balances settle and zero balances make no transfers', () => {
  let transfers = assertSettled([-10000, -20000, 30000], 'one bill');
  assert.equal(transfers.length, 2);

  transfers = assertSettled([-5000, 5000], 'two bills');
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].amount, 5000);

  transfers = assertSettled([10000, -15000, 5000], 'three bills');
  assert.equal(transfers.length, 2);
  assert.equal(
    transfers.reduce((sum, transfer) => sum + transfer.amount, 0),
    15000
  );

  transfers = assertSettled([-33.33, 16.66, 16.67], 'decimal cents');
  assert.equal(transfers.length, 2);

  assert.deepEqual(settleBalances([0, 0, 0]), []);
});

test('balance boundaries mark clearing periods and keep same-timestamp batches', () => {
  const people = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ];
  const transaction = (id, payerId, amount, shares, createdAt) => ({
    id,
    payerId,
    amount,
    shares,
    createdAt,
  });
  const transactions = [
    transaction('t1', 'a', 100, { a: 50, b: 50 }, '2026-01-01T10:00:00.000Z'),
    transaction('t2', 'b', 50, { a: 50 }, '2026-01-01T11:00:00.000Z'),
    transaction('t3', 'a', 60, { a: 30, b: 30 }, '2026-01-02T10:00:00.000Z'),
    transaction('t4', 'a', 100, { a: 100 }, '2026-01-02T11:00:00.000Z'),
  ];
  assert.deepEqual([...balanceBoundaryIds(people, transactions)], ['t2']);

  const batched = [
    transaction('t1', 'a', 100, { a: 50, b: 50 }, '2026-01-01T10:00:00.000Z'),
    transaction('t2', 'b', 30, { a: 30 }, '2026-01-01T11:00:00.000Z'),
    transaction('t3', 'b', 20, { a: 20 }, '2026-01-01T11:00:00.000Z'),
    transaction('t4', 'a', 40, { a: 20, b: 20 }, '2026-01-02T10:00:00.000Z'),
  ];
  assert.deepEqual([...balanceBoundaryIds(people, batched)], ['t2']);
});

test('exact solver matches brute force on deterministic cases', () => {
  let seed = 20261121;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let run = 0; run < 120; run++) {
    const count = 2 + Math.floor(random() * 6);
    const balances = [];
    let sum = 0;
    for (let i = 0; i < count - 1; i++) {
      const cents = 100 + Math.floor(random() * 19900);
      const value = random() < 0.5 ? -cents : cents;
      balances.push(value / 100);
      sum += value;
    }
    balances.push(-sum / 100);

    const { transfers, net } = apply(balances);
    net.forEach((cents) => assert.equal(cents, 0, `random ${run}: account left at ${cents} cents`));
    assert.ok(
      transfers.length <= settleGreedy(balances).length,
      `random ${run}: exact solver used more transfers than greedy`
    );
    assert.equal(
      transfers.length,
      bruteMinimum(balances),
      `random ${run}: not the minimum (${JSON.stringify(balances)})`
    );
  }
});

test('clearInvalidStoredJson removes malformed persisted values without backup', () => {
  const { clearInvalidStoredJson } = require('../shared.js');
  const original = Object.getOwnPropertyDescriptor(global, 'localStorage');
  const store = new Map([
    ['bad', '{oops'],
    ['good', 'true'],
    ['wrong', '"yes"'],
  ]);
  Object.defineProperty(global, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
  });

  try {
    const isBoolean = (value) => typeof value === 'boolean';
    assert.equal(clearInvalidStoredJson('good', isBoolean), false);
    assert.equal(clearInvalidStoredJson('bad', isBoolean), true);
    assert.equal(store.has('bad'), false);
    assert.equal(store.has('bad:corrupt'), false);
    assert.equal(clearInvalidStoredJson('wrong', isBoolean), true);
    assert.equal(store.has('wrong'), false);
  } finally {
    if (original) Object.defineProperty(global, 'localStorage', original);
    else delete global.localStorage;
  }
});

test('eleven active balances still use the exact solver', () => {
  const balances = [-187, 140, -103, -182, 44, -152, 199, 176, -146, 68, 143].map(
    (cents) => cents / 100
  );
  const transfers = assertSettled(balances, 'eleven balances');
  assert.equal(transfers.length, 9);
});

test('large stacks still settle through the greedy fallback', () => {
  const balances = [];
  let sum = 0;
  for (let i = 0; i < 20; i++) {
    const value = (i % 2 === 0 ? -1 : 1) * (100 + i * 37) * 100;
    balances.push(value / 100);
    sum += value;
  }
  balances.push(-sum / 100);
  assert.ok(balances.length > EXACT_LIMIT + 1);
  assertSettled(balances, 'large stack');
});


test('clean names collapse spaces and cap length', () => {
  assert.equal(cleanPersonName('  Aunt   May  '), 'Aunt May');
  assert.equal(cleanPersonName('x'.repeat(40)).length, 24);
  assert.equal(cleanTransactionName(' Dinner   Oct 16 '), 'Dinner Oct 16');
});

test('splitEvenly uses largest-remainder cents', () => {
  assert.deepEqual(splitEvenly(100, ['a', 'b', 'c']), { a: 34, b: 33, c: 33 });
  assert.equal(sum(splitEvenly(10000, ['a', 'b', 'c'])), 10000);
  assert.deepEqual(splitEvenly(0, ['a', 'b']), { a: 0, b: 0 });
  assert.equal(splitEvenly(100, []), null);
});

test('equal mode includes or excludes people from the split', () => {
  const people = ['you', 'a', 'b'];
  const { shares, error } = buildShares({
    mode: 'equal',
    amount: 10000,
    payerId: 'you',
    people,
  });

  assert.equal(error, null);
  assert.equal(sum(shares), 10000);
  assert.deepEqual(Object.keys(shares), people);
  assert.equal(shares.you, 3334);

  const partial = buildShares({
    mode: 'equal',
    amount: 10000,
    payerId: 'you',
    people,
    include: { a: false },
  });

  assert.equal(partial.error, null);
  assert.equal(partial.shares.a, undefined);
  assert.equal(partial.shares.you + partial.shares.b, 10000);

  const payerOut = buildShares({
    mode: 'equal',
    amount: 10000,
    payerId: 'you',
    people,
    include: { you: false },
  });
  assert.equal(payerOut.error, null);
  assert.equal(payerOut.shares.you, undefined);
  assert.equal(payerOut.shares.a + payerOut.shares.b, 10000);

  const none = buildShares({
    mode: 'equal',
    amount: 10000,
    payerId: 'you',
    people,
    include: { you: false, a: false, b: false },
  });
  assert.equal(none.error, 'Select at least one person.');
});

test('manual mode must add up to the amount', () => {
  const people = ['you', 'a', 'b'];
  const valid = buildShares({
    mode: 'manual',
    amount: 10000,
    payerId: 'you',
    people,
    manual: { you: 2000, a: 3000, b: 5000 },
  });
  assert.equal(valid.error, null);
  assert.deepEqual(valid.shares, { you: 2000, a: 3000, b: 5000 });

  const short = buildShares({
    mode: 'manual',
    amount: 10000,
    payerId: 'you',
    people,
    manual: { you: 2000, a: 3000, b: 4000 },
  });
  assert.equal(short.error, 'Shares must add up to the total.');

  const invalid = buildShares({
    mode: 'manual',
    amount: 10000,
    payerId: 'you',
    people,
    manual: { you: 2000, a: NaN, b: 8000 },
  });
  assert.equal(invalid.error, 'Enter valid amounts.');

  const missing = buildShares({
    mode: 'manual',
    amount: 10000,
    payerId: 'you',
    people,
    manual: { you: 10000 },
  });
  assert.equal(missing.error, null);
  assert.deepEqual(missing.shares, { you: 10000 });
});

test('invalid amounts and payers are rejected', () => {
  assert.equal(
    buildShares({ mode: 'equal', amount: 0, payerId: 'you', people: ['you', 'a'] }).error,
    'Enter a valid amount.'
  );
  assert.equal(
    buildShares({ mode: 'equal', amount: 100, payerId: 'x', people: ['you', 'a'] }).error,
    'Select who paid.'
  );
  assert.equal(
    buildShares({ mode: 'equal', amount: 100, payerId: 'you', people: ['you'] }).error,
    'Add at least two people.'
  );
});

test('ledger uses paid and spent including the payer own share', () => {
  const people = [{ id: 'you' }, { id: 'a' }, { id: 'b' }];
  const transactions = [
    {
      payerId: 'you',
      amount: 10000,
      shares: { you: 3334, a: 3333, b: 3333 },
    },
  ];

  const ledger = computeLedger(people, transactions);
  assert.equal(ledger.paid.you, 10000);
  assert.equal(ledger.paid.a, 0);
  assert.equal(ledger.spent.you, 3334);
  assert.equal(ledger.spent.a, 3333);
  assert.equal(ledger.spent.b, 3333);
  assert.equal(ledger.balances.you, 6666);
  assert.equal(ledger.balances.a, -3333);
  assert.equal(ledger.balances.b, -3333);
  assert.equal(sum(ledger.balances), 0);
});

test('multiple transactions net to zero and settle', () => {
  const people = [{ id: 'you' }, { id: 'a' }, { id: 'b' }];
  const transactions = [
    {
      payerId: 'you',
      amount: 10000,
      shares: { you: 3334, a: 3333, b: 3333 },
    },
    {
      payerId: 'a',
      amount: 5000,
      shares: { you: 2500, a: 0, b: 2500 },
    },
  ];

  const ledger = computeLedger(people, transactions);
  assert.deepEqual(ledger.paid, { you: 10000, a: 5000, b: 0 });
  assert.deepEqual(ledger.spent, { you: 5834, a: 3333, b: 5833 });
  assert.deepEqual(ledger.balances, { you: 4166, a: 1667, b: -5833 });
  assert.equal(sum(ledger.balances), 0);

  const transfers = computeTransfers(people, transactions);
  assert.ok(transfers.length >= 1);

  const net = { you: 0, a: 0, b: 0 };
  transfers.forEach((transfer) => {
    net[transfer.fromId] -= Math.round(transfer.amount * MINOR_UNIT);
    net[transfer.toId] += Math.round(transfer.amount * MINOR_UNIT);
  });
  assert.deepEqual(net, { you: 4166, a: 1667, b: -5833 });
  assert.deepEqual(
    settleBalances([41.66, 16.67, -58.33]).map((transfer) => transfer.amount),
    transfers.map((transfer) => transfer.amount)
  );
});

test('unknown people and empty ledgers are harmless', () => {
  const ledger = computeLedger(
    [{ id: 'you' }, { id: 'a' }],
    [{ payerId: 'ghost', amount: 100, shares: { a: 100 } }]
  );
  assert.deepEqual(ledger.balances, { you: 0, a: 0 });
  assert.deepEqual(computeTransfers([{ id: 'you' }, { id: 'a' }], []), []);
});

test('normalizeState keeps transactions beyond the warning threshold', () => {
  const people = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ];
  const transactions = Array.from({ length: 305 }, (_, index) => ({
    id: `t${index}`,
    name: 'Bill',
    payerId: index % 2 ? 'a' : 'b',
    amount: 100,
    mode: 'manual',
    shares: { [index % 2 ? 'b' : 'a']: 100 },
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  }));

  const state = normalizeState({ ledgerKey: 'k', people, transactions });
  assert.equal(state.transactions.length, 305);
});

test('handoff params round-trip and are validated', () => {
  const search = '?from=split&t=10000&p=ANN|JOE&a=4000|6000';
  assert.deepEqual(readHandoff(search), {
    total: 10000,
    people: [
      { name: 'ANN', amount: 4000 },
      { name: 'JOE', amount: 6000 },
    ],
  });

  assert.equal(readHandoff('?from=split&t=10000&p=ANN|JOE&a=4000|5000'), null);
  assert.equal(readHandoff('?from=split&t=10000&p=ANN|ANN&a=5000|5000'), null);
  assert.equal(readHandoff('?from=split&t=10000&p=ANN|&a=4000|6000'), null);
  assert.equal(readHandoff('?from=split&t=10000&p=ANN&a=10000'), null);
  assert.equal(readHandoff('?from=split&t=0&p=ANN&a=0'), null);
  assert.equal(readHandoff('?from=other&t=10000&p=ANN&a=10000'), null);
  assert.equal(readHandoff(''), null);
});

test('normalizeState returns canonical state and rejects invalid states', () => {
  const raw = validState({ transactions: [validTransaction()] });
  const state = normalizeState(raw);
  assert.deepEqual(state, raw);
  assert.notEqual(state, raw);
  assert.notEqual(state.people, raw.people);
  assert.notEqual(state.transactions[0].shares, raw.transactions[0].shares);

  const withLegacyRev = normalizeState({ ...raw, rev: 8 });
  assert.deepEqual(withLegacyRev, raw);
  assert.equal('rev' in withLegacyRev, false);

  const people = raw.people;
  const invalid = {
    'legacy owed': validState({
      transactions: [validTransaction({ mode: 'owed', shares: { b: 100 } })],
    }),
    'missing transaction id': validState({
      transactions: [validTransaction({ id: undefined })],
    }),
    'missing transaction name': validState({
      transactions: [validTransaction({ name: undefined })],
    }),
    'missing transaction date': validState({
      transactions: [validTransaction({ createdAt: undefined })],
    }),
    'duplicate person id': validState({
      people: [...people, { id: 'a', name: 'C' }],
    }),
    'duplicate person name': validState({
      people: [...people, { id: 'c', name: 'A' }],
    }),
    'unknown payer': validState({
      transactions: [validTransaction({ payerId: 'z' })],
    }),
    'bad share sum': validState({
      transactions: [validTransaction({ shares: { b: 99 } })],
    }),
    'negative share': validState({
      transactions: [validTransaction({ amount: 100, shares: { a: 200, b: -100 } })],
    }),
    'zero share': validState({
      transactions: [validTransaction({ amount: 100, shares: { a: 100, b: 0 } })],
    }),
    'unknown share owner': validState({
      transactions: [validTransaction({ shares: { z: 100 } })],
    }),
    'duplicate transaction id': validState({
      transactions: [validTransaction(), validTransaction()],
    }),
    'unknown mode': validState({
      transactions: [validTransaction({ mode: 'x' })],
    }),
    'over cap': validState({
      people: Array.from({ length: 26 }, (_, index) => ({
        id: `p${index}`,
        name: `P${index}`,
      })),
    }),
    'bad shape': { ledgerKey: 'k', people: 'nope', transactions: [] },
    'not an object': null,
  };
  Object.entries(invalid).forEach(([label, value]) => {
    assert.equal(normalizeState(value), null, label);
  });
});



test('createState and normalizeState handle empty and minimal rosters', () => {
  assert.deepEqual(createState(), { ledgerKey: '', people: [], transactions: [] });

  const empty = normalizeState(validState({ ledgerKey: '', people: [] }));
  assert.deepEqual(empty, { ledgerKey: '', people: [], transactions: [] });
  assert.equal(normalizeState(null), null);

  const one = normalizeState(
    validState({ people: [{ id: 'p1', name: 'Ann' }], transactions: [] })
  );
  assert.equal(one.people.length, 1);
  assert.equal(one.people[0].name, 'Ann');
});

test('normalizeState handles ledger keys and ignores legacy rev fields', () => {
  assert.equal(normalizeState(validState({ ledgerKey: 'chan-1' })).ledgerKey, 'chan-1');
  assert.equal(normalizeState(validState({ ledgerKey: '' })).ledgerKey, '');
  assert.equal(normalizeState(validState({ ledgerKey: 42 })), null);

  const normalized = normalizeState({ ...validState(), rev: 99 });
  assert.deepEqual(normalized, validState());
  assert.equal('rev' in normalized, false);
});

test('normalizeState rejects duplicate ids and bad dates', () => {
  assert.equal(
    normalizeState(validState({ transactions: [validTransaction(), validTransaction()] })),
    null
  );
  assert.equal(
    normalizeState(validState({ transactions: [validTransaction({ createdAt: 'not-a-date' })] })),
    null
  );
});




test('sameRoster compares ids and names without order', () => {
  const roster = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ];
  assert.equal(
    sameRoster(roster, [
      { id: 'b', name: 'B' },
      { id: 'a', name: 'A' },
    ]),
    true
  );
  assert.equal(
    sameRoster(roster, [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'Bee' },
    ]),
    false
  );
  assert.equal(sameRoster(roster, [{ id: 'a', name: 'A' }]), false);
  assert.equal(
    sameRoster(roster, [...roster, { id: 'c', name: 'C' }]),
    false
  );
});

test('normalizeLedgerIndex dedupes, caps, and picks an active ledger', () => {
  const ledgers = Array.from({ length: 12 }, (_, index) => ({
    key: `key${index}`,
    updatedAt: index,
  }));
  const index = normalizeLedgerIndex({ active: 'missing', ledgers });

  assert.equal(index.ledgers.length, 10);
  assert.equal(index.ledgers[0].key, 'key2');
  assert.equal(index.active, 'key2');

  const ordered = normalizeLedgerIndex({
    active: 'a',
    ledgers: [
      { key: 'a', updatedAt: 1 },
      { key: 'b', updatedAt: 99 },
      { key: 'c', updatedAt: 50 },
    ],
  });
  assert.deepEqual(
    ordered.ledgers.map((ledger) => ledger.key),
    ['a', 'b', 'c']
  );

  const chosen = normalizeLedgerIndex({
    active: 'key2',
    ledgers: [
      { key: 'key0', updatedAt: 0 },
      { key: 'key0', updatedAt: 99 },
      { key: 'key2', updatedAt: 1 },
    ],
  });
  assert.equal(chosen.ledgers.length, 2);
  assert.equal(chosen.active, 'key2');

  assert.deepEqual(normalizeLedgerIndex(null), { active: '', ledgers: [] });
  assert.deepEqual(normalizeLedgerIndex('bad'), { active: '', ledgers: [] });
});

test('newPersonId uses four chars and retries collisions', () => {
  const sequence = ['p_aaaa', 'p_bbbb'];
  let index = 0;
  assert.equal(
    newPersonId(['p_aaaa'], () => sequence[index++]),
    'p_bbbb'
  );
  assert.equal(index, 2);
  assert.match(newPersonId(), /^p_[0-9a-z]{4}$/);
});

test('shortLedgerId uses six chars and extends on collision', () => {
  assert.equal(shortLedgerId('abcdef1', ['abcdef1']), 'abcdef');
  assert.equal(shortLedgerId('abcdef1', ['abcdef1', 'abcdef2']), 'abcdef1');
  assert.equal(shortLedgerId('abc', ['abc']), 'abc');
});

const withStorage = (fn) => {
  const store = new Map();
  const original = Object.getOwnPropertyDescriptor(global, 'localStorage');
  Object.defineProperty(global, 'localStorage', {
    configurable: true,
    value: {
      get length() {
        return store.size;
      },
      key: (index) => [...store.keys()][index] ?? null,
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
  });
  try {
    return fn(store);
  } finally {
    if (original) Object.defineProperty(global, 'localStorage', original);
    else delete global.localStorage;
  }
};

test('loadIndex ignores an invalid index', () => {
  withStorage((store) => {
    const people = [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ];
    store.set('spill:settle:index', '{oops');
    store.set(
      'spill:settle:ledger:keyB',
      JSON.stringify({ ledgerKey: 'keyB', people, transactions: [] })
    );

    const index = loadIndex();
    assert.deepEqual(index, { active: '', ledgers: [] });
    assert.equal(store.has('spill:settle:index:corrupt'), false);

    const loaded = loadLedger('keyB');
    assert.equal(loaded.ledgerKey, 'keyB');
    assert.deepEqual(loaded.people, people);
  });
});

test('loadLedger ignores an invalid bucket instead of salvaging it', () => {
  withStorage((store) => {
    store.set(
      'spill:settle:ledger:keyC',
      JSON.stringify({
        ledgerKey: 'keyC',
        people: [
          { id: 'a', name: 'A' },
          { id: 'b', name: 'B' },
        ],
        transactions: [
          { id: 'bad', payerId: 'a', amount: 100, mode: 'equal', shares: { a: 50 } },
        ],
      })
    );

    const state = loadLedger('keyC');
    assert.equal(state.people.length, 0);
    assert.equal(state.transactions.length, 0);
    assert.equal(state.ledgerKey, 'keyC');
    assert.equal(store.has('spill:settle:ledger:keyC:corrupt'), false);
  });
});

test('cloneLedgerState copies data and changes the key', () => {
  const source = {
    ledgerKey: 'source',
    people: [{ id: 'p', name: 'A' }],
    transactions: [{ id: 't', payerId: 'p', amount: 100, shares: { p: 100 } }],
  };
  const copy = cloneLedgerState(source, 'branch');

  assert.equal(copy.ledgerKey, 'branch');
  assert.deepEqual(copy.people, source.people);
  assert.deepEqual(copy.transactions, source.transactions);
  assert.notEqual(copy.people, source.people);
  assert.notEqual(copy.transactions, source.transactions);

  copy.people[0].name = 'B';
  assert.equal(source.people[0].name, 'A');
});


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

const snapshot = (name, ledgerKey = 'k') => ({
  ledgerKey,
  people: [
    { id: 'a', name },
    { id: 'b', name: 'B' },
  ],
  transactions: [],
});

const makeComponent = () => {
  const component = factory.call({ $persist: () => ({ as: () => true }) });
  const persistLedger = component.persistLedger;
  component.syncKey = 'k';
  component.syncReady = true;
  component.published = [];
  component.persistLedger = () => true;
  component.realPersistLedger = persistLedger;
  component.publish = function () {
    this.published.push({ name: this.state.people[0]?.name });
  };
  return component;
};

test('latest valid remote snapshot replaces local state', () => {
  let component = makeComponent();
  component.state = snapshot('A');
  component.applyRemote(snapshot('Z'));
  assert.equal(component.state.people[0].name, 'Z');
  assert.equal(component.state.ledgerKey, 'k');
  assert.deepEqual(component.published, []);

  component = makeComponent();
  component.state = snapshot('A');
  component.applyRemote(snapshot('Z', 'other'));
  assert.equal(component.state.people[0].name, 'A');
  assert.deepEqual(component.published, []);
});

test('invalid snapshots are ignored', () => {
  const people = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ];
  const cases = {
    'over-cap roster': {
      people: Array.from({ length: 26 }, (_, index) => ({
        id: `p${index}`,
        name: `P${index}`,
      })),
      transactions: [],
    },
    'unknown payer': {
      people,
      transactions: [
        { id: 't1', payerId: 'z', amount: 100, mode: 'equal', shares: { a: 100 } },
      ],
    },
    'shares do not sum': {
      people,
      transactions: [
        { id: 't1', payerId: 'a', amount: 100, mode: 'equal', shares: { a: 50 } },
      ],
    },
    'duplicate person name': {
      people: [...people, { id: 'c', name: 'A' }],
      transactions: [],
    },
    'duplicate transaction id': {
      people,
      transactions: [
        { id: 't1', payerId: 'a', amount: 100, mode: 'equal', shares: { a: 100 } },
        { id: 't1', payerId: 'a', amount: 50, mode: 'equal', shares: { a: 50 } },
      ],
    },
    'unknown mode': {
      people,
      transactions: [
        { id: 't1', payerId: 'a', amount: 100, mode: 'x', shares: { a: 100 } },
      ],
    },
    'malformed shape': { people: 'nope', transactions: [] },
  };

  Object.entries(cases).forEach(([label, payload]) => {
    const component = makeComponent();
    component.state = snapshot('A');
    component.applyRemote({ ledgerKey: 'k', ...payload });

    assert.deepEqual(
      component.state.people.map((person) => person.name),
      ['A', 'B'],
      label
    );
    assert.deepEqual(component.published, [], label);
  });
});

test('malformed snapshot values are ignored without throwing', () => {
  const component = makeComponent();
  component.state = snapshot('A');

  assert.doesNotThrow(() =>
    component.applyRemote({
      ledgerKey: 'k',
      people: [{ id: 'a', name: { toString: 1, valueOf: 2 } }],
      transactions: [],
    })
  );
  assert.equal(component.state.people[0].name, 'A');
  assert.deepEqual(component.published, []);
});

test('legacy owed snapshots are ignored', () => {
  const component = makeComponent();
  component.state = snapshot('A');
  component.applyRemote({
    ledgerKey: 'k',
    people: [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ],
    transactions: [
      {
        id: 't1',
        name: 'Bill',
        payerId: 'a',
        amount: 100,
        mode: 'owed',
        shares: { b: 100 },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });

  assert.equal(component.state.people[0].name, 'A');
  assert.equal(component.state.transactions.length, 0);
  assert.deepEqual(component.published, []);
});

test('new roster people are not auto-selected in the equal form', () => {
  const component = makeComponent();
  component.state = snapshot('A');
  component.$nextTick = () => { };
  component.$refs = {};
  component.startForm(null);

  assert.equal(component.formEqualRows.filter((row) => row.included).length, 0);
  assert.equal(component.formCanSave, false);

  component.state.people.push({ id: 'c', name: 'C' });
  assert.equal(component.formEqualRows.filter((row) => row.included).length, 0);
  assert.equal(component.formCanSave, false);
});

test('failed local save reports failure instead of success', () => {
  const component = makeComponent();
  component.state = snapshot('A');
  component.$refs = {};
  component.$nextTick = () => { };
  let publishCount = 0;
  component.publish = () => { publishCount += 1; };
  component.persistLedger = component.realPersistLedger;

  const successMessages = [];
  const errorMessages = [];
  const originalSuccess = shared.toast.success;
  const originalError = shared.toast.error;
  const originalConfirm = global.confirm;
  const originalStorage = Object.getOwnPropertyDescriptor(global, 'localStorage');
  let storageFull = true;
  const store = new Map();
  shared.toast.success = (message) => successMessages.push(message);
  shared.toast.error = (message) => errorMessages.push(message);
  global.confirm = () => true;
  Object.defineProperty(global, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => {
        if (storageFull) throw new Error('quota');
        store.set(key, String(value));
      },
      removeItem: (key) => store.delete(key),
    },
  });
  try {
    component.form = {
      id: null,
      name: '',
      payerId: 'a',
      amount: '100',
      mode: 'manual',
      manual: { a: '0', b: '100' },
      include: { a: false, b: true },
      stagedPeople: [],
      syncPending: false,
      error: null,
    };
    component.saveTransaction();

    component.commitSettlements([
      {
        transfer: { fromId: 'b', toId: 'a', from: 'B', to: 'A', amount: 100 },
        amount: 100,
      },
    ]);

    component.peopleBase = component.state.people.map((person) => ({ ...person }));
    component.peopleDraft = component.state.people.map((person) => ({
      ...person,
      name: `${person.name}!`,
    }));
    assert.equal(component.applyDraftPeople(), false);
    assert.equal(component.state.people[0].name, 'A');
    assert.equal(publishCount, 2);

    component.deleteTransaction(component.state.transactions[0]);
    assert.equal(publishCount, 3);

    storageFull = false;
    assert.equal(component.applyDraftPeople(), true);
    assert.equal(publishCount, 4);
    const stored = JSON.parse(store.get('spill:settle:ledger:k'));
    assert.equal(stored.people[0].name, 'A!');
  } finally {
    shared.toast.success = originalSuccess;
    shared.toast.error = originalError;
    if (originalConfirm === undefined) delete global.confirm;
    else global.confirm = originalConfirm;
    if (originalStorage) Object.defineProperty(global, 'localStorage', originalStorage);
    else delete global.localStorage;
  }

  assert.equal(component.state.transactions.length, 1);
  assert.deepEqual(successMessages, []);
  assert.deepEqual(
    errorMessages,
    Array(4).fill('Could not save on this device.')
  );
});

test('ledger views reflect transaction changes', () => {
  const component = makeComponent();
  component.state = {
    ...snapshot('A'),
    transactions: [
      {
        id: 't1',
        name: 'Bill',
        payerId: 'a',
        amount: 100,
        mode: 'manual',
        shares: { b: 100 },
        createdAt: '2021-01-01T00:00:00.000Z',
      },
    ],
  };

  const firstRows = component.balanceRows;
  assert.equal(component.balanceRows, firstRows);
  assert.equal(component.transfers.length, 1);
  assert.equal(component.transfers[0].from, 'B');
  assert.equal(component.transfers[0].to, 'A');

  component.state.transactions.push({
    id: 't2',
    name: 'Refund',
    payerId: 'b',
    amount: 100,
    mode: 'manual',
    shares: { a: 100 },
    createdAt: '2021-01-02T00:00:00.000Z',
  });
  component.touch();
  assert.notEqual(component.balanceRows, firstRows);
  assert.equal(component.transfers.length, 0);
});

// Alpine only re-renders an effect when a reactive value it read changed.
// Mutating an array in place keeps its identity, so a committed edit that only
// pushes would leave the settlement row and the new (Settlement) row invisible.
// Replace the array instead and the cached view misses.
test('committed edits replace ledger arrays instead of mutating them', () => {
  const component = makeComponent();
  component.state = {
    ...snapshot('A'),
    transactions: [
      {
        id: 't1',
        name: 'Bill',
        payerId: 'a',
        amount: 100,
        mode: 'manual',
        shares: { b: 100 },
        createdAt: '2021-01-01T00:00:00.000Z',
      },
    ],
  };

  const transactions = component.state.transactions;
  const rows = component.balanceRows;
  const transfers = component.transfers;
  const sorted = component.sortedTransactions;
  assert.equal(component.balanceRows, rows);
  assert.equal(component.transfers, transfers);
  assert.equal(component.sortedTransactions, sorted);

  component.setTransactions([
    ...transactions,
    {
      id: 't2',
      name: '(Settlement)',
      payerId: 'b',
      amount: 100,
      mode: 'manual',
      shares: { a: 100 },
      createdAt: '2021-01-02T00:00:00.000Z',
    },
  ]);
  component.touch();

  assert.notEqual(component.state.transactions, transactions);
  assert.notEqual(component.balanceRows, rows);
  assert.notEqual(component.transfers, transfers);
  assert.notEqual(component.sortedTransactions, sorted);
  assert.deepEqual(
    component.sortedTransactions.map((entry) => entry.name),
    ['(Settlement)', 'Bill']
  );
  assert.equal(component.transfers.length, 0);
});

test('transactions render newest first', () => {
  const component = makeComponent();
  component.state = {
    ...snapshot('A'),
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
