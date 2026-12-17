# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub's private
vulnerability reporting:

<https://github.com/carlos-sarmiento/agent-memory/security/advisories/new>

Do not open a public issue for a vulnerability. Include the affected version
or commit, a description of the problem, and steps to reproduce it if you have
them. You will get an acknowledgement, and a fix will be published as a new
release.

## Supported versions

Only the latest commit on `main` and the most recent image
(`ghcr.io/carlos-sarmiento/agent-memory:latest`) receive security fixes.

## Deployment notes

- The dashboard trusts identity headers only from `browser.trusted_proxy_ips`.
  The reverse proxy must strip client-sent copies of every configured identity
  header; see "Dashboard authentication" in the README.
- Never expose the admin listener; it binds to loopback by design.
