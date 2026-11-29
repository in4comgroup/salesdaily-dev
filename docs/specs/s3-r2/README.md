# Object storage (S3-compatible) specs

Generic, provider-neutral object storage for the files the app keeps outside
the database (parsed-source markdown, user avatars; since 2026-11-15 the
original document files, since 2026-11-16 the AI chat uploads — see
[01-architecture.md](01-architecture.md) §7 for the key layout). The application now uses the four S3 environment variables documented in [operations](../../docs/operations.md). The documents below record the original R2 implementation and migration design. Existing object keys and database fields also apply to the S3 deployment.

## Documents

| File | Content |
| --- | --- |
| [01-architecture.md](01-architecture.md) | Layers, interfaces, provider registry, configuration, errors, boundaries, how to add a provider |
| [02-migration-and-rollout.md](02-migration-and-rollout.md) | Current state before the change, Phase 1 changes, legacy names, Phase 2 plan, testing |

## Terms

| Term | Meaning |
| --- | --- |
| Object storage | A bucket of objects (key → bytes + content type), reached through the S3 API |
| Provider | One S3-compatible service and its specifics (endpoint rules, env vars, quirks). Today: `cloudflare-r2` |
| Core | The provider-neutral S3 client code (`src/server/storage/s3/`) |
| Business API | The functions business code calls (`@/server/storage`) |
