(() => {
  const Shared =
    typeof module === 'object' && module.exports
      ? require('../shared.js')
      : window.SpillCore;
  const Ledger =
    typeof module === 'object' && module.exports
      ? require('./ledger.js')
      : window.SpillLedger;
  const Sync =
    typeof module === 'object' && module.exports
      ? require('./sync.js')
      : window.SpillSync;

  const {
    toMinor,
    fromMinor,
    formatAmount,
    formatTimestamp,
    toast,
    copyToClipboard,
    repairStoredJson,
    readStorageValue,
    removeStorageValue,
    ROUND_STORAGE_KEY,
    CORRUPT_SUFFIX,
  } = Shared;
  const {
    MAX_LEDGERS,
    MAX_PEOPLE,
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
    shortLedgerId,
    splitEvenly,
    buildShares,
    computeLedger,
    balanceBoundaryIds,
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
  } = Ledger;
  const {
    makeSyncKey,
    readUrlKey,
    setUrlKey,
    createSyncClient,
    SYNC_KEY_PARAM,
    SYNC_READY_TIMEOUT_MS,
  } = Sync;

  if (typeof document === 'undefined') return;

  const TRANSACTION_WARNING_THRESHOLD = 300;
  const SETTINGS_CONFLICT = 'People changed elsewhere. Cancel and reopen.';
  // Avoid ping-pong with a bad publisher: at most one heal publish per window.
  const REJECT_HEAL_INTERVAL_MS = 5000;

  // Must run before Alpine initializes $persist.
  if (repairStoredJson(ROUND_STORAGE_KEY, (value) => typeof value === 'boolean')) {
    toast.error('Settings were unreadable and reset.');
  }

  // One PubSub client per page; kept out of Alpine's reactive state.
  let pubsub = null;

  // Drop handoff fields but keep unrelated params such as the sync key.
  const clearHandoffParams = () => {
    const url = new URL(window.location.href);
    ['from', 't', 'p', 'a'].forEach((param) => url.searchParams.delete(param));
    try {
      window.history.replaceState(null, '', url);
    } catch { }
  };

  // Alpine evaluates every x-for binding separately, so balances and transfers
  // are read many times per render. Compute once per committed revision.
  let ledgerViewCache = null;

  const ledgerViewFor = (state) => {
    const cached = ledgerViewCache;
    if (
      cached &&
      cached.state === state &&
      cached.rev === state.rev &&
      cached.people === state.people &&
      cached.transactions === state.transactions
    ) {
      return cached.view;
    }

    const ledger = computeLedger(state.people, state.transactions);
    const names = Object.fromEntries(
      state.people.map((person) => [person.id, person.name])
    );
    const sortedTransactions = state.transactions
      .slice()
      .sort((a, b) =>
        compareText(String(b.createdAt), String(a.createdAt))
      );
    const balanceBoundaries = balanceBoundaryIds(
      state.people,
      state.transactions
    );
    // The divider is the bottom border of the row directly above the first row
    // of the cleared timestamp group, so it never fights the next row's border.
    const balanceBoundariesBefore = new Set();
    sortedTransactions.forEach((transaction, index) => {
      if (index > 0 && balanceBoundaries.has(transaction.id)) {
        balanceBoundariesBefore.add(sortedTransactions[index - 1].id);
      }
    });
    const view = {
      balanceRows: state.people.map((person) => ({
        id: person.id,
        name: person.name,
        paid: fromMinor(ledger.paid[person.id] || 0),
        spent: fromMinor(ledger.spent[person.id] || 0),
        balance: fromMinor(ledger.balances[person.id] || 0),
      })),
      transfers: computeTransfersFromBalances(state.people, ledger.balances).map(
        (transfer) => ({
          ...transfer,
          from: names[transfer.fromId] || '?',
          to: names[transfer.toId] || '?',
        })
      ),
      sortedTransactions,
      balanceBoundaryBeforeIds: balanceBoundariesBefore,
    };

    ledgerViewCache = {
      state,
      rev: state.rev,
      people: state.people,
      transactions: state.transactions,
      view,
    };
    return view;
  };

  // Manual rows are re-read by several getters per keystroke. Parsing all rows
  // again is only needed when an id or typed value changes.
  let manualValuesCache = { signature: '', values: null };

  // The server resends an identical payload on every sub. Remember the last
  // raw snapshot per component so unchanged polls skip normalize/compare.
  const remoteSnapshotCache = new WeakMap();
  /* ------------------------------------------------------------------ */
  /* Component                                                          */
  /* ------------------------------------------------------------------ */

  document.addEventListener('alpine:init', () => {
    Alpine.data('settle', function () {
      return {
        state: createState(),
        roundWhole: this.$persist(true).as(ROUND_STORAGE_KEY),
        formOpen: false,
        form: null,
        settingsDraft: [],
        settingsBase: [],
        settingsError: '',
        peopleAnnouncement: '',
        settingsLedgers: [],
        settingsLedgerStates: {},
        settingsLedgerKey: '',
        ledgerError: '',
        ledgers: [],
        syncKey: '',
        syncReady: false,
        syncReadyTimer: null,
        receivedRemote: false,
        freshJoin: false,
        lastPublishedRev: 0,
        rejectedAt: 0,

        /* ---------------------------- State --------------------------- */

        get balanceRows() {
          return ledgerViewFor(this.state).balanceRows;
        },

        get transfers() {
          return ledgerViewFor(this.state).transfers;
        },

        get balanceBoundariesBefore() {
          return ledgerViewFor(this.state).balanceBoundaryBeforeIds;
        },

        get sortedTransactions() {
          return ledgerViewFor(this.state).sortedTransactions;
        },

        get transactionWarning() {
          const count = this.state.transactions.length;
          if (count <= TRANSACTION_WARNING_THRESHOLD) return '';
          return `${count} transactions. Large ledgers can be slow and use more sync data.`;
        },

        get canAddTransaction() {
          return this.state.people.length >= 2;
        },

        ledgerId(key) {
          return shortLedgerId(
            key.toUpperCase(),
            this.settingsLedgers.map((entry) => entry.key.toUpperCase())
          );
        },

        ledgerCountLabel(count) {
          const value = Number.isFinite(count) ? count : 0;
          return `(${value} transaction${value === 1 ? '' : 's'})`;
        },

        persistLedger() {
          if (!this.syncKey || !this.state) return;
          if (this.state.ledgerKey !== this.syncKey) return;
          writeLedger(this.syncKey, this.state);
          const updatedAt = Date.now();
          const entry = this.ledgers.find((ledger) => ledger.key === this.syncKey);
          if (entry) entry.updatedAt = updatedAt;
          else this.ledgers.push({ key: this.syncKey, updatedAt });
          writeIndex(this.syncKey, this.ledgers);
        },

        get formPayerOptions() {
          if (!this.form) return this.state.people;
          const staged = this.form.stagedPeople || [];
          return staged.length ? [...this.state.people, ...staged] : this.state.people;
        },

        get formAmountMinor() {
          return this.form ? toMinor(this.form.amount) : NaN;
        },

        get formEqualIncludedCount() {
          const include = this.form?.include || {};
          return this.formPayerOptions.filter(
            (person) => include[person.id] === true
          ).length;
        },

        get formEqualAllChecked() {
          const include = this.form?.include || {};
          return this.formPayerOptions.every((person) => include[person.id] === true);
        },

        // Live preview of an even split across the checked people. Allocation
        // follows roster order so the preview matches the saved shares.
        get formEqualRows() {
          const include = this.form?.include || {};
          const selected = this.formPayerOptions.filter(
            (person) => include[person.id] === true
          );
          const amount = this.formAmountMinor;
          const split =
            Number.isSafeInteger(amount) && amount > 0 && selected.length
              ? splitEvenly(amount, selected.map((person) => person.id))
              : null;
          return this.formPayerOptions.map((person) => ({
            person,
            included: include[person.id] === true,
            cents: split ? split[person.id] || 0 : null,
          }));
        },

        get formManualMinor() {
          const people = this.formPayerOptions;
          const manual = this.form?.manual || {};
          let signature = '';
          people.forEach((person) => {
            signature += `${person.id}\u0000${manual[person.id] ?? ''}\u0001`;
          });

          if (manualValuesCache.signature === signature && manualValuesCache.values) {
            return manualValuesCache.values;
          }

          const values = {};
          people.forEach((person) => {
            const raw = manual[person.id];
            const text = raw == null ? '' : String(raw).trim();
            values[person.id] = text ? toMinor(text) : 0;
          });
          manualValuesCache = { signature, values };
          return values;
        },

        get formManualTotal() {
          return Object.values(this.formManualMinor).reduce(
            (sum, value) => (Number.isFinite(value) ? sum + value : NaN),
            0
          );
        },

        get formManualValid() {
          const amount = this.formAmountMinor;
          const total = this.formManualTotal;
          return (
            Number.isSafeInteger(amount) &&
            amount > 0 &&
            Number.isSafeInteger(total) &&
            total === amount
          );
        },

        get formCanSave() {
          if (!this.form || this.form.syncPending) return false;
          const amount = this.formAmountMinor;
          if (!Number.isSafeInteger(amount) || amount <= 0) return false;
          if (!this.formPayerOptions.some((person) => person.id === this.form.payerId)) return false;
          if (this.form.mode === 'manual') return this.formManualValid;
          return this.formEqualRows.some((row) => row.included);
        },

        get formModeHelp() {
          if (!this.form) return '';
          if (this.form.mode === 'manual') {
            return 'Enter each person’s share manually.';
          }
          return 'The total is split between the selected people.';
        },

        get formInlineError() {
          if (!this.form || this.form.mode !== 'manual') return '';
          const amount = this.formAmountMinor;
          if (!Number.isSafeInteger(amount) || amount <= 0) return '';
          const total = this.formManualTotal;
          if (!Number.isFinite(total)) return 'Enter valid amounts.';
          if (total === amount) return '';

          const difference = Math.abs(amount - total);
          const label = total < amount ? 'Under by' : 'Over by';
          return `${label}: ${formatAmount(fromMinor(difference), false)}.`;
        },

        // Every form has one error slot above its actions. The transaction form
        // folds amount, save, and manual-share errors into that slot.
        get formErrorMessage() {
          if (!this.form) return '';
          if (this.form.amount && !(this.formAmountMinor > 0)) {
            return 'Enter a valid amount.';
          }
          return this.form.error || this.formInlineError || '';
        },

        /* ---------------------------- Setup --------------------------- */

        init() {
          const loaded = loadIndex();
          this.ledgers = loaded.index.ledgers;

          let key = loaded.index.active || '';
          const urlKey = readUrlKey();
          let blocked = false;

          if (urlKey) {
            if (this.ledgers.some((entry) => entry.key === urlKey)) {
              key = urlKey;
            } else if (this.ledgers.length >= MAX_LEDGERS) {
              blocked = true;
              key = loaded.index.active || this.ledgers[0]?.key || '';
            } else {
              key = urlKey;
              this.ledgers = [...this.ledgers, { key, updatedAt: Date.now() }];
            }
          }

          if (!key) {
            key = makeSyncKey();
            this.ledgers = [...this.ledgers, { key, updatedAt: Date.now() }];
          } else if (!this.ledgers.some((entry) => entry.key === key)) {
            this.ledgers = [...this.ledgers, { key, updatedAt: Date.now() }];
          }

          this.syncKey = key;
          writeIndex(key, this.ledgers);
          setUrlKey(key);

          const ledger = loadLedger(key);
          this.state = ledger.state;
          this.lastPublishedRev = this.state.rev;
          this.freshJoin = ledger.fresh;
          this.$watch('state', () => this.persistLedger());
          this.persistLedger();

          if (loaded.repaired) {
            toast.error('Saved data was unreadable; recovered what we could (backup kept).');
          }
          if (ledger.repaired) {
            toast.error('Ledger was unreadable; started fresh (backup kept).');
          }
          if (ledger.salvaged) {
            toast.error('Some ledger data was invalid; kept what we could (backup kept).');
          }
          if (blocked) {
            clearHandoffParams();
            toast.error(
              `Limit: ${MAX_LEDGERS} ledgers. Delete one, then reopen the link.`
            );
          }

          // Show the handoff editor immediately; Save stays locked until the
          // first sync snapshot (or the readiness timeout) finalizes the
          // roster. Otherwise the page looks unresponsive for a few seconds.
          if (!blocked) {
            const payload = readHandoff(window.location.search);
            if (payload) {
              const overrides = this.handoffOverrides(payload, { provisional: true });
              this.startForm({ ...overrides, syncPending: true });
              this.form.peopleSnapshot = this.formPayerOptions.map((person) => ({
                ...person,
              }));
            }
          }

          if (!this.syncKey || typeof PubSub === 'undefined') {
            this.markSyncReady();
            return;
          }

          this.connectSync();
        },

        connectSync() {
          if (pubsub || !this.syncKey) return;

          try {
            pubsub = createSyncClient(this.syncKey, {
              getData: () => this.state,
              setData: (data) => this.applyRemote(data),
            });
          } catch {
            pubsub = null;
            this.markSyncReady();
            return;
          }

          if (!pubsub) {
            this.markSyncReady();
            return;
          }

          this.syncReadyTimer = setTimeout(() => {
            this.syncReadyTimer = null;
            if (!this.receivedRemote) this.markSyncReady();
          }, SYNC_READY_TIMEOUT_MS);
        },

        // No publishing before the first snapshot: a stale device must read
        // before it can overwrite newer state.
        markSyncReady() {
          if (this.syncReady) return;
          this.syncReady = true;
          if (this.syncReadyTimer) {
            clearTimeout(this.syncReadyTimer);
            this.syncReadyTimer = null;
          }

          this.applyHandoff();

          // Empty channel (or no sync key): push real local data. A fresh
          // ledger has rev 0 and is not published until it is edited.
          if (!this.receivedRemote && this.state.rev > 0) this.publish();
        },

        publish() {
          if (!this.syncReady || !pubsub) return;
          if (this.state.rev <= 0) return;
          this.lastPublishedRev = this.state.rev;
          pubsub.pub();
        },

        touch() {
          this.state.rev = bumpRev(this.state);
          this.publish();
        },

        // A hard-invalid snapshot is ignored. Republish the local valid state
        // at its current revision so the server cache replaces the poison
        // without making a stale device look newer than its peers.
        healRejectedSnapshot() {
          if (!this.syncReady || this.state.rev <= 0) return;
          const now = Date.now();
          if (now - this.rejectedAt < REJECT_HEAL_INTERVAL_MS) return;
          this.rejectedAt = now;
          this.publish();
        },

        // Whole-state last-write-wins: higher rev, then exact snapshot content.
        applyRemote(data) {
          if (!data || typeof data !== 'object') return;
          if (
            typeof data.ledgerKey === 'string' &&
            data.ledgerKey &&
            data.ledgerKey !== this.syncKey
          ) {
            return;
          }

          if (!isValidSnapshot(data)) {
            this.receivedRemote = true;
            this.markSyncReady();
            this.healRejectedSnapshot();
            return;
          }

          // The server resends the same payload on every 60s sub. Skip the
          // normalize/compare work unless the local revision changed since the
          // last identical snapshot.
          const snapshotJson = JSON.stringify(data);
          const cachedSnapshot = remoteSnapshotCache.get(this);
          if (
            cachedSnapshot &&
            cachedSnapshot.json === snapshotJson &&
            this.state.rev === cachedSnapshot.rev
          ) {
            this.receivedRemote = true;
            this.markSyncReady();
            return;
          }
          remoteSnapshotCache.set(this, {
            json: snapshotJson,
            rev: this.state.rev,
          });


          const next = normalizeState(data);
          if (next.ledgerKey && next.ledgerKey !== this.syncKey) return;
          if (this.syncKey) next.ledgerKey = this.syncKey;
          this.receivedRemote = true;
          const order = compareStates(next, this.state);
          const sameRev = next.rev === this.state.rev;
          // A first-time key seeds only an empty channel; a payload with real
          // data wins over the local seed.
          const adopt =
            (this.freshJoin && (next.rev > 0 || next.transactions.length > 0)) ||
            order > 0;

          if (adopt) {
            // A lost equal-revision conflict discards a committed local edit,
            // so it warns even though that edit was already published.
            const dirty = sameRev || this.state.rev > this.lastPublishedRev;
            // Equal-revision conflicts need a new revision so every client
            // converges on the canonical winner.
            const adopted = sameRev ? { ...next, rev: bumpRev(next) } : next;
            this.state = adopted;
            this.lastPublishedRev = adopted.rev;
            this.persistLedger();
            if (dirty) {
              toast.error('A newer ledger replaced your edit.');
            }
            this.freshJoin = false;
            this.markSyncReady();
            if (sameRev) this.publish();
            return;
          }

          this.freshJoin = false;
          this.markSyncReady();
          if (order < 0) {
            if (sameRev) {
              this.state.rev = bumpRev(this.state);
              this.persistLedger();
            }
            this.publish();
          }
        },

        async copySyncLink(key = this.syncKey) {
          if (!key) return;

          const copied = await copyToClipboard(this.ledgerUrl(key));
          copied
            ? toast.success('Link copied.')
            : toast.error('Clipboard unavailable.');
        },

        // Build the prefilled manual form for a split-bill handoff. Staged
        // people are generated fresh each call, so the caller matches edits
        // back by name when re-applying after sync.
        handoffOverrides(payload, { provisional = false } = {}) {
          const byName = new Map(
            this.state.people.map((person) => [nameKey(person.name), person])
          );
          const staged = [];
          const handoff = payload.people.map(({ name, amount }) => {
            let person = byName.get(nameKey(name));
            if (!person) {
              person = {
                id: newPersonId(
                  [...this.state.people, ...staged].map((entry) => entry.id)
                ),
                name: cleanPersonName(name),
              };
              staged.push(person);
              byName.set(nameKey(person.name), person);
            }
            return { id: person.id, amount };
          });

          const rosterCount = this.state.people.length + staged.length;
          if (!provisional && rosterCount > MAX_PEOPLE) return null;

          return {
            amount: String(fromMinor(payload.total)),
            mode: 'manual',
            stagedPeople: staged,
            manual: Object.fromEntries(
              handoff.map((entry) => [
                entry.id,
                entry.amount > 0 ? String(fromMinor(entry.amount)) : '0',
              ])
            ),
          };
        },

        // Keep whatever the user already changed in the locked editor while
        // the roster is being finalized. IDs from before sync may differ, so
        // match payer and manual values by person name.
        restorePendingForm(pending) {
          if (!this.form) return;
          const people = pending.peopleSnapshot || [];
          const payer = people.find((person) => person.id === pending.payerId);

          this.form.amount = pending.amount;
          this.form.name = pending.name;
          this.form.mode = pending.mode || 'manual';
          this.form.syncPending = false;

          if (payer) {
            const match = this.formPayerOptions.find(
              (person) => nameKey(person.name) === nameKey(payer.name)
            );
            if (match) this.form.payerId = match.id;
          }

          const manualByName = new Map();
          people.forEach((person) => {
            const value = pending.manual?.[person.id];
            if (value != null) manualByName.set(nameKey(person.name), value);
          });
          this.formPayerOptions.forEach((person) => {
            const value = manualByName.get(nameKey(person.name));
            if (value != null) this.form.manual[person.id] = value;
          });

          const includeByName = new Map();
          people.forEach((person) => {
            const value = pending.include?.[person.id];
            if (value != null) includeByName.set(nameKey(person.name), value);
          });
          this.formPayerOptions.forEach((person) => {
            const value = includeByName.get(nameKey(person.name));
            if (value != null) this.form.include[person.id] = value;
          });
        },

        applyHandoff() {
          const query = new URLSearchParams(String(window.location.search || '').replace(/^\?/, ''));
          const payload = readHandoff(window.location.search);

          if (!payload) {
            // Do not leave a truncated or malformed bill link in the URL with
            // no explanation.
            if (query.get('from') === 'split') {
              clearHandoffParams();
              toast.error('Bill link is incomplete.');
            }
            return false;
          }

          const pending = this.form?.syncPending ? this.form : null;
          const overrides = this.handoffOverrides(payload);

          if (!overrides) {
            clearHandoffParams();
            if (pending) this.cancelForm();
            toast.error(`Limit: ${MAX_PEOPLE} people. Delete one, then try again.`);
            return true;
          }

          this.startForm(overrides);
          if (pending) this.restorePendingForm(pending);
          clearHandoffParams();
          return true;
        },

        /* ----------------------------- Form --------------------------- */

        startAdd() {
          if (!this.canAddTransaction) {
            toast.error('Add at least two people.');
            return;
          }
          this.startForm(null, { focusAmount: true });
        },

        startForm(overrides, { focusAmount = false } = {}) {
          const staged = overrides?.stagedPeople || [];
          const people = [...this.state.people, ...staged];
          const manual = Object.fromEntries(people.map((person) => [person.id, '0']));
          Object.assign(manual, overrides?.manual || {});
          const include = Object.fromEntries(people.map((person) => [person.id, false]));
          Object.assign(include, overrides?.include || {});

          this.form = {
            id: null,
            name: '',
            payerId: '',
            amount: '',
            mode: 'equal',
            stagedPeople: [],
            syncPending: false,
            ...(overrides || {}),
            focusAmount,
            manual,
            include,
            error: null,
          };
          this.formOpen = true;
          this.$nextTick(() => {
            const dialog = this.$refs.txnDialog;
            if (dialog && !dialog.open) dialog.showModal();
          });
        },

        cancelForm() {
          // Dismissing the provisional handoff editor abandons the link too;
          // otherwise the pending sync would reopen the same form.
          const pendingHandoff = this.form?.syncPending;
          const dialog = this.$refs.txnDialog;
          if (dialog?.open) dialog.close();
          this.formOpen = false;
          this.form = null;
          if (pendingHandoff) clearHandoffParams();
        },

        setMode(mode) {
          if (!this.form || this.form.mode === mode) return;
          this.form.mode = mode;
          this.form.error = null;
        },

        setIncluded(personId, included) {
          if (!this.form || !personId) return;
          this.form.include[personId] = !!included;
          this.form.error = null;
        },

        toggleAllIncluded() {
          if (!this.form) return;
          // All checked or partially checked clears the list; only a fully
          // empty list selects everyone.
          const included = this.formEqualIncludedCount === 0;
          this.formPayerOptions.forEach((person) => {
            this.form.include[person.id] = included;
          });
          this.form.error = null;
        },

        get formRemainingMinor() {
          const amount = this.formAmountMinor;
          const total = this.formManualTotal;
          if (!Number.isSafeInteger(amount) || amount <= 0) return 0;
          if (!Number.isSafeInteger(total)) return 0;
          return amount - total;
        },

        get formCanTakeRemaining() {
          return !!this.form && this.form.mode === 'manual' && this.formRemainingMinor > 0;
        },

        get manualRows() {
          const canFill = this.formCanTakeRemaining;
          const values = this.formManualMinor;
          return this.formPayerOptions.map((person) => {
            const cents = values[person.id];
            const action =
              Number.isSafeInteger(cents) && cents > 0
                ? 'clear'
                : canFill
                  ? 'fill'
                  : '';
            return { person, action };
          });
        },

        clearManual(personId) {
          this.form.manual[personId] = '0';
          this.form.error = null;
        },

        fillRemaining(personId) {
          if (!this.formCanTakeRemaining) return;
          const current = this.formManualMinor[personId];
          const base = Number.isSafeInteger(current) ? current : 0;
          this.form.manual[personId] = String(fromMinor(base + this.formRemainingMinor));
          this.form.error = null;
        },

        // Staged handoff people live only in the form. Commit them on save,
        // keeping only new people with a share or the payer, reusing any
        // same-name person that arrived from sync while the form was open,
        // then remap the transaction's payer and shares.
        commitStagedPeople(form, transaction) {
          const staged = form?.stagedPeople || [];
          if (!staged.length) return;

          const idMap = new Map();
          staged.forEach((person) => {
            const paid = transaction.payerId === person.id;
            const share = transaction.shares[person.id] || 0;
            if (!paid && share <= 0) return;

            const existing = this.state.people.find(
              (entry) => nameKey(entry.name) === nameKey(person.name)
            );
            if (existing) {
              idMap.set(person.id, existing.id);
              return;
            }
            if (!this.state.people.some((entry) => entry.id === person.id)) {
              this.state.people.push(person);
            }
          });

          if (!idMap.size) return;
          if (idMap.has(transaction.payerId)) {
            transaction.payerId = idMap.get(transaction.payerId);
          }
          const shares = {};
          Object.entries(transaction.shares).forEach(([id, amount]) => {
            const nextId = idMap.get(id) || id;
            shares[nextId] = (shares[nextId] || 0) + amount;
          });
          transaction.shares = shares;
        },

        saveTransaction() {
          const form = this.form;
          if (!form || form.syncPending) return;

          const amount = this.formAmountMinor;
          const result = buildShares({
            mode: form.mode,
            amount,
            payerId: form.payerId,
            people: this.formPayerOptions.map((person) => person.id),
            manual: this.formManualMinor,
            include: Object.fromEntries(
              this.formPayerOptions.map((person) => [
                person.id,
                form.include[person.id] === true,
              ])
            ),
          });
          if (result.error) {
            form.error = result.error;
            return;
          }

          const existing = form.id
            ? this.state.transactions.find((transaction) => transaction.id === form.id)
            : null;
          if (form.id && !existing) {
            toast.error('This transaction was deleted elsewhere.');
            this.cancelForm();
            return;
          }
          const now = new Date().toISOString();
          const transaction = {
            id: existing?.id || newId('t'),
            name: cleanTransactionName(form.name) || DEFAULT_TRANSACTION_NAME,
            payerId: form.payerId,
            amount,
            mode: form.mode,
            shares: result.shares,
            createdAt: existing?.createdAt || now,
          };

          this.commitStagedPeople(form, transaction);

          if (existing) {
            const index = this.state.transactions.indexOf(existing);
            this.state.transactions.splice(index, 1, transaction);
            toast.success('Transaction updated.');
          } else {
            this.state.transactions.push(transaction);
            toast.success('Transaction saved.');
          }

          this.touch();
          this.cancelForm();
        },

        onFormEnter(event) {
          if (event.isComposing || event.keyCode === 229) return;
          event.preventDefault();

          if (this.formCanSave) {
            this.saveTransaction();
            return;
          }

          const amount = this.formAmountMinor;
          if (!Number.isSafeInteger(amount) || amount <= 0) {
            event.target.blur();
            return;
          }

          const payerSet = this.formPayerOptions.some(
            (person) => person.id === this.form.payerId
          );
          if (!payerSet) {
            this.$refs.payerSelect?.focus();
            return;
          }

          if (
            this.form.mode === 'equal' &&
            !this.formEqualRows.some((row) => row.included)
          ) {
            this.form.error = 'Pick at least one person.';
            this.$refs.equalSelectAll?.focus();
            return;
          }

          event.target.blur();
        },

        onManualEnter(event, personId) {
          if (event.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          const rows = this.manualRows;
          const index = rows.findIndex((row) => row.person.id === personId);
          const next = index >= 0 ? rows[index + 1] : null;
          if (next) {
            const input = document.getElementById(`manual-${next.person.id}`);
            input?.focus();
            input?.select();
            return;
          }
          this.onFormEnter(event);
        },

        editTransaction(transaction) {
          // An even split stores only people with a share, so the checkbox
          // state restores from those shares; legacy non-payer records load as
          // `equal` with the payer absent, which reads back as unchecked.
          const include = Object.fromEntries(
            this.state.people.map((person) => [
              person.id,
              transaction.mode !== 'equal' || (transaction.shares[person.id] || 0) > 0,
            ])
          );
          const manual = Object.fromEntries(
            this.state.people.map((person) => [
              person.id,
              transaction.mode === 'manual' && transaction.shares[person.id]
                ? String(fromMinor(transaction.shares[person.id]))
                : '0',
            ])
          );

          this.startForm({
            id: transaction.id,
            name: transaction.name,
            payerId: transaction.payerId,
            amount: String(fromMinor(transaction.amount)),
            mode: transaction.mode,
            manual,
            include,
          });
        },

        deleteTransaction(transaction) {
          if (!confirm(`Delete "${transaction.name}"?`)) return;
          const rowIndex = this.sortedTransactions.findIndex(
            (entry) => entry.id === transaction.id
          );
          const index = this.state.transactions.findIndex(
            (entry) => entry.id === transaction.id
          );
          if (index === -1) return;
          this.state.transactions.splice(index, 1);
          this.touch();
          if (this.form?.id === transaction.id) this.cancelForm();
          toast.success('Transaction deleted.');

          this.$nextTick(() => {
            const buttons = this.$refs.txnTable?.querySelectorAll('.txn-actions .btn-x');
            if (buttons?.length) {
              buttons[Math.min(Math.max(rowIndex, 0), buttons.length - 1)]?.focus();
            } else {
              this.$refs.txnAddBtn?.focus();
            }
          });
        },

        recordSettlement(transfer, amount, createdAt) {
          this.state.transactions.push({
            id: newId('t'),
            name: '(Settlement)',
            payerId: transfer.fromId,
            amount,
            mode: 'manual',
            shares: { [transfer.toId]: amount },
            createdAt,
          });
        },

        commitSettlements(payments) {
          const createdAt = new Date().toISOString();
          payments.forEach(({ transfer, amount }) => {
            this.recordSettlement(transfer, amount, createdAt);
          });
          this.touch();

          if (payments.length === 1) {
            const { transfer } = payments[0];
            toast.success(
              `Settlement recorded: ${transfer.from} → ${transfer.to}, ${this.formatAmount(
                transfer.amount
              )}.`
            );
          } else {
            toast.success(`${payments.length} settlements recorded.`);
          }
        },

        closeTransfer(transfer) {
          const amount = toMinor(transfer.amount);
          if (!Number.isSafeInteger(amount) || amount <= 0) return;

          const message = `Record settlement: ${transfer.from} pays ${transfer.to} ${this.formatAmount(
            transfer.amount
          )}?`;
          if (!confirm(message)) return;

          this.commitSettlements([{ transfer, amount }]);
        },

        settleAll() {
          const payments = this.transfers
            .map((transfer) => {
              const amount = toMinor(transfer.amount);
              return Number.isSafeInteger(amount) && amount > 0
                ? { transfer, amount }
                : null;
            })
            .filter(Boolean);

          if (!payments.length) {
            toast.error('No settlement needed.');
            return;
          }

          const count = payments.length;
          if (!confirm(`Record ${count} settlement${count === 1 ? '' : 's'}?`)) return;

          this.commitSettlements(payments);
        },

        /* --------------------------- Settings ------------------------- */

        openPeople() {
          this.settingsBase = this.state.people.map((person) => ({
            id: person.id,
            name: person.name,
          }));
          this.settingsDraft = this.state.people.map((person) => ({ ...person }));
          this.settingsError = '';
          this.peopleAnnouncement = '';
          this.$nextTick(() => {
            const dialog = this.$refs.peopleDialog;
            dialog?.showModal();
            dialog?.focus();
          });
        },

        resetPeopleDraft() {
          this.settingsBase = [];
          this.settingsDraft = [];
          this.settingsError = '';
          this.peopleAnnouncement = '';
        },

        closePeople() {
          if (!this.applyDraftPeople()) return;
          this.resetPeopleDraft();
          this.$refs.peopleDialog?.close();
        },

        cancelPeople() {
          this.resetPeopleDraft();
          this.$refs.peopleDialog?.close();
        },

        openLedgers() {
          this.settingsLedgerStates = {};
          this.settingsLedgers = this.ledgers.map((ledger) => ({
            ...ledger,
            count: this.ledgerStateFor(ledger.key)?.transactions.length || 0,
          }));
          this.settingsLedgerKey = this.syncKey;
          this.ledgerError = '';
          this.$nextTick(() => {
            this.$refs.ledgerDialog?.showModal();
          });
        },

        resetLedgerDraft() {
          this.settingsLedgers = [];
          this.settingsLedgerStates = {};
          this.settingsLedgerKey = '';
          this.ledgerError = '';
        },

        closeLedgers() {
          if (!this.finishLedgers()) return;
          this.resetLedgerDraft();
          this.$refs.ledgerDialog?.close();
        },

        cancelLedgers() {
          this.resetLedgerDraft();
          this.$refs.ledgerDialog?.close();
        },

        // Resolve a ledger row to its data, including rows that were added in
        // this dialog and are not on disk yet. Returns null when the bucket is
        // missing or unreadable.
        ledgerStateFor(key) {
          if (!key) return null;
          const pending = this.settingsLedgerStates[key];
          if (pending) return pending;
          if (key === this.syncKey) return this.state;

          const stored = readStorageValue(ledgerStorageKey(key));
          if (!stored.found || stored.corrupt || !stored.value) return null;
          if (
            !Array.isArray(stored.value.people) ||
            !Array.isArray(stored.value.transactions)
          ) {
            return null;
          }

          const state = normalizeState(stored.value);
          if (!state.ledgerKey) state.ledgerKey = key;
          return state;
        },

        addDraftLedger(copyCurrent = false) {
          if (this.settingsLedgers.length >= MAX_LEDGERS) {
            this.ledgerError = `Limit: ${MAX_LEDGERS} ledgers.`;
            return;
          }

          let state;
          if (copyCurrent) {
            // Duplicate the selected radio, which may be another stored
            // ledger or a draft added in this dialog, not the open ledger.
            const source = this.ledgerStateFor(this.settingsLedgerKey);
            if (!source) {
              this.ledgerError = 'That ledger could not be read.';
              return;
            }
            state = cloneLedgerState(source, makeSyncKey());
          } else {
            state = createState();
            state.ledgerKey = makeSyncKey();
          }

          const key = state.ledgerKey;
          this.settingsLedgerStates = {
            ...this.settingsLedgerStates,
            [key]: state,
          };
          this.settingsLedgers = [
            ...this.settingsLedgers,
            { key, updatedAt: Date.now(), count: state.transactions.length },
          ];
          this.settingsLedgerKey = key;
          this.ledgerError = '';
        },

        removeDraftLedger(key) {
          const ledger = this.settingsLedgers.find((entry) => entry.key === key);
          if (!ledger) return;

          if (
            !confirm(
              `Delete ${this.ledgerId(key)} when you save? The shared copy stays until it expires.`
            )
          ) {
            return;
          }

          const index = this.settingsLedgers.findIndex(
            (entry) => entry.key === key
          );
          const states = { ...this.settingsLedgerStates };
          delete states[key];
          this.settingsLedgerStates = states;
          this.settingsLedgers = this.settingsLedgers.filter(
            (entry) => entry.key !== key
          );

          if (this.settingsLedgerKey === key) {
            this.settingsLedgerKey = this.fallbackLedgerKey();
          }
          this.ledgerError = '';

          this.$nextTick(() => {
            const radios = this.$refs.ledgerDialog?.querySelectorAll(
              'input[name="ledger"]'
            );
            if (radios?.length) {
              const target = radios[Math.min(Math.max(index, 0), radios.length - 1)];
              target?.focus();
            } else {
              this.$refs.ledgerAddBtn?.focus();
            }
          });
        },

        // Prefer the ledger that is still open; otherwise the most recently
        // updated row. Returns '' when the draft is empty.
        fallbackLedgerKey() {
          if (this.settingsLedgers.some((ledger) => ledger.key === this.syncKey)) {
            return this.syncKey;
          }
          const mostRecent = this.settingsLedgers
            .slice()
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
          return mostRecent?.key || '';
        },

        ledgerUrl(key) {
          if (!key) return '';
          const url = new URL(window.location.href);
          url.search = '';
          url.searchParams.set(SYNC_KEY_PARAM, key);
          return url.toString();
        },

        navigateToLedger(key) {
          const url = this.ledgerUrl(key);
          if (!url) return;
          window.location.assign(url);
        },

        finishLedgers() {
          const deletingCurrent = !this.settingsLedgers.some(
            (ledger) => ledger.key === this.syncKey
          );

          // Make sure the ledger we are leaving is on disk before touching the
          // index. Skip this when that ledger is being deleted.
          if (!deletingCurrent) this.persistLedger();

          if (!this.settingsLedgers.length) {
            const key = makeSyncKey();
            const state = createState();
            state.ledgerKey = key;
            writeLedger(key, state);
            this.settingsLedgers = [{ key, updatedAt: Date.now() }];
            this.settingsLedgerKey = key;
          }

          const finalKeys = new Set(this.settingsLedgers.map((ledger) => ledger.key));
          this.ledgers
            .filter((ledger) => !finalKeys.has(ledger.key))
            .forEach((ledger) => {
              removeStorageValue(ledgerStorageKey(ledger.key));
              removeStorageValue(`${ledgerStorageKey(ledger.key)}${CORRUPT_SUFFIX}`);
            });

          this.settingsLedgers.forEach((ledger) => {
            if (this.ledgers.some((entry) => entry.key === ledger.key)) return;
            const state =
              this.settingsLedgerStates[ledger.key] ||
              (() => {
                const fresh = createState();
                fresh.ledgerKey = ledger.key;
                return fresh;
              })();
            writeLedger(ledger.key, state);
          });

          let target = this.settingsLedgerKey;
          if (!this.settingsLedgers.some((ledger) => ledger.key === target)) {
            target = this.fallbackLedgerKey();
            this.settingsLedgerKey = target;
          }

          const keptActive = this.settingsLedgers.find(
            (ledger) => ledger.key === this.syncKey
          );
          if (keptActive && !deletingCurrent) keptActive.updatedAt = Date.now();

          this.ledgers = this.settingsLedgers.map(({ key, updatedAt }) => ({
            key,
            updatedAt,
          }));
          writeIndex(target, this.ledgers);

          if (target === this.syncKey && !deletingCurrent) return true;

          this.navigateToLedger(target);
          return false;
        },

        transactionUsage(personId) {
          return this.state.transactions.filter(
            (transaction) =>
              transaction.payerId === personId ||
              (transaction.shares[personId] || 0) > 0
          ).length;
        },

        usedMessage(person, usedBy) {
          return `${person.name} is used by ${usedBy} transaction${usedBy === 1 ? '' : 's'
            }. Edit ${usedBy === 1 ? 'it' : 'them'} first.`;
        },

        applyDraftPeople() {
          if (!sameRoster(this.state.people, this.settingsBase)) {
            this.settingsError = SETTINGS_CONFLICT;
            return false;
          }

          const names = this.settingsDraft.map((person) => cleanPersonName(person.name));
          if (names.some((name) => !name)) {
            this.settingsError = 'Every person needs a name.';
            return false;
          }
          if (new Set(names.map(nameKey)).size !== names.length) {
            this.settingsError = 'Names must be unique.';
            return false;
          }

          // A remote transaction can reference a person the draft removes even
          // when the roster itself did not change.
          const removed = this.state.people.filter(
            (person) => !this.settingsDraft.some((entry) => entry.id === person.id)
          );
          for (const person of removed) {
            const usedBy = this.transactionUsage(person.id);
            if (usedBy) {
              this.settingsError = this.usedMessage(person, usedBy);
              return false;
            }
          }

          const changed =
            this.state.people.length !== names.length ||
            this.state.people.some(
              (person, index) =>
                person.id !== this.settingsDraft[index].id || person.name !== names[index]
            );

          if (changed) {
            this.state.people = this.settingsDraft.map((person, index) => ({
              id: person.id,
              name: names[index],
            }));

            if (this.formOpen) {
              this.formPayerOptions.forEach((person) => {
                if (!(person.id in this.form.manual)) this.form.manual[person.id] = '0';
                if (!(person.id in this.form.include)) this.form.include[person.id] = false;
              });
            }

            this.touch();
          }

          this.settingsError = '';
          return true;
        },

        addDraftPerson() {
          if (this.settingsDraft.length >= MAX_PEOPLE) {
            this.settingsError = `Limit: ${MAX_PEOPLE} people.`;
            return;
          }

          this.settingsDraft.push({
            id: newPersonId(this.settingsDraft.map((person) => person.id)),
            name: '',
          });
          this.settingsError = '';
          this.$nextTick(() => {
            const inputs = this.$refs.peopleDialog?.querySelectorAll(
              'input[aria-label="Person name"]'
            );
            inputs?.[inputs.length - 1]?.focus();
          });
        },

        onPersonEnter(event, person, index) {
          if (event.isComposing || event.keyCode === 229) return;
          event.preventDefault();

          if (person.name.trim()) {
            this.addDraftPerson();
            return;
          }

          if (index === this.settingsDraft.length - 1) {
            this.settingsDraft = this.settingsDraft.filter((entry) => entry.id !== person.id);
          }
          this.settingsError = '';
          this.$refs.peopleSaveBtn?.focus();
        },

        movePerson(index, delta, direction) {
          const next = index + delta;
          if (next < 0 || next >= this.settingsDraft.length) return;

          const [person] = this.settingsDraft.splice(index, 1);
          this.settingsDraft.splice(next, 0, person);
          this.settingsError = '';
          const label = person.name.trim() || 'Person';
          this.peopleAnnouncement = `${label} moved to position ${next + 1} of ${this.settingsDraft.length}.`;

          this.$nextTick(() => {
            const buttons = Array.from(
              this.$refs.peopleDialog?.querySelectorAll('[data-move-id]') || []
            );
            buttons
              .find(
                (button) =>
                  button.dataset.moveId === person.id &&
                  button.dataset.moveDir === direction
              )
              ?.focus();
          });
        },

        removeDraftPerson(person) {
          const usedBy = this.transactionUsage(person.id);
          if (usedBy) {
            this.settingsError = this.usedMessage(person, usedBy);
            return;
          }

          const index = this.settingsDraft.findIndex(
            (entry) => entry.id === person.id
          );
          this.settingsDraft = this.settingsDraft.filter(
            (entry) => entry.id !== person.id
          );
          this.settingsError = '';

          this.$nextTick(() => {
            const inputs = this.$refs.peopleDialog?.querySelectorAll(
              'input[aria-label="Person name"]'
            );
            if (inputs?.length) {
              const target = inputs[Math.min(Math.max(index, 0), inputs.length - 1)];
              target?.focus();
              target?.select?.();
            } else {
              this.$refs.peopleAddBtn?.focus();
            }
          });
        },

        /* ---------------------------- Output -------------------------- */

        async copySettlement() {
          if (!this.transfers.length) {
            toast.error('No settlement needed.');
            return;
          }

          let summary = 'SETTLEMENT\r\n===';
          this.transfers.forEach((transfer) => {
            summary += `\r\n${transfer.from} -> ${transfer.to}: ${this.formatAmount(
              transfer.amount
            )}`;
          });

          summary += '\r\n\r\nDETAILS\r\n===';
          this.balanceRows.forEach((row) => {
            if (row.balance === 0) return;
            summary += `\r\n${row.name}`;
            if (row.paid > 0) {
              summary += `\r\n- Debit: ${this.formatAmount(row.paid)}`;
            }
            if (row.spent > 0) {
              summary += `\r\n- Credit: ${this.formatAmount(row.spent)}`;
            }
            summary += `\r\n- Balance: ${this.formatAmount(row.balance)}`;
          });

          const copied = await copyToClipboard(summary);
          copied ? toast.success('Summary copied.') : toast.error('Clipboard unavailable.');
        },

        /* --------------------------- Formatting ----------------------- */

        formatAmount(value) {
          return formatAmount(value, this.roundWhole);
        },

        formatMinor(cents) {
          return this.formatAmount(fromMinor(cents));
        },

        shareCell(transaction, personId) {
          const cents = Number(transaction.shares?.[personId] || 0);
          if (transaction.payerId !== personId && cents <= 0) return '';
          return this.formatMinor(cents);
        },

        formatDate(iso) {
          const date = new Date(iso);
          return Number.isNaN(date.getTime()) ? '' : formatTimestamp(date);
        },
      };
    });
  });
})();
