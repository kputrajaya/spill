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
    backupStorageValue,
    removeStorageValue,
    CORRUPT_SUFFIX,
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

  // Stable fallback id for old records without one. A random id here would be
  // regenerated on every device and keep the ledger republishing forever.
  const hashText = (text) => {
    let hash = 2166136261;
    for (let index = 0; index < text.length; index++) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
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

  // Drop malformed stored data instead of letting it break the page.
  const normalizeState = (raw) => {
    if (!raw || typeof raw !== 'object') return createState();
    if (!Array.isArray(raw.people) || !Array.isArray(raw.transactions)) return createState();

    // Missing revs come from older or hand-written data; treat them as
    // generation 0, or 1 when there is real transaction data to preserve.
    // An out-of-range integer is corrupt and must not be promoted.
    const legacyRev = !Number.isSafeInteger(raw.rev);
    let rev = safeRev(raw.rev);
    const ledgerKey = typeof raw.ledgerKey === 'string' ? raw.ledgerKey.slice(0, 100) : '';
    const seenIds = new Set();
    const people = [];
    raw.people.forEach((person) => {
      const id = person && typeof person.id === 'string' ? person.id : '';
      const name = cleanPersonName(person && person.name);
      if (!id || !name || seenIds.has(id)) return;
      if (people.some((existing) => nameKey(existing.name) === nameKey(name))) return;
      seenIds.add(id);
      people.push({ id, name });
    });
    const ids = new Set(people.map((person) => person.id));
    const transactions = [];
    const transactionIds = new Set();

    raw.transactions.forEach((transaction) => {
      if (!transaction || typeof transaction !== 'object') return;
      if (!ids.has(transaction.payerId)) return;

      const amount = Number(transaction.amount);
      if (!Number.isSafeInteger(amount) || amount <= 0) return;

      const mode = MODES.includes(transaction.mode) ? transaction.mode : 'equal';
      const shares = {};
      Object.entries(transaction.shares || {}).forEach(([id, value]) => {
        if (!ids.has(id) || !Number.isSafeInteger(value) || value <= 0) return;
        shares[id] = value;
      });

      const allTotal = Object.values(shares).reduce((sum, value) => sum + value, 0);
      if (allTotal !== amount) return;

      // Invalid dates fall back to the epoch, not to "now": every client must
      // normalize the same record to the same bytes or sync never converges.
      let createdAt = new Date(0);
      if (transaction.createdAt && !Number.isNaN(Date.parse(transaction.createdAt))) {
        createdAt = new Date(transaction.createdAt);
      }
      const createdAtIso = createdAt.toISOString();
      const name = cleanTransactionName(transaction.name) || DEFAULT_TRANSACTION_NAME;

      // Keep the first record for a duplicated id instead of minting a random
      // one, and derive a deterministic id when the stored record has none.
      const id =
        typeof transaction.id === 'string' && transaction.id
          ? transaction.id
          : `t_${hashText(
              JSON.stringify([name, transaction.payerId, amount, mode, shares, createdAtIso])
            )}`;
      if (transactionIds.has(id)) return;
      transactionIds.add(id);

      transactions.push({
        id,
        name,
        payerId: transaction.payerId,
        amount,
        mode,
        shares,
        createdAt: createdAtIso,
      });
    });

    if (rev === 0 && transactions.length && legacyRev) rev = 1;

    return { rev, ledgerKey, people, transactions };
  };

  /* ------------------------------------------------------------------ */
  /* Remote validation                                                  */
  /* ------------------------------------------------------------------ */

  const isPlainObject = (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

  // Hard validation for incoming snapshots. Soft, legitimate legacy shapes
  // still normalize: `owed` becomes `equal`, and missing ids, names, dates, or
  // zero-value shares are repaired. Anything a working client cannot produce
  // (over-cap roster, unknown payer, shares that do not sum, duplicate ids or
  // names, malformed records) rejects the whole snapshot so a bad publisher
  // cannot overwrite local data.
  const isValidSnapshot = (raw) => {
    if (!isPlainObject(raw)) return false;
    if (!Array.isArray(raw.people) || !Array.isArray(raw.transactions)) return false;
    if (raw.people.length > MAX_PEOPLE) return false;
    if (raw.ledgerKey != null && typeof raw.ledgerKey !== 'string') return false;

    const ids = new Set();
    const names = new Set();
    for (const person of raw.people) {
      if (!isPlainObject(person)) return false;
      if (typeof person.id !== 'string' || !person.id) return false;
      if (ids.has(person.id)) return false;
      const name = cleanPersonName(person.name);
      if (!name) return false;
      const key = nameKey(name);
      if (names.has(key)) return false;
      names.add(key);
      ids.add(person.id);
    }

    const transactionIds = new Set();
    for (const transaction of raw.transactions) {
      if (!isPlainObject(transaction)) return false;
      if (typeof transaction.payerId !== 'string' || !ids.has(transaction.payerId)) {
        return false;
      }
      if (!Number.isSafeInteger(transaction.amount) || transaction.amount <= 0) return false;
      if (
        transaction.mode != null &&
        transaction.mode !== 'owed' &&
        !MODES.includes(transaction.mode)
      ) {
        return false;
      }
      if (!isPlainObject(transaction.shares)) return false;

      let total = 0;
      for (const [id, value] of Object.entries(transaction.shares)) {
        if (!ids.has(id)) return false;
        if (!Number.isSafeInteger(value) || value < 0) return false;
        total += value;
      }
      if (total !== transaction.amount) return false;

      if (typeof transaction.id === 'string' && transaction.id) {
        if (transactionIds.has(transaction.id)) return false;
        transactionIds.add(transaction.id);
      }
    }
    return true;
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

  const scanLedgerBuckets = () => {
    const keys = [];
    try {
      for (let index = 0; index < localStorage.length; index++) {
        const name = localStorage.key(index);
        if (!name || !name.startsWith(LEDGER_PREFIX)) continue;
        const key = name.slice(LEDGER_PREFIX.length);
        if (!key || key.endsWith(CORRUPT_SUFFIX)) continue;
        keys.push(key);
      }
    } catch { }
    return keys;
  };

  // Load the index, or rebuild it from existing ledger buckets.
  const loadIndex = () => {
    const stored = readStorageValue(INDEX_STORAGE);
    if (stored.found && !stored.corrupt) {
      const index = normalizeLedgerIndex(stored.value);
      if (index.ledgers.length) return { index, repaired: false };
    }

    let repaired = false;
    if (stored.corrupt) {
      backupStorageValue(INDEX_STORAGE, stored.raw);
      removeStorageValue(INDEX_STORAGE);
      repaired = true;
    }

    const bucketKeys = scanLedgerBuckets();
    if (bucketKeys.length) {
      const index = normalizeLedgerIndex({
        active: bucketKeys[0],
        ledgers: bucketKeys.map((key) => ({ key, updatedAt: 0 })),
      });
      writeIndex(index.active, index.ledgers);
      return { index, repaired };
    }

    return { index: { active: '', ledgers: [] }, repaired };
  };

  const loadLedger = (key) => {
    const stored = readStorageValue(ledgerStorageKey(key));
    if (stored.corrupt) {
      backupStorageValue(ledgerStorageKey(key), stored.raw);
      removeStorageValue(ledgerStorageKey(key));
      const state = createState();
      state.ledgerKey = key;
      return { state, fresh: true, repaired: true, salvaged: false };
    }
    if (stored.found && stored.value && typeof stored.value === 'object') {
      const rawPeople = stored.value.people;
      const rawTransactions = stored.value.transactions;
      const state = normalizeState(stored.value);
      if (state.ledgerKey && state.ledgerKey !== key) {
        backupStorageValue(ledgerStorageKey(key), JSON.stringify(stored.value));
        const fresh = createState();
        fresh.ledgerKey = key;
        return { state: fresh, fresh: true, repaired: true, salvaged: false };
      }
      // Dropping records is destructive. Keep the raw bucket before the
      // normalized state is written back, so nothing is lost silently.
      const salvaged =
        !Array.isArray(rawPeople) ||
        !Array.isArray(rawTransactions) ||
        state.people.length < rawPeople.length ||
        state.transactions.length < rawTransactions.length;
      if (salvaged) {
        backupStorageValue(ledgerStorageKey(key), JSON.stringify(stored.value));
      }
      state.ledgerKey = key;
      return {
        state,
        fresh: state.rev === 0 && state.transactions.length === 0,
        repaired: false,
        salvaged,
      };
    }

    const state = createState();
    state.ledgerKey = key;
    return { state, fresh: true, repaired: false, salvaged: false };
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
    isValidSnapshot,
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
