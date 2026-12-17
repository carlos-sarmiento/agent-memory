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

## Extraction inventory

`vendor-manifest.json` records the selected source scope: each imported file
with its upstream path and source and port hashes.
Search, dreaming phases, promotion, provenance, session ingestion, and controller
adapters are imported. The complete phase and REM fixture adaptations are
recorded below; live provider evidence remains a separate gate.

## Chunking and note boundary

`import-chunking.mjs` extracts exact declarations from the pinned host module
using the TypeScript AST. Six upstream assertions cover curated splitting,
physical line mapping, and long-line chunking without changed expectations.
Copied embedding-input and UTF-16 helpers preserve input construction. The
search importer now merges its manifest records so rerunning it retains later
extractions.

The service note adapter adds caller attribution, search-only tags, revision
checks, receipts and sidecars while retaining plain curated Markdown. Legacy
sources remain untrusted. Invalid ordinary UTF-8 files and symbolic links are
excluded with diagnostics; invalid durable state still fails startup.

The synthetic API race test forces 100 concurrent stale-revision appends with
explicit retries. Removing the note revision guard makes its conflict assertion
fail. The guard is restored before the passing validation run. Client tests
exercise bounded responses, deadlines, strict schemas and retry identity.

## Retrieval and shared projection

`import-retrieval.mjs` copies the full keyword/path retrieval and bounded vector
fallback, query expansion, FTS schema helpers and their dependencies. All 36
original manager-search tests and 27 multilingual query-expansion tests retain
their assertions. The schema test boundary creates the service projection;
the vector-extension test loads the real pinned extension as a development
fixture. Service retrieval now uses native cosine calculations over binary float32
vectors. Scoped equivalence tests compare ordering, scores and provenance
against the JavaScript fallback. Vectors are normalized before conversion to
avoid overflow; no approximate nearest-neighbor filtering is introduced.

The keyword manager's retrieval, fallback and final-ranking methods are extracted
with the TypeScript AST. Provider lifecycle and automatic-recall discovery are
replaced by the explicit worker host. Database failures propagate to unavailable
search instead of being swallowed as empty memory. The worker uses a temporary
scoped chunk view, preserving one global FTS corpus for BM25. Internal source
partitions qualify agent and source kind, then restore the original source kind
before ranking. User paths remain unchanged for temporal decay.

Hybrid merging and selection accept an explicit `preserveChunkIdentity` option.
The service enables it to retain IDs across agents and same-line chunks; its
default preserves every original caller/test. No score formula changes. MMR's
upstream positional identity already distinguishes same-line chunks. Chunk IDs
include the chunk's ordinal within its note revision, so chunks that span the
same lines still receive distinct IDs.

Synthetic fixtures exercise 10 agents with 1,000 notes each, deterministic
recorded vectors, sparse tag-AND matches, explicit scopes, curated entry tags,
deletes and relocation without SQLite. Restore compares exact metadata and
ordering; temporal scores allow four decimal places because real elapsed time
continues to decay dated notes. Moving agent/tag filters after top-k causes the
sparse-target assertion to fail; restoring the scoped view passes.

The HTTP embedding adapter validates finite nonzero vectors, dimensions, indexed
response order, bounded batches, explicit credentials, cancellation and cache
identity. Exact-space vectors persist in the disposable cache. Dimension
changes restart the batch and advance the index generation without mixing
vectors. Actual provider validation passes with 4,096-dimensional vectors.
Returned self recalls
are recorded through canonical Markdown state.

## Dreaming scoring and keyed state

The first dreaming extraction copies concept vocabulary, budgets, score formulas,
thresholds, metadata annotations, trust predicates, store normalization and time
helpers. The host config file retains pinned parsers/defaults; agent discovery
is excluded and its only consumed config member has a local structural type.
The completion contract is extracted from the pinned runtime's parameter type.
Controller/application adapters are described in the later sweep section.

