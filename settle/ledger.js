(() => {
  const Shared =
    typeof module === 'object' && module.exports
      ? require('../shared.js')
      : window.SpillCore;

  const {
    fromMinor,
    distributeUnits,
    settleBalances,
    MAX_SETTLE_PEOPLE,
    MAX_NAME_LENGTH,
    readStorageValue,
  } = Shared;

  const LEDGER_PREFIX = 'spill:settle:ledger:';
  const INDEX_STORAGE = 'spill:settle:index';
  const MAX_LEDGERS = 10;
  const MAX_PEOPLE = MAX_SETTLE_PEOPLE;
  const MAX_TRANSACTION_NAME = 40;
  const DEFAULT_TRANSACTION_NAME = 'Bill';
  const MODES = ['equal', 'manual'];
  // A plausible edit counter. A million committed edits is far past this
  // app's scale, so anything above is corrupt or hostile and is treated as
  // generation 0: rev 1 beats it.
  const MAX_REV = 1_000_000;

  /* ------------------------------------------------------------------ */
  /* Names and ids                                                      */
  /* ------------------------------------------------------------------ */

  const newId = (prefix) =>
    `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  // Person ids are ledger-local, so four base36 chars is plenty for a roster
  // capped at 25. Creation retries instead of trusting the odds.
  const PERSON_ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
  const randomPersonId = () => {
    let id = 'p_';
    for (let i = 0; i < 4; i++) {
      id += PERSON_ID_ALPHABET[Math.floor(Math.random() * PERSON_ID_ALPHABET.length)];
    }
    return id;
  };
  const newPersonId = (usedIds = [], makeId = randomPersonId) => {
    const used = new Set(usedIds);
    for (;;) {
      const id = makeId();
      if (!used.has(id)) return id;
    }
  };

  const cleanPersonName = (value) =>
    String(value == null ? '' : value)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_NAME_LENGTH);

  const cleanTransactionName = (value) =>
    String(value == null ? '' : value)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_TRANSACTION_NAME);

  const nameKey = (name) => name.toLowerCase();

  // Plain code-unit ordering. localeCompare depends on the browser locale,
  // which would let two devices disagree about equal revisions.
  const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  // IDs are stable; names are compared exactly. Order does not matter.
  const sameRoster = (a = [], b = []) => {
    if (a.length !== b.length) return false;
    const names = new Map(a.map((person) => [person.id, person.name]));
    return b.every((person) => names.get(person.id) === person.name);
  };

  const ledgerStorageKey = (key) => `${LEDGER_PREFIX}${key}`;

  // Snapshot copy for branching a ledger. The source and copy diverge from
  // this point; IDs and amounts are intentionally preserved.
  const cloneLedgerState = (state, key) => {
    const clone = JSON.parse(JSON.stringify(state));
    clone.ledgerKey = key;
    return clone;
  };

  // Preserve insertion order. Only trim the oldest entries when an old or
  // corrupt index exceeds the cap; never reorder for "last used".
  const normalizeLedgerIndex = (raw = {}) => {
    const source = raw && typeof raw === 'object' ? raw : {};
    const seen = new Set();
    const ledgers = [];
    const entries = Array.isArray(source.ledgers) ? source.ledgers : [];
    entries.forEach((entry) => {
      const key = entry && typeof entry.key === 'string' ? entry.key.slice(0, 100) : '';
      if (!key || seen.has(key)) return;
      seen.add(key);
      const updatedAt =
        Number.isFinite(entry.updatedAt) && entry.updatedAt > 0 ? entry.updatedAt : 0;
      ledgers.push({ key, updatedAt });
    });

    const trimmed = ledgers.slice(-MAX_LEDGERS);
    const active = trimmed.some((entry) => entry.key === source.active)
      ? source.active
      : trimmed[0]?.key || '';
    return { active, ledgers: trimmed };
  };

  // Six characters normally. Extend only when two local keys share a prefix.
  const shortLedgerId = (key, keys = []) => {
    let length = 6;
    while (
      length < key.length &&
      keys.some(
        (other) =>
          other !== key && other.slice(0, length) === key.slice(0, length)
      )
    ) {
      length += 1;
    }
    return key.slice(0, length);
  };

  /* ------------------------------------------------------------------ */
  /* Shares                                                             */
  /* ------------------------------------------------------------------ */

  // Spread a minor-unit amount across ids using largest-remainder allocation.
  const splitEvenly = (amountMinor, ids = []) => {
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 0 || !ids.length) return null;
    const units = distributeUnits(amountMinor, ids.map(() => 1));
    return Object.fromEntries(ids.map((id, index) => [id, units[index]]));
  };

  // Zero-value shares are omitted from stored/synced transactions.
  const compactShares = (shares) =>
    Object.fromEntries(
      Object.entries(shares).filter(
        ([, amount]) => Number.isSafeInteger(amount) && amount > 0
      )
    );

  // `manual` is a map of person id to integer minor units. `include` is a map of
  // person id to boolean; `false` drops that person from an even split.
  const buildShares = ({
    mode = 'equal',
    amount,
    payerId,
    people = [],
    manual = {},
    include = null,
  } = {}) => {
    const ids = people.map((person) => (typeof person === 'string' ? person : person.id)).filter(Boolean);

    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return { shares: null, error: 'Enter a valid amount.' };
    }
    if (ids.length < 2) {
      return { shares: null, error: 'Add at least two people.' };
    }
    if (!ids.includes(payerId)) {
      return { shares: null, error: 'Select who paid.' };
    }

    if (mode === 'manual') {
      const shares = {};
      let total = 0;
      ids.forEach((id) => {
        const value = manual[id] === undefined || manual[id] === '' ? 0 : manual[id];
        shares[id] = Number.isSafeInteger(value) && value >= 0 ? value : NaN;
        total += shares[id];
      });
      if (Object.values(shares).some((value) => !Number.isSafeInteger(value) || value < 0)) {
        return { shares: null, error: 'Enter valid amounts.' };
      }
      if (total !== amount) {
        return { shares: null, error: 'Shares must add up to the total.' };
      }
      return { shares: compactShares(shares), error: null };
    }

    const recipients = ids.filter((id) => !include || include[id] !== false);
    if (!recipients.length) {
      return { shares: null, error: 'Select at least one person.' };
    }
    return { shares: compactShares(splitEvenly(amount, recipients)), error: null };
  };

  /* ------------------------------------------------------------------ */
  /* Ledger                                                             */
  /* ------------------------------------------------------------------ */

  const computeLedger = (people = [], transactions = []) => {
    const ids = people.map((person) => person.id);
    const paid = Object.fromEntries(ids.map((id) => [id, 0]));
    const spent = Object.fromEntries(ids.map((id) => [id, 0]));

    transactions.forEach((transaction) => {
      if (!Object.prototype.hasOwnProperty.call(paid, transaction.payerId)) return;

      const amount = Number(transaction.amount);
      if (!Number.isSafeInteger(amount) || amount <= 0) return;
      paid[transaction.payerId] += amount;

      Object.entries(transaction.shares || {}).forEach(([id, value]) => {
        if (!Object.prototype.hasOwnProperty.call(spent, id)) return;

        const cents = Number(value);
        if (!Number.isSafeInteger(cents) || cents <= 0) return;
        spent[id] += cents;
      });
    });

    const balances = Object.fromEntries(
      ids.map((id) => [id, paid[id] - spent[id]])
    );
    return { paid, spent, balances };
  };

  // Ids of the first-displayed transaction in each timestamp group after which
  // every current person's running balance is zero again. Newest-first lists
  // keep insertion order inside a timestamp group, so the first id is the row
  // that gets the divider. Zero-net groups while already settled add nothing.
  const balanceBoundaryIds = (people = [], transactions = []) => {
    const ids = people.map((person) => person.id);
    if (!ids.length) return new Set();

    const paid = Object.fromEntries(ids.map((id) => [id, 0]));
    const spent = Object.fromEntries(ids.map((id) => [id, 0]));
    const ordered = transactions
      .map((transaction, index) => ({ transaction, index }))
      .sort(
        (a, b) =>
          compareText(
            String(a.transaction.createdAt),
            String(b.transaction.createdAt)
          ) || a.index - b.index
      );

    const boundaries = new Set();
    let active = false;
    let start = 0;

    while (start < ordered.length) {
      const timestamp = String(ordered[start].transaction.createdAt);
      let end = start;
      while (end < ordered.length) {
        const transaction = ordered[end].transaction;
        if (String(transaction.createdAt) !== timestamp) break;

        if (Object.prototype.hasOwnProperty.call(paid, transaction.payerId)) {
          const amount = Number(transaction.amount);
          if (Number.isSafeInteger(amount) && amount > 0) {
            paid[transaction.payerId] += amount;

            Object.entries(transaction.shares || {}).forEach(([id, value]) => {
              if (!Object.prototype.hasOwnProperty.call(spent, id)) return;
              const cents = Number(value);
              if (Number.isSafeInteger(cents) && cents > 0) spent[id] += cents;
            });
          }
        }

        end += 1;
      }

      const settled = ids.every((id) => paid[id] - spent[id] === 0);
      if (settled && active) boundaries.add(ordered[start].transaction.id);
      active = !settled;
      start = end;
    }

    return boundaries;
  };

  const computeTransfersFromBalances = (people = [], balances = {}) => {
    const ids = people.map((person) => person.id);
    const values = ids.map((id) => fromMinor(balances[id] || 0));
    return settleBalances(values).map((transfer) => ({
      fromId: ids[transfer.from],
      toId: ids[transfer.to],
      amount: transfer.amount,
    }));
  };

  const computeTransfers = (people = [], transactions = []) => {
    const { balances } = computeLedger(people, transactions);
    return computeTransfersFromBalances(people, balances);
  };

  /* ------------------------------------------------------------------ */
  /* Handoff                                                            */
  /* ------------------------------------------------------------------ */

  // Handoff links can be double-encoded (for example from file:// or manual
  // copies), leaving `%7C` after URLSearchParams already decoded once.
  const decodeHandoffValue = (value) => {
    const text = String(value == null ? '' : value);
    if (!text.includes('%')) return text;
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };

  // Validate the one-time split bill handoff carried in the query string.
  const readHandoff = (search) => {
    const params = new URLSearchParams(String(search || '').replace(/^\?/, ''));
    if (params.get('from') !== 'split') return null;

    const names = decodeHandoffValue(params.get('p')).split('|').map(cleanPersonName);
    const rawAmounts = decodeHandoffValue(params.get('a')).split('|');
    const total = Number(params.get('t'));

    if (names.length < 2 || names.length > MAX_PEOPLE) return null;
    if (names.some((name) => !name)) return null;
    if (new Set(names.map(nameKey)).size !== names.length) return null;
    if (rawAmounts.length !== names.length) return null;

    const amounts = rawAmounts.map((raw) => {
      const value = Number(raw);
      return Number.isSafeInteger(value) && value >= 0 ? value : NaN;
    });
    if (amounts.some((value) => !Number.isSafeInteger(value))) return null;
    if (!Number.isSafeInteger(total) || total <= 0) return null;
    if (amounts.reduce((sum, value) => sum + value, 0) !== total) return null;
    if (!amounts.some((value) => value > 0)) return null;

    return {
      total,
      people: names.map((name, index) => ({ name, amount: amounts[index] })),
    };
  };

  /* ------------------------------------------------------------------ */
  /* State                                                              */
  /* ------------------------------------------------------------------ */

  const createState = () => ({
    rev: 0,
    ledgerKey: '',
    people: [],
    transactions: [],
  });

  const safeRev = (value) =>
    Number.isSafeInteger(value) && value >= 0 && value <= MAX_REV ? value : 0;

  const isObject = (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

  // Validate and return a fresh canonical state, or null when invalid.
  const normalizeState = (raw) => {
    if (!isObject(raw)) return null;
    if (!Number.isSafeInteger(raw.rev) || raw.rev < 0 || raw.rev > MAX_REV) return null;
    if (typeof raw.ledgerKey !== 'string' || raw.ledgerKey.length > 100) return null;
    if (!Array.isArray(raw.people) || raw.people.length > MAX_PEOPLE) return null;
    if (!Array.isArray(raw.transactions)) return null;

    const ids = new Set();
    const names = new Set();
    const people = [];
    for (const person of raw.people) {
      if (!isObject(person)) return null;
      if (typeof person.id !== 'string' || !person.id || ids.has(person.id)) return null;
      if (typeof person.name !== 'string' || cleanPersonName(person.name) !== person.name) {
        return null;
      }
      const name = nameKey(person.name);
      if (!name || names.has(name)) return null;
      ids.add(person.id);
      names.add(name);
      people.push({ id: person.id, name: person.name });
    }

    const transactionIds = new Set();
    const transactions = [];
    for (const transaction of raw.transactions) {
      if (!isObject(transaction)) return null;
      if (
        typeof transaction.id !== 'string' ||
        !transaction.id ||
        transactionIds.has(transaction.id)
      ) {
        return null;
      }
      if (
        typeof transaction.name !== 'string' ||
        cleanTransactionName(transaction.name) !== transaction.name
      ) {
        return null;
      }
      if (!ids.has(transaction.payerId)) return null;
      if (!Number.isSafeInteger(transaction.amount) || transaction.amount <= 0) return null;
      if (!MODES.includes(transaction.mode)) return null;
      if (!isObject(transaction.shares)) return null;
      if (
        typeof transaction.createdAt !== 'string' ||
        Number.isNaN(Date.parse(transaction.createdAt))
      ) {
        return null;
      }

      const shares = {};
      let total = 0;
      for (const [personId, value] of Object.entries(transaction.shares)) {
        if (!ids.has(personId) || !Number.isSafeInteger(value) || value <= 0) {
          return null;
        }
        shares[personId] = value;
        total += value;
      }
      if (total !== transaction.amount) return null;

      transactionIds.add(transaction.id);
      transactions.push({
        id: transaction.id,
        name: transaction.name,
        payerId: transaction.payerId,
        amount: transaction.amount,
        mode: transaction.mode,
        shares,
        createdAt: transaction.createdAt,
      });
    }

    return { rev: raw.rev, ledgerKey: raw.ledgerKey, people, transactions };
  };

  /* ------------------------------------------------------------------ */
  /* Sync ordering                                                      */
  /* ------------------------------------------------------------------ */

  // At this edit frequency, equal revisions from independent editors are not
  // expected. Higher rev wins; equal revs compare the exact stored snapshot,
  // including array order, so even a reordered roster converges. Both clients
  // read the same bytes, so they still pick the same winner.
  const canonicalState = (state) => {
    const people = (state?.people || []).map((person) => ({
      id: person.id,
      name: person.name,
    }));

    const transactions = (state?.transactions || []).map((transaction) => ({
      id: transaction.id,
      name: transaction.name,
      payerId: transaction.payerId,
      amount: transaction.amount,
      mode: transaction.mode,
      shares: { ...(transaction.shares || {}) },
      createdAt: transaction.createdAt,
    }));

    return JSON.stringify({ people, transactions });
  };

  const compareStates = (a, b) => {
    const revA = safeRev(a?.rev);
    const revB = safeRev(b?.rev);
    if (revA !== revB) return revA > revB ? 1 : -1;

    const canonicalA = canonicalState(a);
    const canonicalB = canonicalState(b);
    if (canonicalA === canonicalB) return 0;
    return canonicalA > canonicalB ? 1 : -1;
  };

  const bumpRev = (state) => {
    const rev = safeRev(state?.rev);
    return rev >= MAX_REV ? 1 : rev + 1;
  };

  /* ------------------------------------------------------------------ */
  /* Storage                                                            */
  /* ------------------------------------------------------------------ */

  const writeLedger = (key, state) => {
    if (!key) return false;
    try {
      localStorage.setItem(ledgerStorageKey(key), JSON.stringify(state));
      return true;
    } catch {
      return false;
    }
  };

  const writeIndex = (active, ledgers) => {
    try {
      localStorage.setItem(INDEX_STORAGE, JSON.stringify({ active, ledgers }));
      return true;
    } catch {
      return false;
    }
  };

  const loadIndex = () => {
    const stored = readStorageValue(INDEX_STORAGE);
    return normalizeLedgerIndex(stored && typeof stored === 'object' ? stored : {});
  };

  const loadLedger = (key) => {
    const stored = normalizeState(readStorageValue(ledgerStorageKey(key)));
    const state = stored && (!stored.ledgerKey || stored.ledgerKey === key)
      ? stored
      : createState();
    state.ledgerKey = key;
    return state;
  };

  const ledger = {
    MAX_LEDGERS,
    MAX_PEOPLE,
    MAX_REV,
    DEFAULT_TRANSACTION_NAME,
    newId,
    newPersonId,
    cleanPersonName,
    cleanTransactionName,
    nameKey,
    compareText,
    sameRoster,
    ledgerStorageKey,
    cloneLedgerState,
    normalizeLedgerIndex,
    shortLedgerId,
    splitEvenly,
    buildShares,
    computeLedger,
    balanceBoundaryIds,
    computeTransfers,
    computeTransfersFromBalances,
    readHandoff,
    normalizeState,
    createState,
    compareStates,
    bumpRev,
    loadIndex,
    loadLedger,
    writeLedger,
    writeIndex,
  };
  if (typeof module === 'object' && module.exports) module.exports = ledger;
  if (typeof window !== 'undefined') window.SpillLedger = ledger;
})();
