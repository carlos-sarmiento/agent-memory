# OpenClaw port ledger

Upstream revision: `7e46e5a923d4500eab540c152163c09d9980b432`.
Source checkout: `/home/user/src/openclaw`.

`vendor-manifest.json` records each imported source path, its original SHA-256,
its destination hash, and the literal import changes. `pnpm verify:vendor`
rejects undocumented edits to imported code. Preserve the OpenClaw MIT notice
in the published core package as well as this repository.

## Search primitives

Hybrid ranking, BM25 conversion, MMR, tokenization, temporal decay, importance,
and project annotation helpers are copied from upstream. Import paths replace
OpenClaw SDK barrels with copied pure helper modules and structural types.
The effective service search configuration will explicitly enable MMR and decay;
the helpers retain upstream's disabled defaults for compatibility.

Hybrid, MMR, and temporal-decay assertions are unchanged. The temporal-decay
suite's database-owning OpenClaw test harness is replaced with a temporary-folder
helper because those tests consume only `createTempWorkspace`. It retains
per-suite cleanup. No behavioral assertions were removed.

## Canonical storage

`storage/` is a new service adapter, not a rewritten dreaming algorithm. It
provides durable Markdown transactions, idempotency receipts, immutable read
generations, and a per-repository writer lease. `proper-lockfile` provides the
cross-process lease; filesystem transactions use Node's fsync/rename operations.
A lost lease poisons the store rather than permitting additional writes.

Tests use synthetic notes and keyed-state records. Crash tests kill an actual
Node child at the prepared journal boundary and after each installed postimage.
They wait for the dead writer's observed lease timestamp to expire before
opening the recovery process. Filesystem timestamp rounding is included in that
wait; a fixed 2.2-second delay was insufficient on this filesystem.

## Remaining extraction

The implementation plan's complete source inventory remains authoritative.
Dream phases, promotion, provenance, session ingestion, chunking, and their host
adapters and tests still need extraction. Passing the search suites alone does
not satisfy the full port gate.
