# Shared memory service

External Markdown memory for named agents using REST or MCP. All sessions of one
harness
share its stable agent namespace. Reads default to self; explicit named-agent or
all-agent reads are globally available. Writes stay inside the caller's own
namespace. Optional tags are AND filters for search.

Markdown owns notes, provenance, recall state, dreaming state and session
checkpoints. SQLite and embedding caches are disposable projections. Search and
dreaming use the pinned OpenClaw implementation described in [PORTING.md].

## Build and validate

Use Node 24 or newer and pnpm 11.25.0:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm openapi
```

The generated [agent API](api/openapi.json) includes native tool routes and
internal session-export/flush routes. The public listener serves the same
document without credentials at `GET /.well-known/openapi.json`. The admin
listener uses a separate credential and binds only to loopback.

## Configuration and startup

Create distinct random credentials encoding at least 32 bytes for each agent
and the administrator. Keep credentials outside the memory checkout. This
minimal configuration boots offline with keyword search and local Git history:

```yaml
repository_root: /var/lib/memory/repository
cache_root: /var/cache/memory/projection
agents:
  orchard:
    token_file: /run/secrets/orchard-token
    timezone: America/Chicago
admin:
  token_file: /run/secrets/admin-token
dreaming:
  enabled: false
git:
  push: false
```

Run the compiled service with an absolute configuration path:

```sh
node packages/memory-server/dist/cli.js serve --config /config/memory.yaml
```

For dreaming, enable `dreaming.enabled` and configure `inference.base_url`,
`inference.token_file` and `inference.model` (default `MainModel`). For semantic
search, set `embeddings.enabled: true` plus explicit `base_url`, `token_file`
and `model`. Providers never obtain credentials from ambient environment
variables. The embedding base URL includes its API prefix, such as `/v1`.

Git snapshots run hourly by default. With no remote, snapshots retain local
history. Configured pushes use the existing SSH remote and agent socket;
non-fast-forward rejection suspends pushing while local writes and snapshots
continue. Never restore into an actively running checkout: stop the service,
restore the desired Git snapshot, discard the disposable cache, and restart.

## Owner namespace

One protected namespace holds the operator's personal memory. It is named by
`owner_namespace` (default `owner`; any agent ID) and the examples below use
the default. Access requires a live
Nebartva grant for `memory.owner` with canonical payload
`{ "resource": "owner" }`. The ordinary `memory.access` grant does **not**
authorize this namespace, even when the caller's agent ID is `owner`. The
grant covers context, get, search, fact creation, revision-checked deletion,
and manual dream triggers over REST and MCP. The `owner` namespace is always
registered, so it can be read and written before it holds any notes.

Nebartva makes one decision per request attestation; asking again for a second
capability is a replay conflict. The service therefore classifies each request
before authorizing it, from the request itself and never from the attestation.
A request that explicitly targets `owner` asks only for `memory.owner`; every
other request asks only for `memory.access`. A caller whose verified identity
is `owner` must therefore name `owner` explicitly; its implicit self requests
are refused.

Every owner namespace write must be a fact-note create without an explicit path or ID;
append, replace, and targeted create remain forbidden. Pathless creates append
service-owned entries to one `memory/YYYY-MM-DD.md` journal per local day, with
independent tags and provenance. The receipt identifies the daily document, not
an individual fact. Deletion remains revision-checked whole-document deletion;
it removes the entire daily journal, not just the last appended entry. Existing
UUID-suffixed fact files are not renamed or deleted and remain readable,
searchable, and included in recent context within its existing budget.

Explicit owner targets fail with `403 forbidden` and the message
`Nebartva memory.owner grant required` without the grant. An `all` search
never includes the owner namespace; it narrows to registered non-owner agents, and when
none remain it fails closed. Search the owner namespace explicitly with
`agents: ["owner"]`. Nebartva authority failures and malformed decisions fail
closed rather than silently narrowing. Revocation applies on the next request.
Local `buckets`, `grants`, and `readers` config settings are removed and
rejected by strict configuration validation. Bearer-only service mode cannot
access the `owner` namespace.

### Dashboard authentication

The human operator dashboard (`/ui`) is a separate authorization surface. It
has no login of its own: put it behind a reverse proxy with a forward-auth
gateway (Authelia, Authentik, oauth2-proxy and similar) that signs people in
and passes their identity in request headers. Configure:

```yaml
browser:
  host: memory.example.com          # public host: forms the write Origin, never compared to the request Host header
  trusted_proxy_ips: [192.0.2.10]   # the reverse proxy's socket peer, never a forwarded IP (no CIDRs or names)
  allowed_groups: [admins]          # exact group names; empty admits nobody
  headers:                          # optional; these are the defaults
    user: Remote-User
    email: Remote-Email             # or none
    name: Remote-Name               # or none
    groups: Remote-Groups
    group_separator: ","            # one of , | ; or a space