The three original scoring calibration tests run against a Markdown-backed
workspace harness. Their exact six-decimal score distribution remains unchanged.
Changing the default threshold from 0.75 to 0.8 fails the promoted-candidate
assertion; restoring it passes. Concept, budget and annotation suites add 49
unchanged tests. There are now 160 upstream tests.

The keyed-state host binds scratch directories to an explicit stable agent ID.
Each original logical key and value is stored in canonical Markdown; namespace
replacement, deletion, attribution checks and relocation are tested. Absolute
scratch paths never enter durable identity. Files are copied into a private
workspace by the controller; only its validated diff may reach the
transaction store. The complete sweep is described below.

## Original harness event transport

The service transport stores source events and partial UTF-8-safe segments as
canonical Markdown. A completed source prefix alone advances its durable cursor.
Repeated identities must match metadata, source digest and segment text. Explicit
skip records retain gaps for generated, non-message, non-text and oversized
sources. This transports evidence; the upstream session-corpus ingestion algorithm
uses the canonical adapter described below.

The agent runtime's pinned session implementation appends with `seq = log.length`, so the
contract now explicitly retains zero-based source sequences and uses `-1` for an
empty cursor. This was verified in the existing installed agent-runtime session package;
no dependency or code was changed in the original bridge checkout.

Synthetic transport tests cover multipart restart/relocation, replay, digest and
text conflicts, bounds, explicit skips and 100 concurrent out-of-order batches.
Advancing past a partial event makes the contiguous-cursor assertion fail. The
restored implementation and authenticated client session routes pass focused
validation. Export filtering/provenance classification still belongs to the agent runtime
plugin work; these tests do not replace live harness validation.

## Recall, origins and diary effects

The recall recorder, memory writer, diary writer, narrative generation and
consolidation algorithms are copied from the pinned source. Additional original
suites cover seven atomic-memory-write cases, nine diary cases, fifteen narrative
cases and three consolidation project cases. Prompt text, model-selection
fallbacks, publication checks and assertions remain unchanged.

The diary/narrative tests call a competing-writer fixture in place of OpenClaw's
separate forget API. The fixture takes the same ported workspace lock, removes
tracked test claims and rewrites the test diary. All original assertions remain;
it is fault injection for publication races, not an implementation of a new
service forget endpoint. The service's canonical-generation conflict gate still
must validate the complete controller.

The standalone `@openclaw/fs-safe@0.7.0` library matches upstream. Its default
native-off configuration is copied. File-lock helpers retain nested/sibling
ordering, process identity and conditional lock deletion; lock rows are ephemeral
because the canonical store already owns the cross-process writer lease.
The sleep boundary uses Node's abortable timer with the copied timeout resolver.
Error formatting uses copied structural helpers and a configurable service
redactor instead of importing OpenClaw logging configuration.

Origin SQL operations now stage the same public value shapes in an async
workspace scope and flush Markdown records. A detached task cannot reuse an
inactive scope. Tests cover repeated recalls, taint propagation, tombstones,
foreign-write rejection, relocation and detached-scope reloading. Origin
reservation retains its original algorithm. Pruning retains canonical curated
and diary markers instead of relying on potentially absent SQLite.

The complete original event store and event-reader modules are now ported.
Their normalization, event keys, sequence cursor, limit handling and diagnostic
filtering remain unchanged. Nine original journal tests pass through the
Markdown backend, including backwards-clock rotation and retention timestamps.
The underlying synchronous journal operations run only inside private scratch;
canonical publication still uses the whole-agent writer transaction. Recall
scratch copies include prior event records and cursors to preserve sequencing.

The service scopes the 10,000-event retention budget to each agent, since one
agent's scratch publication cannot prune another agent's state. Namespace keys
hash stable agent identity instead of the host workspace path. Unrelated
persistent-dedupe suites from the same upstream test file are outside this
journal extraction and are explicitly recorded as such in the manifest.
The session-ingestion and light/REM algorithms now use the canonical session
adapter described below. The full controller is wired through the service
scheduler and admin jobs.

## Promotion application and artifact quarantine

