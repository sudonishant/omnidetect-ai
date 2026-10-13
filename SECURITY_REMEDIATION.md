# Credential remediation — 13 October 2026

Set OPENROUTER_API_KEY on the backend. The helper and opt-in integration test now read environment configuration and never print key values. Browser user-supplied keys are held in memory for the current tab only; the legacy localStorage store is removed. A reload requires re-entry. Prefer the backend proxy over client provider access.

## Required owner actions

- Revoke/rotate all previously exposed provider credentials; removing source does not revoke them.
- Review provider usage, billing, account and database access logs.
- Coordinate cleanup of affected branches/tags/history. Old commits, cached views, clones, forks, releases and deployed bundles may retain credential material.
- Redeploy/rebuild affected applications after configuring rotated server-side secrets. Never restore old credentials to source.
- Use dummy test fixtures and secret scanning/push protection. Base64 or splitting a credential is not protection.

No credential values are recorded in this document. Git history has not been rewritten by this source-cleanup commit.