```

| Header (default) | Required | Use                                                                          |
| ---------------- | -------- | ---------------------------------------------------------------------------- |
| `Remote-User`    | yes      | The user ID; dashboard jobs are attributed to `human:<user>`                 |
| `Remote-Groups`  | yes      | Groups, split on `group_separator`; admission needs one in `allowed_groups` |
| `Remote-Name`    | no       | Display name, shown beside the user ID; `none` ignores it                     |
| `Remote-Email`   | no       | Unverified email, never used for access or recorded; `none` ignores it        |

**The proxy must strip or overwrite client-sent copies of every configured
header** before it forwards a request; otherwise a client can claim any
identity. The service trusts the headers only from a socket peer in
`trusted_proxy_ips`, and admits a human only when every check passes on each
request:

- the TCP socket peer is one of `trusted_proxy_ips` (never a forwarded IP);
- exactly one user header of 1–256 visible ASCII characters;
- exactly one groups header of at most 4096 bytes and 32 names that lists a
  group in `allowed_groups`, matched exactly and case-sensitively. Entries are
  trimmed and repeats dropped; each must match `^[A-Za-z0-9._:-]{1,64}$`. An
  empty value is an empty list.

The request `Host` header is **not** checked. The service is reachable only
through the reverse proxy, which has already routed on `Host`, so the exact proxy socket
peer is the whole trust boundary; comparing `Host` again would only add rejections
for aliases, internal names and ports without adding any trust. The listener is
plain `node:http` with no ProxyFix, RealIP or trust-proxy rewriting anywhere in
the start-up path or the container entrypoint: `X-Forwarded-For`, `X-Real-IP`
and `Forwarded` are never consulted, so only the real socket peer can be the
proxy.

A request that fails the identity checks, or whose groups header is missing,
repeated, or malformed, receives `401 authentication_required`. A well-formed
group list without an allowed group receives `403 group_not_allowed`. Omitting
`browser`, or leaving `allowed_groups` empty, admits nobody: the dashboard never
falls back to admitting any authenticated human or to an email or subject list.
Every admitted operator sees every namespace, including the protected owner
namespace.

Agents never use the browser path. They authenticate to REST and MCP with
Nebartva attestations (or bearer tokens in bearer mode), so **route these paths
past the gateway's interactive login** to the service's own authentication:
`/mcp`, `/v1/`, and `/.well-known/nebartva/` (the validation and revocation
callbacks). Leave `/.well-known/openapi.json`, `/health` and `/ready` public.
Protect `/ui` with the gateway. Do not expose the service listener directly to
untrusted clients.

Attribution uses the principal `human:<user>`. Dashboard jobs record it as
`requested_by`, beside the display name as display text only;
`/ui/api/status` reports the same `viewer`. The display name may be plain
UTF-8 or percent-encoded; it is decoded only when it contains `%`, and ignored
when repeated, over 256 bytes, or containing control characters.

Dashboard writes (`POST /ui/api/actions`) require a CSRF token.
`GET /ui/api/csrf` issues one behind the same operator admission: an expiry
about one hour away plus `HMAC-SHA256(key, "agent-memory-csrf/v2", origin, user,
expiry)`. The HMAC key is 32 random bytes
held only in process memory and never configured, logged, or persisted, so a
restart invalidates every token. The UI fetches a fresh token before each
write, sends it as `X-CSRF-Token`, and never retries a failed write
automatically. A missing, malformed, expired, or tampered token, or one issued
for another user or origin, receives
`403 csrf_token_invalid` without changing state. Writes also require JSON, the
exact `https://<host>` `Origin`, and same-origin Fetch Metadata when supplied.
Dashboard API reads reject cross-site and same-site Fetch Metadata, and every
dashboard API response is `Cache-Control: no-store`.