Promotion apply, candidate rehydration and the filesystem lock helpers now use
copied upstream algorithms. Promotion lock files live in the bound scratch
workspace's `.runtime/locks` directory, outside canonical Markdown. The
controller excludes runtime files from its published diff.

Artifact provenance keeps upstream path normalization, content-hash quarantine,
reservation IDs, conditional rollback and conditional clear. Its store boundary
is asynchronous and serializes each conditional operation against freshly read
Markdown. Undefined update results preserve the current value, as upstream does.
Stable agent identity replaces physical workspace identity so relocation works.
Four original provenance tests remain unchanged; upstream's symlink-equivalence
case is replaced by service-specific unbound-alias rejection and relocation tests.
Two additional tests cover source-hash mismatch, wrong-owner rejection and 100
concurrent reservations with stale rollback attempts.

All 22 original consolidation assertions pass. The preimage race fixture injects
the same competing edit after the Markdown atomic write instead of after a
SQLite register call. It does not weaken the conflict assertions. The test-only
apply wrapper supplies the bound agent (`main`) rather than OpenClaw's separate
test runtime identity. Disabling the candidate trust filter fails the original
hard-exclusion assertion; the source was restored before the full check.

## Promotion repair and phase statistics

The complete 93-case upstream promotion suite now passes with all assertions
retained. Its SQLite read/write fault fixtures now inject equivalent failures
at Markdown read/atomic-write boundaries. Its explicit symlink writer fixture
binds the test alias only for the copied low-level writer; service ingress still
rejects unbound aliases and canonical paths reject symlinks.

Phase statistics, repair/audit routines, daily/session ingestion state codecs,
dreaming Markdown blocks and shared helpers are copied. Twelve original Markdown
and seven shared-helper assertions pass. Promotion's concurrent write batches
now await all sibling settlements before throwing an error: otherwise the
Markdown adapter could release its workspace lock while a sibling still writes.
The original repair retry assertion exposed this race and passes after the fix.

Promotion apply accepts an optional `fullSourceClaims` resolver for trusted
saved-fact consolidation (`personal-dream.ts`). A resolved claim is used only
when its text hashes to the store entry's `claimHash`. Unresolved, mismatched,
partially rehydrated, over-budget or incompletely written claims are rejected
before any `MEMORY.md` write or `promotedAt` checkpoint. Without the resolver,
upstream behavior is unchanged. The manifest records these edits to
`short-term-promotion-apply.ts` and `short-term-promotion-types.ts` as literal
changes that replay the port exactly from upstream.

## Canonical session adapter and light/REM

Session ingestion and light/REM phase code are copied. Agent discovery is
replaced with the one agent bound to the private workspace. The controller must
pass a configuration object to enable session discovery, as upstream does.
Session IDs are URI-encoded only in logical source paths; original IDs remain in
origin and cursor records. Generated corpus filenames use `.md` in place of
upstream `.txt` to meet the Markdown-only canonical-store contract. Content and
upstream supported corpus-path recognition stay unchanged.

`SessionRepository.corpus` captures acknowledged originals from one immutable
Markdown generation. An explicit async corpus context supplies identity-based
host reads, refusing foreign agents, arbitrary files and expired contexts. The
upstream `transcriptSource: sqlite` discriminator is retained internally for its
identity-based branch; no database is involved. Source sequences map to one-based
source lines. Partial events stay out; skips keep original positions; only
interactive text reaches phase evidence. Activity timestamps and content sizes
come from source events, remaining stable after relocation.

The line wrapper, surrogate handling, provenance types and source-entry types
are copied. OpenClaw's redaction algorithms and safe-pattern compiler are copied
with explicit service configuration replacing ambient logging settings. The
adapter applies transcript-persistence text redaction before session-view
redaction, matching upstream's two boundaries without changing source-event
Markdown. The upstream API-key redaction expectation is retained in the adapter
integration fixture.

All five original ingestion assertions remain. Their test-only runtime fixture
supplies metadata and JSONL reads instead of an OpenClaw database; an empty
upstream origin store is represented by an empty tombstone fixture. These test
fixtures do not enable external-file ingestion in the service.

