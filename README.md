# Shared memory service

External Markdown memory for named harness agents. All sessions of one harness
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

## Container packaging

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
search, a Git snapshot and a container restart, then removes its resources.
Long-running host deployments belong in your own deployment tooling.

The container CLI is `/app/dist/cli.js`. Commands include `status`, `reindex`,
`snapshot`, `dream --agent NAME`, `get --agent NAME --path PATH`, and
`import --agent NAME --source PATH [--trust-owner]`; every command also takes
`--config PATH`. Import reads a service-local path and defaults to untrusted
provenance.

## Implementation status

The implementation is still undergoing upstream fixture, live provider and
full-stack validation. It is not yet an end-to-end completion claim.

[PORTING.md]: PORTING.md