### Owner namespace dreaming

Dashboard access does not issue a Nebartva agent grant; REST/MCP still require
`memory.owner`. In Nebartva mode, enabled dreaming includes the owner namespace as a
protected saved-fact source: it does not use an AgentsView identity or machine.
It uses the service dreaming timezone unless explicitly configured
otherwise. Existing UUID-suffixed notes are not renamed or deleted. Personal
dreaming can backfill their trusted saved facts into `MEMORY.md` in bounded
batches (ten facts per run by default); the originals remain authoritative
source records. Imported, unattested, or externally tampered notes remain
quarantined, never automatically trusted to make a backfill succeed. Before the
first run on existing data, snapshot first, run the protected owner dream,
inspect its manifest and backlog reason, and verify original hashes before
continuing the backlog. Any historical note lacking verifiable write
provenance requires separate review and attestation by the operator.

An admitted operator can run an owner dream through the dashboard;
the scheduler also targets the namespace. Ordinary REST/MCP writers still cannot
rewrite the owner `MEMORY.md`. Dreaming owns cumulative curation, and deferred or
failed runs are not reported as successful jobs. Recent dream operations are
scoped to the selected namespace rather than displayed as another agent's work.

## Dashboard activity and maintenance

The Operations view separates per-agent dream activity from shared maintenance
and manually requested jobs. Automatic dreams do not enter the AdminJobs ledger,
so an old checkpoint or import date does not establish when dreaming last ran.

`GET /ui/api/agents/:agent/activity` serves bounded dream metadata independently
of that ledger. It reports live runner state, the latest recorded scheduled
occurrence, and recent completed runs. New outcome records distinguish successful
runs (including no-change runs), failures, and deferred runs. Older saved-change
manifests have no execution outcome; they remain unknown rather than being
backfilled as successful. Missing history is not proof that dreaming never ran.
Activity uses the same operator admission as notes and history.

Maintenance actions have narrower meanings than a dream or a system backup:

- **Save checkpoint** records curated Markdown in local Git history. It does not
  run a dream, push the remote, or back up the whole service and its configuration.
- **Import Markdown** copies an existing Markdown source into the selected
  memory namespace through an administrator operation. Import does not run a
  dream or automatically attest imported facts as trusted personal memory.
- **Rebuild search index** rebuilds the disposable search projection from stored
  memory; it does not create or consolidate memory.

The Changes view uses saved manifests for an agent-local day or one dream.
Activity links select the manifest's own local date and run ID, not a date inferred
from the viewer's timezone. Saved changes alone do not prove a run succeeded.
The default line view shows contextual hunks with green `+` additions and red `-`
removals; the original before/after view remains available. Large comparisons
use an explicitly labeled full-replacement fallback rather than unbounded work.

The current configured schedule is separate from the schedule recorded for the
latest occurrence. A stored occurrence with no completion is not a live runner;
current running and queued state are shown separately.

## MCP access for other agents

The [agent-memory skill](packages/memory-server/skill/agent-memory/SKILL.md)
is advertised through the MCP Skills extension. Authenticated clients can call
`skills/list` and read `skill://agent-memory/SKILL.md` without a memory grant.

Enable Streamable HTTP MCP on the existing public listener:

```yaml
mcp:
  enabled: true
```

Connect an MCP client to `https://YOUR_MEMORY_HOST/mcp`, supplying the existing
agent credential in `Authorization: Bearer <agent-token>`. Configure the URL and
authorization header using your client's remote MCP settings or secret store.
For example, clients that accept this common configuration shape can use:

```json
{
  "mcpServers": {
    "agent-memory": {
      "url": "https://YOUR_MEMORY_HOST/mcp",
      "headers": {
        "Authorization": "Bearer <agent-token>"
      }
    }
  }
}
```