New adapter integration tests persist segmented originals and explicit skips,
relocate the Markdown checkout, project source lines and provenance, exercise
80-entry ingestion caps across light/REM runs, and check deduplication and
Unicode/secret handling. Detached-context and foreign-corpus calls fail. The
larger original phase suite and canonical controller now have coverage described
below. Live-provider completion and a grounded promotion pass.

## Sweep controller and canonical writer provenance

The live sweep function is extracted from `dreaming.ts`, retaining phase order,
repair, ranking, application, report and diary behavior. Roster/trigger ownership
is replaced by one bound agent. The sweep accepts one supplied timestamp and
returns counters for service status. Narratives settle synchronously before the
canonical commit; service cron cannot leave detached scratch writers.
A synthetic controller fixture exercises three days and distinct queries,
qualifying and tainted evidence, promotion, fallback diary and duplicate replay.

The artifact provenance transition is extracted from the original store-update
callback and shared by the ported recorder and canonical note transactions.
Note content and its quarantine hash now commit atomically. Reads downgrade
missing, quarantined or mismatched provenance to untrusted; an API append cannot
silently trust an external edit. The regression test performs authorized writes,
a byte change outside the note writer, and a subsequent authorized append.
The same original reservation/rollback tests still pass.

## Private scratch publication

`DreamWorkspace` copies one agent's Markdown generation outside the checkout,
replaces ordinary-note frontmatter with blank lines, excludes invalid sources,
and seeds daily-file quarantine from canonical provenance. Publication rejects
symlinks, unexpected file types, invalid UTF-8 and foreign state, then commits
through the existing whole-agent optimistic comparison. Runtime locks never
enter the diff. Existing metadata line counts are preserved, including compact
frontmatter; legacy files stay legacy and untrusted instead of shifting citations.

An observation around the unchanged consolidation-plan function captures its
validated operations and resulting content. Only an observation whose full
content matches the final artifact contributes prior-entry tags. Sidecars inherit
source-tag unions and retained prior-entry tags without the input tag-count cap.
Corpus sidecars and search projection operate per original rendered line so a
trusted line cannot lend authority to adjacent untrusted source text.

Five synthetic scratch tests cover tagged promotion, replay, foreign-byte
preservation, concurrent foreground writes during inference, rejected stale
publication, source-line stability, validated merge tag inheritance and separate
corpus-line provenance. Conditional provenance deletion uses the upstream
clear-if-current rule so deleting a file does not retain a matching stale record.

Mutation evidence: removing only the append origin guard survived because the
controller also enables the consolidation eligibility guard. Disabling both
trust predicates admitted the tainted candidate; the actual controller assertion
failed with two promotions instead of one. Both predicates were restored.

## Service completion and sweep lifecycle

The service completion adapter uses the specified pi-ai Responses `stream`
entrypoint at version 0.84.4. Gateway catalog aliases match the bridge's mapping for
model names, context capacity and output capacity. Since catalog models do not
supply their tokenizers, context admission conservatively uses UTF-8 byte count
plus framing and a 4,096-token output reservation. Provider failure is returned
to the unchanged upstream deterministic/narrative fallback. No tools or retries
are supplied; parent, phase and sweep cancellation signals are combined.

The serial service runner invokes the copied controller on a fresh private
workspace and canonical session snapshot. It discards conflicts and retries at
60-second intervals for at most three attempts. A five-minute sweep deadline
prevents publication, including after upstream catches an inference failure and
constructs fallback output. Cancellation is checked inside the commit barrier.

The service scheduler evaluates the configured cron in local wall time and
resolves timezone transitions explicitly. A skipped time resolves to the first
valid minute; repeated time resolves to its first occurrence. It persists each
agent's selected UTC occurrence and completion in canonical scheduler Markdown,
runs only the latest missed occurrence and continues after a failed agent.

## Recall annotation projection

