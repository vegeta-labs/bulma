# Goten fixtures

Made by Goten's own code, not written by hand, so the read-back and the roster export are tested against what Goten really
reads and writes. Made with Goten's development code of 2026-11-10.

- `roster.csv`: Bulma's D4 `rosterExport` output (before the D5 columns). Goten `importCommitments` takes it with no error and reports `refund_only` as an
  ignored column.
- `bank.csv`: a statement in Goten's bank statement columns: an ID'd line, two identical lines with no ID, money out, an unknown reference,
  a formula-looking payer.
- `ledger.csv`: Goten `ledgerCsv` after importing the two files above, with both identical lines confirmed to one person by
  hand and one person marked withdrawn.

To make them again, copy `generate.txt` to an empty folder as `gen.test.ts`, replace `BULMA_CHECKOUT/` and `GOTEN_CHECKOUT/` in its
imports with the absolute paths of the two checkouts, and run from the Goten checkout:
`OUT=<folder> node_modules/.bin/vitest run --root <folder>`.

D5 (decision J, Goten 0.9):

- `roster-d5.csv`: Bulma's `rosterExport` output with the D5 columns (own fee terms, carry, `refunded`, `refund_only`
  withdrawn / closed). Goten 0.9 `importCommitments` takes it with no error and no ignored column, reading each person's own
  terms. Made with Goten's M7 code (`m7-decision-j`, commit `1c4b232`, 2026-11-26) by `generate-d5.txt`, the same way as above;
  made again against Goten main once M7 merges (D5 chunk 7). `roster.csv`, `bank.csv` and `ledger.csv` stay the D4 fixtures.
- `allocation-handoff-v1.vectors.json` (+ `.md`): Goten's shared hand-off vectors, copied unchanged from Goten main `3c03a6e`
  (`docs/formats/`); the test checks the file's SHA-256. A new format version needs a new file and a new hash.
- `allocation-handoff-v1.md`: the format text itself, copied unchanged from Goten main `9d29d56` (SHA-256
  `ff462605…`; since M7 it says when each exclusion code applies; since 2026-12-12 §2.2 says everyone in a request needs a
  name, as Bulma already writes), for the oracle's author, who reads it instead of any code.

Decision K (D5 chunk 7): Goten's engine itself is in `vendor/goten/` as the package `@vegeta/deal-calc`, so the tests now also
run Goten's code directly: its request check on every request Bulma writes, its CSV reader on the roster export
(`d4import.test.ts` TC-IO-10), and the whole engine on a request (`src/testing/gotenEngine.ts`). `roster-d5.csv` was read by
Goten main through the package with the same result as with M7's code.
