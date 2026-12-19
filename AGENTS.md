# Spill

## Project Overview

Spill is a small browser-based bill splitter with two pages:

- `/` divides item costs between people, allocates the difference between the item subtotal and the paid total as a proportional fee, and can send the result to settlement.
- `/settle/` keeps a local ledger of transactions, shows each person's balance, and produces the smallest practical set of settlement transfers.

## Development

This is a zero-build project. There is no npm package, bundler, or TypeScript setup. Browser logic tests run directly with Node:

```bash
node tests/spill.test.js
```

The receipt-scanning function has its own tests, which need the Python dependencies and no API key (the OpenAI client is stubbed):

```bash
python -m venv C:\Users\HomePC\Envs\spill
C:\Users\HomePC\Envs\spill\Scripts\python.exe -m pip install -r requirements.txt
C:\Users\HomePC\Envs\spill\Scripts\python.exe -m unittest discover -s tests -p "test*.py"
```

Run the static site locally with:

```bash
python -m http.server
```

Receipt scanning requires the Vercel function, Python dependencies, an `OPENAI_API_KEY` environment variable, and a `HOST` environment variable for origin checks. Requests fail closed when `HOST` is missing. `RECEIPT_MODEL` optionally overrides the vision model (defaults to a cheap vision tier). Use Vercel CLI for local API testing:

```bash
python -m pip install -r requirements.txt
vercel dev
```

The deployed site is hosted on Vercel. `vercel.json` configures `api/upload.py` with a 60-second maximum duration. The settle page is a static directory index at `settle/index.html`.

## Structure

- `index.html` — split page markup and Alpine.js bindings: Input card and Result
- `site.js` — split page logic; imports the shared core, exports the `spill` namespace for Node tests, and returns before DOM setup outside a browser
- `shared.js` — zero-build shared helpers: shared limits and storage keys, guarded localStorage reads/writes, money parsing/allocation, formatting, timestamps, settlement solver, and browser toast/clipboard utilities. Exposed as `window.SpillCore` in browsers and `module.exports` in Node.
- `settle/index.html` — settle page markup and Alpine.js bindings
- `settle/ledger.js` — pure/idempotent settle ledger domain: ids, shares, ledger math, handoff, state validation/canonicalization, per-ledger storage, and sync ordering
- `settle/sync.js` — PubSub constants, key handling, host selection, and sync client creation
- `settle/site.js` — settle Alpine component and UI orchestration; imports the ledger and sync modules
- `settle/settle.css` — settle-page components layered on the shared tokens in `site.css`
- `tests/spill.test.js` — Node checks for split parsing/calculation, settlement solver, settle ledger math and split modes, handoff validation, remote snapshot validation, storage/snapshot rejection of invalid states, revision ordering, and snapshot receive/rejection/conflicts
- `tests/test.py` - stdlib `unittest` checks for the receipt function: origin/HOST guards, request guards (key, boundary, length, oversized body, missing file), image format/size limits, downscaling, receipt validation and the stubbed OpenAI success path
- `site.css` — tokens and components, grouped as: tokens, base, layout, fields, buttons, chips/item rows, tables, responsive
- `api/upload.py` — Vercel Python function that resizes/grayscales an uploaded receipt, sends it to a vision model with a 30-second timeout, and returns extracted JSON. Requires `HOST`; requests fail closed when it is missing and only same-origin browsers are accepted.
- `requirements.txt` — pinned Python dependencies for receipt scanning

Both pages load Alpine.js, Alpine Persist, and Bootstrap CSS from CDN URLs. The settle page also loads the PubSub SDK. The settle script order is `shared.js`, `ledger.js`, `sync.js`, then `site.js`. Toasts are native app markup/CSS: one stack per page is promoted to a manual popover so it stays in the top layer above dialogs.

## Organization

