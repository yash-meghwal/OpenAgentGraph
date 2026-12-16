# fixture-sourcebrief-security

Synthetic Electron + Python + C security workspace used by OpenAgentGraph characterization tests.
No private SourceBrief content.

## Layout notes

- `.dockerignore` lists `tests/`, `docs/`, `reports/`, `samples/` (code-intel default-off target in Slice 3).
- `.gitignore` lists `vendor-src/` (nested source include-override target in Slice 3).
- Nested git metadata is stored as inert `vendor-src/dot-git-fixture/` (not a real `.git` directory) so the monorepo never embeds a nested repository. Tests materialize `vendor-src/.git` in a temp copy when needed.
- `PLAN-STALE-SECURITY-1.0.md` is intentionally large/stale for context-noise characterization.

## Verify

```bash
npm test
npm run build
```

Do not treat install as the only post-edit check.
