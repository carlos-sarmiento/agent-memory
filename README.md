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
internal session-export/flush routes. The admin listener uses a separate
credential and binds only to loopback.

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

## MCP access for other agents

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
`["https://agents.example"]`. This checks origins; it does not enable browser
CORS or replace authentication. Non-browser agent clients normally omit Origin.
Terminate HTTPS at the deployment's reverse proxy. The agent runtime continues to use REST.

## Container packaging

Build the image from the repository root with `docker build .`. Run
`pnpm check` separately before merging changes.

The image uses floating Node base tags. It runs with an arbitrary non-root UID
and non-zero GID, keeps `/app` read-only, and writes only to configured data and
cache locations. Mount the YAML at `/config/memory.yaml` and credentials at the
paths named by that YAML. Mount data at `/var/lib/memory` and cache at
`/var/cache/memory`; bind-mounted directories must be writable by the runtime
identity.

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

## Implementation status

The core storage, search, dreaming, restoration and live harness gates passed.
MCP is an additional transport; its integration tests exercise the official SDK
and the container validator exercises the shipped image.

[PORTING.md]: PORTING.md