- `index.html` — markup and Alpine bindings only; no business logic.
- `site.js` — section order: Shared core, Settings, Text parsing, Bill calculation, Share helpers, URL state, Exports, Alpine component.
- `settle/index.html` — balances, settlement, transaction list, add/edit transaction dialog, People and Ledgers dialogs.
- `settle/ledger.js` — Names and ids, Shares, Ledger, Handoff, Remote validation, State, Sync ordering, Storage.
- `settle/sync.js` — Sync constants, key/url helpers, host selection, client creation.
- `settle/site.js` — Shared/Ledger/Sync imports, setup, Alpine component.
- `shared.js` — Money, Settlement, Formatting, Browser UI helpers.
- `site.css` — shared design tokens and components.
- `settle/settle.css` — settle-only layout, split-mode, manual-input, and dialog styles.
- `api/upload.py` — Vercel handler; secrets and external calls stay server-side.
- `tests/spill.test.js` — Node-only tests; never loaded by either page.

Root state model:

- Source state: `totalPaid`, `itemText`, `nameText`, `shares`, `bill`, `scanning`, `roundWhole`.
- Derived getters: `parsedItems`, `people`, `sortedPeople`, `assignmentItems`, `chipRows`, `warning`.
- Cached computed: `bill`.
- Persisted: `spill:roundWhole` only.

Root component methods to keep consistent when editing: `recalculate()`, `scheduleUrlSync()`, `cycleShare()`, `shareEveryone()`, `normalizeNames()`, `sendToSettle()`, `copyBillSummary()`, `exactAmount()`, `formatAmount()`, `formatFee()`. Pure helpers exported as `spill`: `parseNumber`, `parseItems`, `parseNames`, `sanitizeName`, `clampShare`, `toMinor`, `fromMinor`, `roundAmount`, `formatAmount`, `calculateBill`, `parseShares`, `encodeShares`, `settleBalances`, `settleGreedy`, `EXACT_LIMIT`.

Each settle ledger is persisted under `spill:settle:ledger:<key>`. The index under `spill:settle:index` stores `{ active, ledgers: [{ key, updatedAt }] }`; display rounding shares `spill:roundWhole` with the split page.

```js
{
  rev,           // monotonic ledger revision; bumped on every local edit
  ledgerKey,     // ledger id / PubSub channel
  people: [{ id, name }],
  transactions: [{
    id,
    name,
    payerId,
    amount,      // integer minor units
    mode,        // 'equal' | 'manual'
    shares,      // { [personId]: integer minor units }; zero shares omitted
    createdAt,
  }],
}
```

- Up to 10 ledgers per device, identified by the first 6 chars of their key in uppercase (`AB12CD`). Extend the prefix only if two local keys collide. The full key stays in the URL and storage.
- Ledger rows keep insertion order. `updatedAt` is used only for the delete-active fallback, never to sort the list.
- A new ledger generates a 30-char key. Page visits and reloads reuse the active ledger; only the add buttons or the first-ever empty device create a key.
- Ledger changes in the Ledgers dialog are a draft: `Add new` and `Duplicate selected` append a row. Duplicate clones the selected ledger's people and transactions into the new key; the source stays untouched, so the two ledgers branch from that point. `×` removes a row, and the selected radio opens on `Save`. Deletions remove local buckets and index entries on `Save`; the shared copy remains on the sync server until its cache TTL expires. The People dialog holds the roster draft independently.
- Legacy single-ledger storage keys (`spill:settle`, `spill:settle:syncKey`) are ignored; migrations were removed.
- New ledgers start with no people; add them in the People dialog. At least two people are needed before transactions can be added.
- Derived: `balanceRows`, `transfers`, `sortedTransactions`, form preview and validation getters.
- Root `spill:bills` is not read, written, or migrated.

## Architecture Decisions