Replace the placeholder through your client's credential mechanism. Each token
identifies one named agent, shared across that agent's sessions. MCP is disabled
by default. This endpoint uses stateless Streamable HTTP with JSON responses;
clients must support remote HTTP and bearer headers. Legacy HTTP+SSE, stdio and
OAuth login are not implemented. GET event streams and session DELETE return
405 because there is no server-side transport session to retain or terminate.

Available tools are `memory_identity`, `memory_agents`, `memory_context`,
`memory_search`, `memory_get`, `memory_write`, `memory_delete` and
`memory_status`. They use the same Markdown repository and search index as REST.
Reads default to self; search accepts `agents: "all"` or a list of agent names,
and get accepts an explicit `agent`. Writes always use the authenticated
namespace. Tags are AND filters. Search of your own notes records recalls for
the existing dreaming scheduler; foreign reads do not strengthen their owner's
recall evidence. Admin dreaming triggers, imports, Git maintenance and harness
transcript ingestion are not exposed as model tools.

Use `memory_get` to obtain a revision before appending, replacing or deleting.
For create, omit `path` for a service-assigned note, or use `MEMORY.md` or the
canonical `memory/YYYY-MM-DD.md` daily path. `memory_search`, `memory_write` and
`memory_delete` accept an optional `request_id`: reuse it only for an identical
retry to avoid duplicate effects after a lost response. Tool failures use MCP's
`isError` result; successful calls include both JSON text and structured output.

Requests with an `Origin` header are rejected by default. An operator can allow
specific trusted origins with `mcp.allowed_origins`, for example
`["https://agents.example"]`. The match is exact: a request is accepted only with
no `Origin` header at all, or with exactly one `Origin` that equals a configured
origin byte-for-byte. A repeated `Origin` header, a trailing slash
(`https://agents.example/`), `null` or any other value receives 403 before the MCP
app runs, and no trimming or normalisation is applied. This checks origins; it does
not enable browser CORS or replace authentication. Non-browser agent clients
normally omit Origin.
The `Host` header is never checked here either: the reverse proxy has already routed the
request by `Host`, and the bearer credential is what authenticates an MCP call.
The bare `/mcp` path is dispatched straight to the protected MCP handler, so there
is no redirect for a router to build from `Host`; a slash-suffixed `/mcp/` is a
plain 404 rather than a Host-derived absolute redirect to `/mcp/`.

**Response precedence on `/mcp`.** Authentication is answered first. A missing or
invalid bearer token, or a Nebartva attestation that fails authentication or
replay checks, is `401 authentication` (or `503 not_ready` when the authority
cannot be reached) **before** the `Origin`, method and content-type checks above
run and before the `404 not_found` for an unknown route: a request with a
perfectly acceptable `Origin` but no valid credential gets 401, not 403.
Discovery (`initialize`, `ping`, `tools/list`, `resources/list`,
`server/discover`, `skills/list`, `notifications/initialized`) needs
authentication only, for every agent including `owner`. The
`memory.owner` grant applies only to protected operations: any
non-discovery call made as `owner`, and a `tools/call` that targets the
`owner` namespace. Without a live grant, a call made as `owner` is
`403 forbidden` before the `Origin` check, and so is a Nebartva-attested
call that targets `owner`, because that request's single Nebartva decision
asks for `memory.owner`. With a static bearer token, a call targeting
`owner` is refused with `forbidden` by the tool itself, after the `Origin`
check. Only an authenticated request then reaches the
`403 authorization` for a disallowed `Origin`, the `405` for a non-`POST`,
the `400 validation` for a non-JSON body, and the `404` for `/mcp/`.
`api/openapi.json` documents only the `/v1/*` REST surface and
`/health` + `/ready`, so it carries no MCP responses to state this in.
Terminate HTTPS at the deployment's reverse proxy. The agent runtime continues to use REST.

## Search concurrency and indexing

