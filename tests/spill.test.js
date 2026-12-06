const assert = require('node:assert/strict');
const spill = require('../site.js');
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
  isValidSnapshot,
  createState,
  sameRoster,
  cloneLedgerState,
  normalizeLedgerIndex,
  shortLedgerId,
  compareStates,
  bumpRev,
  MAX_REV,
  loadIndex,
  loadLedger,
} = settle;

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

test('parseItems uses only the first amount on each line', () => {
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
});

test('parseItems skips broken amounts and blank lines', () => {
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

test('parseScanResult rejects scans without a usable total or items', () => {
  assert.equal(parseScanResult(null), null);
  assert.equal(parseScanResult({}), null);
  assert.equal(parseScanResult({ total: '0', items: [{ name: 'X', amount: '1' }] }), null);
  assert.equal(parseScanResult({ total: '10', items: [] }), null);
  assert.equal(parseScanResult({ total: '10', items: [{ name: null, amount: null }] }), null);
  assert.equal(parseScanResult({ total: 'abc', items: [{ name: 'X', amount: '1' }] }), null);
});

test('parseScanResult drops blank items and literal null names', () => {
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

test('parseNames normalizes and deduplicates names in entry order', () => {
  assert.deepEqual(parseNames(' ani budi ANI 123 '), ['ANI', 'BUDI']);
  assert.deepEqual(parseNames('budi ani'), ['BUDI', 'ANI']);
  assert.equal(sanitizeName('a-b c'), 'ABC');
});

test('parseNames keeps at most twenty-five names', () => {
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

test('calculateBill rounds to cents when rounding is off', () => {
  const { bill } = calculateBill({
    total: '',
    items: [10000, 10000],
    people: ['PP', 'MJ', 'AB'],
    shares: [{}, {}],
    roundWhole: false,
  });

  assert.deepEqual(bill.items[0].shares, { PP: 3333.34, MJ: 3333.33, AB: 3333.33 });
  assert.deepEqual(bill.items[1].shares, { PP: 3333.33, MJ: 3333.34, AB: 3333.33 });
  assert.deepEqual(bill.totals, { PP: 6666.67, MJ: 6666.67, AB: 6666.66 });
  assert.equal(sumCents(bill.totals), sumCents({ total: bill.total }));
});

test('calculateBill keeps exact cents when display rounding is on', () => {
  const { bill } = calculateBill({
    total: '',
    items: [10000, 10000],
    people: ['PP', 'MJ', 'AB'],
    shares: [{}, {}],
    roundWhole: true,
  });

  assert.deepEqual(bill.items[0].shares, { PP: 3333.34, MJ: 3333.33, AB: 3333.33 });
  assert.deepEqual(bill.items[1].shares, { PP: 3333.33, MJ: 3333.34, AB: 3333.33 });
  assert.deepEqual(bill.totals, { PP: 6666.67, MJ: 6666.67, AB: 6666.66 });
  assert.equal(sumCents(bill.totals), sumCents({ total: bill.total }));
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

test('calculateBill handles empty and invalid inputs', () => {
  assert.deepEqual(calculateBill({ total: '', items: [] }), { bill: null, error: null });
  assert.deepEqual(calculateBill({ total: '', items: [100], people: [] }), {
    bill: null,
    error: null,
  });
  assert.deepEqual(calculateBill({ total: '0', items: [100], people: ['PP'] }), {
    bill: null,
    error: 'Enter a valid total.',
  });
});

test('calculateBill validates totals like item prices', () => {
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
});

test('calculateBill rejects unsafe amounts instead of producing NaN', () => {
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

test('one saved bill settles', () => {
  const transfers = assertSettled([-10000, -20000, 30000], 'one bill');
  assert.equal(transfers.length, 2);
});

test('two stacked bills settle', () => {
  const transfers = assertSettled([-5000, 5000], 'two bills');
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].amount, 5000);
});

test('three stacked bills settle', () => {
  const transfers = assertSettled([10000, -15000, 5000], 'three bills');
  assert.equal(transfers.length, 2);
  assert.equal(
    transfers.reduce((sum, transfer) => sum + transfer.amount, 0),
    15000
  );
});

test('decimal cents settle cleanly', () => {
  const transfers = assertSettled([-33.33, 16.66, 16.67], 'decimal cents');
  assert.equal(transfers.length, 2);
});

test('zero balances make no transfers', () => {
  assert.deepEqual(settleBalances([0, 0, 0]), []);
});

test('balance boundaries mark periods that clear to zero', () => {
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
});

test('balance boundaries treat same-timestamp batches as one', () => {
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
    transaction('t2', 'b', 30, { a: 30 }, '2026-01-01T11:00:00.000Z'),
    transaction('t3', 'b', 20, { a: 20 }, '2026-01-01T11:00:00.000Z'),
    transaction('t4', 'a', 40, { a: 20, b: 20 }, '2026-01-02T10:00:00.000Z'),
  ];

  assert.deepEqual([...balanceBoundaryIds(people, transactions)], ['t2']);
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

test('repairStoredJson backs up and removes malformed persisted values', () => {
  const { repairStoredJson } = require('../shared.js');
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
    assert.equal(repairStoredJson('good', isBoolean), false);
    assert.equal(repairStoredJson('bad', isBoolean), true);
    assert.equal(store.has('bad'), false);
    assert.equal(store.get('bad:corrupt'), '{oops');
    assert.equal(repairStoredJson('wrong', isBoolean), true);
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

test('equal mode includes the payer', () => {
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
});

test('equal mode can exclude people from the split', () => {
  const people = ['you', 'a', 'b'];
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

  const state = normalizeState({ people, transactions });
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

test('normalizeState drops malformed transactions but keeps valid ones', () => {
  const raw = {
    people: [
      { id: 'you', name: 'You' },
      { id: 'a', name: 'A' },
      { id: 'a', name: 'Duplicate id' },
      { id: 'b', name: 'a' },
    ],
    transactions: [
      {
        id: 't1',
        name: 'Dinner',
        payerId: 'you',
        amount: 1000,
        mode: 'equal',
        shares: { you: 500, a: 500 },
        createdAt: '2026-11-27T10:00:00.000Z',
      },
      {
        id: 't2',
        payerId: 'you',
        amount: 1000,
        mode: 'equal',
        shares: { you: 500, a: 400 },
      },
      {
        id: 't3',
        payerId: 'ghost',
        amount: 1000,
        mode: 'equal',
        shares: { a: 1000 },
      },
      {
        id: 't4',
        name: '',
        payerId: 'you',
        amount: 1000,
        mode: 'owed',
        shares: { you: 0, a: 1000 },
      },
    ],
  };

  const state = normalizeState(raw);
  assert.deepEqual(state.people, [
    { id: 'you', name: 'You' },
    { id: 'a', name: 'A' },
  ]);
  assert.equal(state.transactions.length, 2);
  assert.deepEqual(
    state.transactions.map((transaction) => transaction.id),
    ['t1', 't4']
  );
  assert.ok(state.transactions[1].name);
  assert.equal(state.transactions[1].name, 'Bill');
});

test('legacy non-payer records normalize to an even split', () => {
  const state = normalizeState({
    people: [
      { id: 'you', name: 'You' },
      { id: 'a', name: 'A' },
    ],
    transactions: [
      {
        id: 't1',
        payerId: 'you',
        amount: 1000,
        mode: 'owed',
        shares: { you: 0, a: 1000 },
      },
    ],
  });

  assert.equal(state.transactions.length, 1);
  assert.equal(state.transactions[0].mode, 'equal');
  assert.deepEqual(state.transactions[0].shares, { a: 1000 });
});

test('isValidSnapshot accepts legacy shapes and rejects hard corruption', () => {
  const people = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ];

  // Older data: owed mode, explicit zero share, missing id/name/date.
  assert.equal(
    isValidSnapshot({
      people,
      transactions: [
        {
          id: 't1',
          payerId: 'a',
          amount: 100,
          mode: 'owed',
          shares: { a: 0, b: 100 },
          createdAt: 'not-a-date',
        },
        { payerId: 'b', amount: 50, shares: { a: 50 } },
      ],
    }),
    true
  );

  const valid = {
    people,
    transactions: [
      { id: 't1', payerId: 'a', amount: 100, mode: 'equal', shares: { a: 100 } },
    ],
  };
  assert.equal(isValidSnapshot(valid), true);

  const invalid = {
    'over cap': {
      people: Array.from({ length: 26 }, (_, index) => ({
        id: `p${index}`,
        name: `P${index}`,
      })),
      transactions: [],
    },
    'unknown payer': {
      people,
      transactions: [{ id: 't1', payerId: 'z', amount: 100, shares: { a: 100 } }],
    },
    'bad sum': {
      people,
      transactions: [{ id: 't1', payerId: 'a', amount: 100, shares: { a: 99 } }],
    },
    'negative share': {
      people,
      transactions: [{ id: 't1', payerId: 'a', amount: 100, shares: { a: 200, b: -100 } }],
    },
    'unknown share owner': {
      people,
      transactions: [{ id: 't1', payerId: 'a', amount: 100, shares: { z: 100 } }],
    },
    'duplicate person id': {
      people: [...people, { id: 'a', name: 'C' }],
      transactions: [],
    },
    'duplicate person name': {
      people: [...people, { id: 'c', name: 'A' }],
      transactions: [],
    },
    'duplicate transaction id': {
      people,
      transactions: [
        { id: 't1', payerId: 'a', amount: 100, shares: { a: 100 } },
        { id: 't1', payerId: 'a', amount: 50, shares: { a: 50 } },
      ],
    },
    'unknown mode': {
      people,
      transactions: [{ id: 't1', payerId: 'a', amount: 100, mode: 'x', shares: { a: 100 } }],
    },
    'bad shape': { people: 'nope', transactions: [] },
  };
  Object.entries(invalid).forEach(([label, value]) => {
    assert.equal(isValidSnapshot(value), false, label);
  });
});

test('createState starts empty', () => {
  const state = createState();
  assert.equal(state.rev, 0);
  assert.equal(state.ledgerKey, '');
  assert.deepEqual(state.people, []);
  assert.deepEqual(state.transactions, []);
});

test('normalizeState allows empty and one-person rosters', () => {
  const empty = normalizeState({ people: [], transactions: [] });
  assert.equal(empty.people.length, 0);
  assert.deepEqual(empty.transactions, []);
  assert.deepEqual(normalizeState(null).people, []);

  const one = normalizeState({
    people: [{ id: 'p1', name: 'Ann' }],
    transactions: [],
  });
  assert.equal(one.people.length, 1);
  assert.equal(one.people[0].name, 'Ann');
});

test('normalizeState preserves a valid ledger revision', () => {
  const people = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ];
  assert.equal(normalizeState({ rev: 7, people, transactions: [] }).rev, 7);
  assert.equal(normalizeState({ people, transactions: [] }).rev, 0);
  assert.equal(normalizeState({ rev: -1, people, transactions: [] }).rev, 0);
  assert.equal(normalizeState({ rev: 1.5, people, transactions: [] }).rev, 0);

  const legacy = normalizeState({
    people,
    transactions: [
      {
        id: 't1',
        payerId: 'a',
        amount: 100,
        mode: 'manual',
        shares: { b: 100 },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });
  assert.equal(legacy.rev, 1);
});

test('normalizeState preserves the ledger key', () => {
  const people = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ];
  assert.equal(
    normalizeState({ ledgerKey: 'chan-1', people, transactions: [] }).ledgerKey,
    'chan-1'
  );
  assert.equal(normalizeState({ people, transactions: [] }).ledgerKey, '');
  assert.equal(
    normalizeState({ ledgerKey: 42, people, transactions: [] }).ledgerKey,
    ''
  );
});

test('normalizeState is deterministic for duplicate ids and bad dates', () => {
  const people = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ];
  const state = normalizeState({
    people,
    transactions: [
      {
        id: 't1',
        payerId: 'a',
        amount: 100,
        mode: 'manual',
        shares: { b: 100 },
        createdAt: 'not-a-date',
      },
      {
        id: 't1',
        payerId: 'b',
        amount: 100,
        mode: 'manual',
        shares: { a: 100 },
        createdAt: 'not-a-date',
      },
    ],
  });

  assert.equal(state.transactions.length, 1);
  assert.equal(state.transactions[0].payerId, 'a');
  assert.equal(state.transactions[0].createdAt, new Date(0).toISOString());
});

test('normalizeState derives a stable id for id-less records', () => {
  const raw = {
    people: [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ],
    transactions: [
      {
        payerId: 'a',
        amount: 100,
        mode: 'manual',
        shares: { b: 100 },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };

  const first = normalizeState(raw);
  const second = normalizeState(JSON.parse(JSON.stringify(raw)));
  assert.ok(first.transactions[0].id);
  assert.equal(first.transactions[0].id, second.transactions[0].id);
});

test('compareStates orders by revision and exact snapshot content', () => {
  const people = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ];
  const base = { rev: 1, people, transactions: [] };

  assert.equal(compareStates({ ...base, rev: 2 }, base), 1);
  assert.equal(compareStates(base, { ...base, rev: 2 }), -1);
  assert.equal(compareStates(base, base), 0);

  const reordered = { ...base, people: [people[1], people[0]] };
  assert.notEqual(compareStates(base, reordered), 0);
  assert.equal(compareStates(base, reordered), -compareStates(reordered, base));

  assert.equal(
    compareStates({ ...base, ledgerKey: 'a' }, { ...base, ledgerKey: 'b' }),
    0
  );

  const changed = {
    ...base,
    people: [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'C' },
    ],
  };
  const first = compareStates(base, changed);
  assert.notEqual(first, 0);
  assert.equal(first, -compareStates(changed, base));

  const emptyDefault = { rev: 0, people, transactions: [] };
  assert.equal(compareStates(emptyDefault, base), -1);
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

test('loadIndex rebuilds a corrupt index from buckets', () => {
  withStorage((store) => {
    const people = [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ];
    store.set('spill:settle:index', '{oops');
    store.set(
      'spill:settle:ledger:keyB',
      JSON.stringify({ rev: 1, ledgerKey: 'keyB', people, transactions: [] })
    );

    const { index } = loadIndex();
    assert.equal(index.active, 'keyB');
    assert.ok(store.has('spill:settle:index:corrupt'));
    assert.ok(store.has('spill:settle:index'));

    const loaded = loadLedger('keyB');
    assert.equal(loaded.state.rev, 1);
  });
});

test('loadLedger backs up a bucket before dropping invalid records', () => {
  withStorage((store) => {
    store.set(
      'spill:settle:ledger:keyC',
      JSON.stringify({
        rev: 1,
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

    const loaded = loadLedger('keyC');
    assert.equal(loaded.salvaged, true);
    assert.equal(loaded.state.transactions.length, 0);
    assert.ok(store.has('spill:settle:ledger:keyC:corrupt'));
  });
});

test('cloneLedgerState copies data and changes the key', () => {
  const source = {
    rev: 4,
    ledgerKey: 'source',
    people: [{ id: 'p', name: 'A' }],
    transactions: [{ id: 't', payerId: 'p', amount: 100, shares: { p: 100 } }],
  };
  const copy = cloneLedgerState(source, 'branch');

  assert.equal(copy.ledgerKey, 'branch');
  assert.equal(copy.rev, 4);
  assert.deepEqual(copy.people, source.people);
  assert.deepEqual(copy.transactions, source.transactions);
  assert.notEqual(copy.people, source.people);
  assert.notEqual(copy.transactions, source.transactions);

  copy.people[0].name = 'B';
  assert.equal(source.people[0].name, 'A');
});

test('bumpRev keeps a monotonic integer', () => {
  assert.equal(bumpRev({ rev: 5 }), 6);
  assert.equal(bumpRev({}), 1);
});

test('absurd revisions lose to any real generation', () => {
  const people = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
  ];
  const real = { rev: 1, people, transactions: [] };

  assert.equal(normalizeState({ ...real, rev: Number.MAX_SAFE_INTEGER }).rev, 0);
  assert.equal(normalizeState({ ...real, rev: -1 }).rev, 0);
  assert.equal(compareStates({ ...real, rev: Number.MAX_SAFE_INTEGER }, real), -1);
  assert.equal(compareStates({ ...real, rev: 999_999_999 }, real), -1);
  assert.equal(compareStates({ ...real, rev: MAX_REV + 1 }, real), -1);
  assert.equal(compareStates({ ...real, rev: MAX_REV }, real), 1);
  assert.equal(bumpRev({ rev: MAX_REV }), 1);
  assert.equal(bumpRev({ rev: Number.MAX_SAFE_INTEGER }), 1);

  // A corrupt revision does not get promoted to generation 1 just because
  // the payload carries transactions.
  const corrupt = normalizeState({
    rev: Number.MAX_SAFE_INTEGER,
    people,
    transactions: [
      {
        id: 't1',
        payerId: 'a',
        amount: 100,
        mode: 'manual',
        shares: { b: 100 },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });
  assert.equal(corrupt.rev, 0);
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

test('poisoned snapshots are ignored and local republishes at the same rev', () => {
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
    component.state = snapshot(5, 'A');
    component.applyRemote({ rev: 9, ledgerKey: 'k', ...payload });

    assert.equal(component.state.rev, 5, label);
    assert.deepEqual(
      component.state.people.map((person) => person.name),
      ['A', 'B'],
      label
    );
    assert.deepEqual(component.published, [{ rev: 5, name: 'A' }], label);
  });
});

test('rejected snapshots heal at most once per throttle window', () => {
  const component = makeComponent();
  component.state = snapshot(5, 'A');
  const poison = { rev: 9, ledgerKey: 'k', people: 'nope', transactions: [] };

  component.applyRemote(poison);
  component.applyRemote(poison);
  assert.equal(component.published.length, 1);

  component.rejectedAt = Date.now() - 6000;
  component.applyRemote(poison);
  assert.equal(component.published.length, 2);
});

test('legacy owed snapshots still apply', () => {
  const component = makeComponent();
  component.state = snapshot(5, 'A');
  component.applyRemote({
    rev: 6,
    ledgerKey: 'k',
    people: [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ],
    transactions: [
      { payerId: 'a', amount: 100, mode: 'owed', shares: { a: 0, b: 100 } },
    ],
  });

  assert.equal(component.state.rev, 6);
  assert.equal(component.state.transactions.length, 1);
  assert.equal(component.state.transactions[0].mode, 'equal');
  assert.deepEqual(component.state.transactions[0].shares, { b: 100 });
});

test('new roster people are not auto-selected in the equal form', () => {
  const component = makeComponent();
  component.state = snapshot(1, 'A');
  component.$nextTick = () => { };
  component.$refs = {};
  component.startForm(null);

  assert.equal(component.formEqualRows.filter((row) => row.included).length, 0);
  assert.equal(component.formCanSave, false);

  component.state.people.push({ id: 'c', name: 'C' });
  assert.equal(component.formEqualRows.filter((row) => row.included).length, 0);
  assert.equal(component.formCanSave, false);
});

test('ledger view is cached until the revision changes', () => {
  const component = makeComponent();
  component.state = {
    ...snapshot(1, 'A'),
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

  const first = component.balanceRows;
  assert.equal(component.balanceRows, first);
  assert.equal(component.transfers.length, 1);
  assert.equal(component.transfers[0].from, 'B');
  assert.equal(component.transfers[0].to, 'A');

  component.state.rev += 1;
  assert.notEqual(component.balanceRows, first);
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