- Keep the zero-build architecture. Bootstrap CSS is used for form/layout primitives; Bootstrap JS, Pica, Notyf, and the browser test runner were removed. Toasts use a native `role="status"` stack promoted to a manual popover, so feedback floats above page content and open dialogs; the transaction form, People, and Ledgers use native `<dialog>` elements.
- Guard `$persist` before Alpine boots: `clearInvalidStoredJson()` validates `spill:roundWhole` and removes invalid values so `$persist` falls back to defaults instead of throwing. Ledger state and index use `readStorageValue()`; invalid stored values are ignored (fresh ledger / empty index) with no backup or salvage.
- Keep a pure core plus stateful Alpine shells. `shared.js`, root `site.js`, `settle/ledger.js`, and `settle/sync.js` export their helpers for Node and browser use; `settle/site.js` is the browser component layer. Keep the load order `shared.js → ledger.js → sync.js → site.js`.
- Calculate money in integer minor units (`MINOR_DECIMALS = 2`, `MINOR_UNIT = 100`). Use largest-remainder allocation so item shares, transaction shares, and person totals sum exactly to their targets. Do not introduce major-unit float calculations.
- Accept display-level rounding differences on the split result: independently rounded item-price cells may not sum to the displayed subtotal, and rounded totals may not exactly reconstruct `feePercent`. Per-portion allocation and settlement must stay exact.
- Settlement first matches exact opposites (`+9` / `-9`), then finds minimum transfers by maximizing zero-sum groups for up to 12 remaining nonzero balances. Larger remainders use the largest-first greedy fallback.
- Use compact split-page URL params `t`, `i`, `p`, and `a`. Newly generated links must stay compatible; legacy `total`/`items` links are intentionally unsupported.
- The split → settle handoff is a one-time URL payload, not a POST and not shared storage: `from=split`, `t` (total minor units), `p` (`|`-separated names), `a` (`|`-separated per-person totals, aligned with `p`). The settle page validates it, stages unknown names in the open form (they join the roster only when the prefilled manual transaction is saved; a fresh ledger starts empty, so the bill's names populate the roster at that point; a new name left at zero that is not the payer is dropped on save), opens a prefilled manual transaction, then cleans the query string with `history.replaceState`. The form opens immediately with Save disabled and labelled `Syncing...`; the first sync snapshot (or the 5-second readiness timeout) finalizes the roster and unlocks it, preserving the payer, label, mode, and manual values by person name. Handoffs and the settle roster are capped at 25 people by the shared `MAX_SETTLE_PEOPLE`; the provisional form opens before sync, and the combined-roster check runs after sync, cancelling the handoff with `Limit: 25 people. Delete one, then try again.` if adding the bill's new names would exceed it; cancelling the provisional form drops the handoff params so it does not reopen. The split page does not know about ledgers; the settle page resolves the active ledger and appends its key to the URL.
- Optional live sync uses the same PubSub SDK and host as BOTC: `wss://pubsub.h.kvn.pt`, app key `spill`, and the channel key from `?k=`, giving `spill:<k>`. The settle page keeps up to 10 ledgers per device. Each ledger has a generated 30-char key used both as its local bucket (`spill:settle:ledger:<key>`) and its PubSub channel. The index stores the ledger list and active key. On load, a `?k=` key wins; otherwise the active key is used; otherwise a new key is generated. A known key loads its bucket; an unknown key is added when under the cap, otherwise the join is refused and the active ledger loads. The Ledgers dialog lists known ledgers; selecting a radio and pressing `Save` opens that ledger with `?k=`. `Add new` and `Duplicate selected` sit at the bottom; `×` stages a deletion; `Cancel` discards both. A duplicate gets a new key and a snapshot of the selected ledger's people/transactions; duplicating does not revoke the old link. Ledger rows are shown in insertion order, identified by the first 6 chars of their key in uppercase, extended only on collision. Page visits never generate a key; only an add button or first-ever use does. Each row has `Share` left of `×`; it copies that ledger's full-key URL.
  The active ledger syncs the whole state (`rev`, `ledgerKey`, `people`, `transactions`) as a full snapshot. Incoming snapshots are validated and normalized; higher `rev` wins, while equal revisions compare the exact stored snapshot, including array order, so even a reordered roster converges. State validation and normalization are one function (`normalizeState`): it returns a fresh canonical state or `null`. An invalid snapshot is ignored without adopting it, bumping the local revision, or republishing: malformed shape, more than 25 people, an unknown payer, duplicate person ids or names, duplicate transaction ids, shares that do not sum to the amount, legacy/unknown modes, missing ids/names/dates, or out-of-range revisions. Trusted devices keep publishing valid states; new edits later replace an invalid remote cache naturally. A conflict winner gets a bumped `rev` and is republished. Revisions above `MAX_REV` (1,000,000) are invalid and rejected. The SDK's own publish timer is disabled (`pubFrequency`); its sub poll is 60 seconds (`subFrequency`), which only resyncs a missed broadcast. Publishing is explicit and starts only after the first snapshot or a 5-second readiness timeout, with the split handoff applied after that read. Committed edits (save, delete, rename, or settlement) bump `rev` and publish; form drafts stay local. If local is newer than an incoming snapshot, local republishes it. The server cache TTL (24 hours by default) resets only on publish, not on reads, so an untouched ledger eventually expires from the server even while a tab stays open. Remote snapshots from another `ledgerKey` are ignored. The active key is written to the URL before the PubSub client is created. Keys are shared secrets, not authentication. On `localhost`, `127.0.0.1`, or `0.0.0.0` the page connects to `ws://localhost:8075` instead, because the deployed host rejects local origins with a 403; run the PubSub project's `node server.js` for local sync.
- `parseNumber()` takes the first amount-looking whitespace-separated token, so `6 000` reads as `6` while `Rp 73.150` reads as `73150`. Item lines and the total use the same rule.
- Transaction split modes:
  - `equal` (`Equal`) — the amount is shared evenly across the checked people. Everyone in the form is checked by default; unchecking excludes that person, including the payer, so the payer's own share is optional and is never a debt.
  - `manual` — one per-person share including the payer; shares must add up exactly to the amount.
- Balances: `paid` (shown as `Debit`) is the sum of transaction amounts a person paid; `spent` (shown as `Credit`) is the sum of their own shares across all transactions, including settlements received; `balance = paid - spent`. The payer's own share cancels out, so this matches the earlier credit/debt math.
- Participant names are free text (trimmed, collapsed spaces, max 24 chars, case-insensitive uniqueness, display case preserved). Transactions store participant IDs so renames cascade. A participant referenced as a payer or with a non-zero share cannot be removed.
- Older root data under `spill:bills` is deliberately left untouched and unreachable after the settlement move. No migration.
- Tests cover pure parsing, splitting, rounding, share links, settlement, split modes, ledger math, handoff validation, strict state validation/normalization, revision handling, sync ordering, index normalization, and short ledger IDs. Browser/Alpine behavior still requires manual verification.

## Core Behavior

### Split page

- One Input card holds three fields: **People**, **Item prices**, and **Total**, plus a yellow scan button at the top right and the `Whole numbers` switch at the bottom. On touch pointers it is a `Scan receipt` split button with a caret menu holding `Gallery`; on fine pointers the caret is hidden and only `Scan receipt` shows, because desktop browsers ignore `capture`. Inputs use the default sans-serif font; the price field grows with its content, never scrolls vertically, and scrolls sideways instead of wrapping. Placeholders are `JANE JOHN`, two prices, and `55000`.
- Input and Result are always-expanded cards.
- Per-field guidance stays out of paragraphs under the fields.
- Prices are entered or pasted into one field; each line becomes at most one item, using its first standalone amount. Later numbers on the same line, such as quantities or package sizes, are ignored. Lines may carry a name, as `Name 30.000` or `30.000 - Name`; the name stays visible in the field but is not used in calculations.
- Amounts accept loose input: currency symbols separated by whitespace, thousands separators (`.`, `,`), and decimal commas. If both separators appear, the rightmost is decimal. A single separator followed by three digits is thousands, so `6.000`, `6,000`, `6.000,00`, and `6,000.00` all become `6000`. Spaces split tokens, so `6 000` reads as `6`. A malformed amount such as `6x0j00` is skipped with a warning.
- People is a single-line field; only whitespace separates names, every other symbol is dropped and names keep letters only, so they are uppercased, deduplicated, and displayed space-separated on blur in entry order; item chips and result columns sort them alphabetically. Entry is trimmed to the first 25 names, matching the settle roster cap. They are not persisted and come from input or a share link only.
- The Item prices field is split 1:2: the price textarea on the left and the untitled chip rows on the right, the latter shown once there are both prices and names. Skipped and blank lines keep an empty chip row so the rows stay aligned with the text. There is no bulk reset, only a per-row `All` chip; the chip rows scroll sideways together as one strip.
- An item with no name selected is shared by everyone in the roster.
- Tapping a selected name cycles ×1 → ×2 → off so an item can split unevenly: `A×2 + B×1` gives A two thirds of that item.
- Missing prices or names are an empty state, not an error; only an invalid total (non-empty, unparseable, or `<= 0`) errors, shown directly under the Total field.
- The Result table has `No`, `Price`, `W. fee (X%)`, then one column per person; its footer starts with `Total` and shows the subtotal, the total with fee, and each person's total. `No`, `Bill`, `From`, and `To` are left-aligned; `Price` and the amounts are right-aligned.
- The fee is `(paid total - item subtotal) / item subtotal` and is distributed proportionally across items and people. An empty total means no fee. `calculateBill()` owns this pure calculation; it accepts `{ total, items, people, shares, roundWhole }` and returns `{ bill, error }`. The split stays exact; `roundWhole` only affects display.
- The `Whole numbers` switch (`roundWhole`) at the bottom of the Input card toggles between whole numbers and two decimal places for display only and shares its setting with the settle page. Calculations, URL state, and the handoff keep exact minor units; each displayed cell rounds independently (within 0.5 of exact).
- The bill is encoded in URL query parameters so the split page can restore state from the URL: `t` (total amount), `i` (item prices, newline-separated, written as `|`), `p` (roster, `|`-separated), and `a` (per item, comma-separated `NAME` or `NAME+weight` tokens, items separated by `|`). New links are no longer offered; existing links remain readable.
- Scanning a receipt fills the total and the price list as `amount - name` lines and clears assignments; it never touches the people field. `Scan receipt` opens the rear camera where `capture` is honored; `Gallery` (behind the caret on touch pointers) opens the photo picker. The model preserves printed separators and `parseNumber()` normalizes them in the browser. A payload without a positive total and at least one positive item is treated as a failed scan and leaves the existing fields untouched. The scan button is disabled during the request; it reads `Scanning...` until it finishes or fails.
- `Go to Settle` sits in the page header at the top right and is a static link to `/settle/`. The Result card's `Send to Settle` button opens the handoff in the same tab with the exact `bill.total` and each person's `bill.totals` in minor units; if the handoff is not applicable (no complete bill, fewer than two people, or too many people) it shows an error toast and does not navigate. With no explicit total, the bill subtotal is used. The header `Go to Settle` link opens settlement without a bill. A muted subtitle under the title reads `Split amounts in seconds.`

### Settle page

- Layout top to bottom: balances card, settlement card, transactions card. A muted subtitle under the title reads `Track payments, settle later.` The Transactions header has a yellow `Add new` button shown when a transaction can be added. `Add new` and clicking a row open a centered modal native `<dialog>`, wider than the People and Ledgers dialogs, with the same fields and footer actions. The settle page uses normal document scrolling, matching Split, so mobile pull-to-refresh works; there is no fixed-height app shell or floating bottom UI.
- The balances table is transposed: people are columns and the rows are `Debit`, `Credit`, `Balance`, shown with two decimals, or whole numbers when `Whole numbers` is on. `Debit` is what the person paid out; `Credit` is their share plus settlements received. The `Whole numbers` switch sits at the bottom of the Balances card, applies immediately, and shares its `spill:roundWhole` setting with the split page. Positive balance cells use a soft green background with ink text, negative cells soft red with ink text, and zero stays plain white. The separate settlement card is always visible below it; `Copy summary` copies a `BALANCES` list of non-zero person balances followed by the `SETTLEMENT` transfers. Each transfer row has a right-aligned `Settle` button that asks for confirmation and then records a `(Settlement)` transaction: payer is the transfer's `From`, and the full amount is attributed to the `To` share, so the balances offset. `Settle all` sits left of `Copy summary` and records every listed transfer after one confirmation.
- Transactions are listed newest first with the fallback date under the label. A yellow divider marks the first row of each timestamp group after which every balance returned to zero; same-timestamp batches stay together, and zero-net transactions in an already-settled ledger add nothing. The table has `Label`, `Total`, one column per person, and actions. Payer cells carry a `P` badge; non-payer zero shares stay blank. Clicking a row opens it in the add/edit dialog; the actions column has a `×` delete button that confirms first. There is no hard transaction limit; above 300 transactions a persistent warning notes that large ledgers can be slow and use more sync data.
- The add/edit form asks for amount, who paid, an optional label, and a split mode (`Equal`, `Manual`). It defaults to `Equal`. A blank label becomes `Bill`; the created date is always shown under the label and is not editable.
- `Equal` lists everyone in roster order with a checkbox, unchecked by default, and a live per-person amount; checking someone includes them in the even split, and unchecking shows `0` in their amount cell. A small grey `Select all` row with a tri-state checkbox leads the list: all checked or partially checked clears everyone, fully unchecked selects everyone. Save stays disabled when nobody is checked. `Manual` shows editable rows for everyone, starting at `0`; save stays disabled while the rows do not sum to the amount. Each row has a compact action before the amount input: `Fill` when the share is zero and a positive remainder exists, otherwise `Clear` when the share is nonzero to reset it to `0`. Saving a new or edited transaction shows a success toast; editing one that was deleted elsewhere aborts with an error toast.
- Every dialog form has one red error slot (`help help-warn form-error`) immediately above its action row. The transaction form shows an invalid amount, save error, or manual under/over there; People and Ledgers show roster and ledger errors in the same place.
- A split-bill handoff opens the form prefilled with the bill total and per-person totals, mode `manual`, payer unset. Save stays disabled and reads `Syncing...` until the first sync snapshot (or timeout) finalizes the roster; edits made meanwhile are kept. The user only picks who paid and saves.
- `People` opens a native dialog to rename, add, or remove participants. Edits stay in a draft and are applied by `Save`; `Cancel`, Escape, or a backdrop click discards them. Invalid or duplicate names block `Save` and show an error. If the roster changed on another device since the dialog opened, `Save` is blocked with `People changed elsewhere. Cancel and reopen.` Renames cascade through IDs. Removing a referenced participant is blocked with an explanatory message. The roster can be emptied; at least two people are needed before transactions can be added.
- `Ledgers` opens a native dialog. It explains that each ledger has its own people and transactions, and that `Share` opens it across devices while duplicate branches off. Rows list known ledgers in insertion order: a radio for the active ledger, its uppercase 6-char ID, `(N transactions)`, `Share`, and `×`. `Add new` and `Duplicate selected` sit at the bottom. A duplicate is a snapshot branch of the selected radio, including an unsaved draft row: same people and transactions under a new key, with the source unchanged; each row's `(N transactions)` matches that ledger's stored or draft data. Up to 10 ledgers per device; either add button and unknown joins are blocked at the cap. Ledger changes are applied by `Save`; `Cancel` discards them. `Save` opens the selected ledger (reload with its key) and deletes removed ledgers locally; if the active ledger was removed and none is selected, the most recently used remaining one opens, or a new ledger is created. The remote copy of a deleted ledger remains until its cache TTL. `Share` copies that row's full-key URL and shows a toast above the dialog.
- Balances show `No settlement needed.` when every balance is zero.
- `People` and `Ledgers` sit in the Balances header. The full key stays in the URL; the Ledgers dialog shows only uppercase 6-char IDs. Anyone with a ledger link can read or change that ledger; changes sync as full-state snapshots, with the higher `rev` winning.
- Persisted state is limited to `spill:settle:index`, `spill:settle:ledger:<key>` per known ledger, and the shared `spill:roundWhole` display setting. No other split-page state is shared.

## Change Guidelines

- Keep the zero-build architecture and existing CDN dependencies unless a change genuinely requires new tooling. Do not reintroduce Bootstrap JS or Pica.
- Keep all user-visible calculations consistent with `shared.js`: `parseNumber()`, `toMinor()`/`fromMinor()`, `distributeUnits()`, and `formatAmount()`. Do not add money calculations in floating-point major units.
- Keep shared money and settlement logic in `shared.js`; do not fork it into a page script.
- Keep `MAX_SETTLE_PEOPLE` in `shared.js`; both pages enforce the same 25-person limit.
- Preserve newly generated share links when changing input or URL state handling. Legacy `total`/`items` links are intentionally unsupported.
- Preserve the `from=split&t=…&p=…&a=…` handoff contract and validate it as untrusted input.
- Publish only the persisted settle state through PubSub; never sync form drafts or People/Ledgers dialog drafts. Validate and normalize remote snapshots with `normalizeState` before comparing them by `rev`, and never publish before the first snapshot has been read. Treat sync keys as shared secrets, not authentication.
- Treat transport/reconnect delivery as PubSub SDK responsibility; spill only calls `getData`/`setData`/`pub`. Do not add pending-publish queues, connection flags, reconnect timers, or heal republishes in the app.
- Validate and canonicalize state in one strict `normalizeState()`; no legacy migration, backup, salvage, or index rebuild. Invalid stored state starts fresh; invalid remote snapshots are ignored until a valid publish replaces them.
- `init()` writes the active key to `?k=` before constructing the PubSub client; `settle/sync.js` does not temporarily mutate the URL.
- Treat transaction IDs and participant IDs as stable. Rename display names only; never key stored transactions by name. New participant IDs are `p_` plus four base36 chars, collision-checked against the saved, staged, and draft roster; transaction IDs stay longer because there is no transaction cap.
- Bump the settle ledger `rev` on every committed user mutation and on an equal-revision conflict winner. Never bump it on normal receive, normalization, or render, or the LWW merge will loop. Revisions above `MAX_REV` are rejected by `normalizeState`; do not let a corrupt or hostile counter win forever.
- Keep ledger storage keyed by the full sync key in `spill:settle:ledger:<key>`. Never store more than one ledger in a bucket or use the active key as the only copy. Enforce the 10-ledger cap on `Add new` / `Duplicate selected` and unknown joins.
- Show only the first 6 chars in the UI. Use the full key for storage, URLs, and PubSub; extend the display prefix only on collision.
- Keep cheap derivations as getters and expensive values (`bill`) cached; do not reintroduce parallel mutable state.
- Treat receipt OCR output as untrusted: validate the response before using it and never expose `OPENAI_API_KEY` to the browser.
- Do not treat `Origin`/`Referer` checks as authentication. Rate limiting belongs in Vercel WAF or another server-side control.
- Do not commit secrets, uploaded receipt data, `.vercel` contents, or local environment files.
- Keep both pages mobile-friendly; this app is commonly used while people are sharing a bill. Keep `minimum-scale=1` in the viewport meta: pinch zoom-in stays enabled, while zooming below 100% only exposes empty canvas beside the layout.
- Keep the UI monochrome except the mild-yellow accent used by accent buttons and the Result footer totals, plus the soft green/red balance-cell backgrounds; reuse the tokens/components in `site.css` and `settle.css` instead of introducing new colors or fonts.
- Verify calculation changes with representative cases including shared items, fees, rounding, invalid input, both split modes, handoffs, and multiple transactions.

## Verification

For calculation or settlement changes, run the suite:

```bash
node tests/spill.test.js
```

For frontend changes, open both pages and check bill calculation, empty states, URL state restoration, copy actions, rounding, the Result `Send to Settle` handoff, add/edit/delete transactions, both split modes, People rename/remove guards, persistence after reload, and settlement copying. For sync changes, open two tabs with the same `?k=` link and check that adding, editing, deleting, and renaming propagate both ways, while a tab without `k` stays local. Both pages must stay free of horizontal overflow at mobile widths (test ~390 px); the split price field grows vertically with its content and scrolls sideways instead of wrapping.

For receipt scanning changes, run `vercel dev`, set `OPENAI_API_KEY` in the local environment, and test a representative receipt without logging or committing the image or API key. A scanned receipt should fill the total, produce `amount - name` lines, clear assignments, leave the people field untouched, and let `parseNumber()` normalize `2.000`-style amounts to `2000`.