Searches use a pool of two to four SQLite reader workers, each with its own
connection, query scope and WAL snapshot. Index changes commit atomically through
one writer. Queries return citations from one published generation and never wait
for index maintenance or recall persistence. A pending update may leave results
at the previous generation; revision-checked `memory_get` detects changed sources.
The cache directory must be on a local filesystem that supports SQLite WAL.

Normal updates are incremental: only changed documents are parsed and rechunked.
Only missing vectors are embedded, and only changed or removed chunks touch SQLite/FTS.
Unchanged vectors survive keyword-only write acknowledgments. The reconciliation
sweep detects external Markdown changes hourly by default; configure
`reconciliation.interval` when another cadence is required. Unchanged content
does not trigger index work. Full rebuilds occur at startup, on explicit admin
reindex, or when forced for recovery. An embedding-space change refreshes all vectors.
Search never rebuilds synchronously once the initial index is ready.

Vector retrieval uses the packaged `sqlite-vec` extension and normalized binary
float32 vectors, avoiding JSON decoding and JavaScript cosine scans per request.
It performs exact cosine retrieval after agent/tag filtering. Each reader caches
raw lexical probes within a 4 MiB/512-entry budget, keyed by generation and scope;
final rankings and temporal decay remain uncached. `MEMORY_SEARCH_PROFILE=1`
emits component timings without queries or memory contents.

Own-memory recall bookkeeping runs in a bounded, best-effort background queue.
`recall_recorded: false` means persistence has not been confirmed at response time;
an identical retry returns `true` after its receipt is committed. Queued recall
work can be dropped during shutdown or saturation. Failed bookkeeping never fails
the read, and foreign-only reads do not enqueue recall writes. Idempotency keys
still reject conflicting reuse while queued or after a receipt is committed.

Admission is bounded at 128 active searches, 32 concurrent embedding calls and
256 pending recall jobs. Excess searches return retryable HTTP 429; unavailable
query embeddings fall back to keyword retrieval. Status exposes `reader_workers`,
`active_searches`, `recall_pending`, `recall_dropped` and `last_update`, alongside
existing error counters. Persistent embedding failures back off for 30 seconds
between search-triggered maintenance attempts.

Run the synthetic throughput benchmark after `pnpm build`:

```sh
node scripts/search-throughput.mjs
NOTES=2084 DIMENSIONS=4096 REQUESTS=128 CONCURRENCY=16 node scripts/search-throughput.mjs
```

It reports read-only and mixed-update throughput, p50/p95/p99 latency, errors and
recall backlog. It uses synthetic embeddings with 25 ms latency and simulated
100 ms recall persistence; results are not a production capacity guarantee.

## Container packaging

Build the image from the repository root with `docker build .`. Run
`pnpm check` separately before merging changes.

The image uses floating Node base tags. It runs with an arbitrary non-root UID
and non-zero GID, keeps `/app` read-only, and writes only to configured data and
cache locations. Mount the YAML at `/config/memory.yaml` and credentials at the
paths named by that YAML. Mount data at `/var/lib/memory` and cache at
`/var/cache/memory`; bind-mounted directories must be writable by the runtime
identity.

Snapshot pushes connect over SSH with strict host key checking, using
`/etc/ssh/ssh_known_hosts`. The shipped `scripts/ssh_known_hosts` is an empty
placeholder: put the remote's host keys there before building (for example the
output of `ssh-keyscan git.example.com`), or mount your own file read-only over
`/etc/ssh/ssh_known_hosts`. Without a configured remote, it is not used.

```sh
docker build -t shared-memory:validation .
python3 scripts/validate-container.py
```

The validation script uses random UID/GID values, a read-only root filesystem,
throwaway credentials and volumes. It exercises startup, durable note writes,
search through REST and the official MCP client, a Git snapshot and a container
restart, then removes its resources.
Long-running host deployments belong in your own deployment tooling.

The container CLI is `/app/dist/cli.js`. Commands include `status`, `reindex`,
`snapshot`, `dream --agent NAME`, `get --agent NAME --path PATH`, and
`import --agent NAME --source PATH [--trust-owner]`; every command also takes
`--config PATH`. Import reads a service-local path and defaults to untrusted
provenance.