`resolveChunkRecallMetadata` is extracted unchanged from upstream embedding
operations with local structural types. The service calls it with
`projectScopeEligible: false`; tags remain search filters. The original carrier
stripper runs before chunking, and curated entry fragments retain their original
entry range for metadata lookup. The original `filterNonEmptyMemoryChunks`
removes padding-only chunks before metadata attribution and indexing. Curated
importance and trigger values are projected into SQLite and passed through the
ported ranking methods. Ordinary notes do not gain curated importance.

The service test reuses the annotation text and importance/trigger expectations
from upstream `memory/index.test.ts`. It replaces runtime setup and project-key
assertions with the service contract and verifies the real worker. This is
adapter coverage, not a claim that the entire original manager suite is imported.

## Write indexing acknowledgment

The service attempts keyword projection for one second after the Markdown
transaction has committed and released its writer lock. Concurrent identical
requests share the in-flight acknowledgment. A ready result is finalized in the
canonical receipt before replying; failures and deadlines preserve the original
pending receipt. The index records errors and retains pending reconciliation.
Search still checks source generations before returning matches.

Receipt finalization may acknowledge a successfully prepared durable journal if
installation is interrupted: restart rolls that same response forward. The
store remains faulted until recovery, preventing subsequent operations against
an old in-memory generation. Tests exercise that boundary and exact replay.

## Complete phase and REM fixtures

The original 61 phase/REM-preview cases and grounded-evidence test now run
against the port. `rem-harness.ts` and `rem-evidence.ts` retain their complete
upstream algorithms. Import scripts record source hashes and every substitution.

The phase transcript fixture translates original messages into the canonical
session renderer, preserving original text, timestamps, provenance, and sequence
positions. OpenClaw-generated prompts become explicit skipped records, matching
The agent runtime's generated-event transport. Test-only discovery metadata supplies upstream
hook admission policy inputs; the production agent runtime contract has no hook metadata.
Noninteractive-only sessions now report their actual event kind during discovery.

Fixtures use a fixed April clock while leaving asynchronous I/O timers real.
Canonical transcripts have no header row, so source citations shift by one line.
Corpus suffixes become Markdown. Hashed Markdown records do not retain insertion
order; the raw-key setup assertion checks membership before the unchanged ranking
assertions. External archive files are outside the canonical session snapshot, so
an absent archive checkpoint is pruned alongside other absent live sources;
foreign backfill checkpoints remain. The example runtime name is replaced with
vLLM, including the resulting alphabetical concept order.

Deletion race fixtures use the original pure scrub helpers with real workspace
locking, origin tombstones, ingestion checkpoints, and Markdown corpus edits.
They exercise both light and REM publication while a competing deletion waits.
The existing diary-only fixture also removes recalled source quotes from the
diary, preserving its prior competing-writer behavior. These are fixture adapters,
not an implementation of OpenClaw's separate database/session-forget API.

## Live provider evidence

The production completion adapter replays the actual sanitized gateway Responses
capture in `packages/memory-server/tests/fixtures/gateway-live-response.json`.
`validate-providers.mjs` checks configured completion and 4,096-dimensional
embeddings. `validate-live-dreaming.mjs` seeds three days of original recall
records, invokes the live admin job with MainModel, and verifies a promotion,
diary, tags, unchanged foreign bytes and zero replay promotions. Its captured
result is `packages/memory-server/tests/fixtures/gateway-live-dreaming.json`.

## Concurrent retrieval and incremental projection

The service uses independent SQLite WAL readers and an incremental writer.
Canonical change tracking avoids reparsing unchanged documents. Reader results
carry the generation and provenance actually read in their transaction, allowing
writes to continue without forcing readers to retry against a moving generation.

`manager-search.ts` adds the optional `useNativeRank` flag to body keyword
retrieval. The extracted keyword manager enables it to order by FTS5's native
rank column. Scores still come from the same BM25 expression; scoped equivalence
tests compare complete results against the original ordering path. The original
source hashes remain in the manifest, and the two reviewed port hashes are
updated. A bounded service cache stores raw keyword query rows by generation,
agent/tag scope, SQL and arguments; ranking and temporal decay are not cached.