## Migrating OpenClaw memory

Use the existing operator CLI against the running memory server. This copies
memory into the named agent's namespace; it never deletes or edits source files.
It does not use an LLM, merge prose, or elevate legacy content to owner-trusted
provenance. The agent must already be configured on memory-server.

Stage a stable copy of the OpenClaw workspace at a path readable by the memory
server process (for example `/imports/juno`). `--source` is a **server-local**
path, not a path on the machine running a remote client. Preserve an original
backup and avoid staging files while the old agent is writing them. Temporary
copies inside an existing service do not require a new permanent mount.

Preview first; no memory or admin-job record is written:

```bash
memory-service migrate-openclaw --config /config/config.yaml \
  --agent juno --source /imports/juno
```

The JSON report lists each source path, destination, and action (`import`,
`unchanged`, `conflict`, or `preserve`), plus counts and a source manifest hash.
Only workspace `MEMORY.md` and visible `memory/**/*.md` files are selected.
Root setup files such as `AGENTS.md`, `SOUL.md`, and `TOOLS.md`, session logs,
SQLite indexes, and hidden dreaming state are excluded. Symlinks, malformed
UTF-8, files over 1 MiB, more than 10,000 files, and inputs over 64 MiB fail
explicitly. Empty workspaces also fail rather than claiming a migration.

Apply the reviewed manifest (replace `HASH` with the preview's `manifest`):

```bash
memory-service migrate-openclaw --config /config/config.yaml \
  --agent juno --source /imports/juno --apply --expected-manifest HASH
```

The optional manifest check refuses changed source content, agent identity, or
conflict policy. Destination checks run again under the storage transaction;
any unresolved conflict aborts the whole agent import. Concurrent memory-server
writes cannot be overwritten by a stale preview. Each agent is migrated in its
own atomic transaction; rerunning identical input reports it as unchanged.

If the server already has different content, preview with `--preserve-conflicts`
and use that same flag and the new manifest for apply. Existing notes stay
intact; conflicting legacy content becomes a deterministic
`memory/openclaw-import-<hash>.md` note. Reruns reuse that note without creating
duplicates. A conflicting `MEMORY.md` is preserved as a searchable ordinary note,
not silently appended to the current curated memory. Review it separately if
its facts should become curated memory.

Nested files map to deterministic `memory/openclaw-path-<hash>.md` notes because
ordinary memory-server notes use a flat directory. Tagged daily files use the
same mapping to preserve their tags without violating the untagged daily-note
contract. Reports retain the original path. Markdown bodies and normalized tags
are preserved; legacy frontmatter identity, timestamps, and provenance are
replaced with service-owned metadata.

The command uses authenticated `POST /admin/migrate-openclaw`. Preview returns
200 directly; `apply: true` returns an import job (202), which the CLI polls.
The endpoint is available only on the existing loopback admin listener, not the
agent MCP surface. Imported notes use normal atomic storage and index updates.
After apply, check representative notes using `get`, query them with memory
search, and take a normal `snapshot`. Keep the source backup until verified.
Repeat the same process with explicit agent/source pairs for Echo, Iris,
Nova, or other configured agents; the command never guesses an identity.

## Implementation status

The core storage, search, dreaming, restoration and live harness gates passed.
MCP is an additional transport; its integration tests exercise the official SDK
and the container validator exercises the shipped image.

[PORTING.md]: PORTING.md

## Kalip configuration delivery

The container bundles `kalip-init` and invokes `kalip-init --mode 0600` before
starting the server. Configure `KALIP_INIT_URL`, `KALIP_INIT_DESTINATION`, and
`KALIP_INIT_TOKEN_FILE` together, and pass the same destination to
`serve --config`. With a read-only root filesystem, put the destination below
writable `/tmp`, for example `/tmp/agent-memory/memory.yaml`. Mount the bootstrap
credential read-only and restrict it to this service's Kalip path. Kalip owns
bootstrap validation and atomic installation; a fetch failure stops startup.
When no Kalip settings are supplied, existing mounted configuration still works.

The rendered configuration can reference protected mounted credential files.
Credentials must remain outside the canonical Markdown repository. Config
changes take effect on restart.

## Nebartva authorization

Nebartva mode uses exact-request attestations for both REST and MCP, through
the shared
[`@oripoto/nebartva-resource`](https://github.com/carlos-sarmiento/nebartva/blob/main/typescript/resource/README.md)
package, which parses the configuration, authorizes each request, classifies
discovery, and answers both callbacks. Configure the standard `nebartva` block:
`authority_url` (HTTPS), `service_id` (`agent-memory`), `service_token_file`
(or `service_token`), and `validation_token_file` (or `validation_token`);
`timeout` is a duration string above `0s` and at most `30s` (one integer and
one unit of `ms`, `s`, `m`, `h`, or `d`) and defaults to `5s`. Token files are
read once at startup and must stay outside the memory repository.
Declare named entries in `agents` with timezone and optional dreaming model,
without agent `token_file` fields. The modes are exclusive: bearer credentials
cannot bypass Nebartva. The separate loopback administrator credential remains
required for operator maintenance.

Register the resource service with Nebartva and set its validation callback to
`https://memory.example.com/.well-known/nebartva/validate` and its revocation
callback to `https://memory.example.com/.well-known/nebartva/revocations`. The
authority authenticates callbacks using the dedicated validation token. Every
request is authorized online, so the service keeps no grant state and
acknowledges a revocation with 204. A revocation is at most
16 KiB and needs only a non-empty `grant_id`; `revoked_at` (Unix seconds, RFC
3339 text, or null), `reason`, and unknown fields are ignored. Both
well-known paths are POST-only and bypass agent authentication; each checks the
validation token itself. The canonical capability is
`memory.access`, payload `{"resource":"memory"}`, at `agent` scope. Refused
grant requests carry a rejection code (`capability_invalid`,
`scope_unsupported`, or `request_invalid`). A grant
covers self writes and deletes, own context and session ingestion, and explicit
cross-agent reads. Both finite (up to one year) and standing agent grants are
supported; the human must approve the grant through Nebartva. The service does not issue grants.

Each request must carry `Nebartva-Request` from the local request signer. The
server hashes the exact received body, observes method, path and semantic
headers, and requests a fresh online decision. Each request asks at `session`
scope; session asks fall back to agent grants at the authority, so Nebartva
decides whether the session's grant or the agent's standing or finite grant
applies. The service requires the allow's scope to be `session` or `agent` and
refuses denials and malformed or already-expired allows. It selects the agent
namespace only from the verified principal in the authority's answer and never
decodes the attestation, so relayed attestations work; a principal that is not
a valid memory agent ID is refused. Session IDs never select a
different memory namespace. Missing grants, failed verification, malformed
decisions and authority outages deny access. Responses are never cached as
reusable authorization.

For other agents, use `nebartva-mcp-proxy` with upstream
`https://memory.example.com/mcp`, `--upstream-kind resource`,
`--identity-mode request-attestation`, and `--service-alias agent-memory`.
The signer must trust the runtime and service. Its optional agent allowlist is
centrally managed by Nebartva; the memory service has no agent admission list.
Unconfigured approved agents use UTC and get their own persistent namespace.
MCP protocol
requests also require attestations. After authentication alone, without a
grant, agents may call only MCP setup and schema discovery: `initialize`, the
2026-07-28 protocol's `server/discover` probe, `tools/list`, `skills/list`,
`resources/list`, `ping`, `notifications/initialized`, and `resources/read` of
`skill://` URIs. Every other MCP request, including every tool
call, requires the memory grant. MCP writes and deletes
must supply a stable `request_id`; REST mutations retain their existing
idempotency and revision requirements. Local policy still forbids foreign writes.

Enabling this mode requires a deployed authority, signer registration, service
credentials and approved grants. A deployment using only bearer credentials is
not Nebartva-integrated merely because the image supports the mode.

## License

AGPL-3.0-or-later; see [LICENSE](LICENSE). Files ported from OpenClaw
under `packages/memory-core/src/upstream` keep their MIT license
([LICENSE.openclaw](LICENSE.openclaw)); see [PORTING.md].
