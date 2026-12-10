# Replace CRM v1 with CRM v2 in the development cluster

The existing Kubernetes namespace `salesdaily`, Service `crm`, ingress, PostgreSQL instance and h3llo S3 endpoint serve CRM v2 after this deployment. **Discard the existing v1 application database and recreate it under the same name.** Import CRM v2 from Neon and copy its files from R2. Development downtime is acceptable. The Neon dump defines the point in time imported into this environment.

## Implementation status

| Area | Ready or remaining work in this repository |
| --- | --- |
| PostgreSQL client | Implemented with `pg.Pool` and transactional batch writes. Migrations through `0055`, ordered writes and rollback on a failed write were tested on an empty local PostgreSQL 16 instance. The target restore still needs to be exercised. |
| Object storage | Implemented with path-style S3 access. Supply `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and `S3_BUCKET`. Region defaults to `us-east-1`. Copy and verify the R2 objects before using the target bucket. |
| AI | Port the v1 Yandex integration to the v2 adapter registry. Register models, prices and process assignments, including overrides in the imported DB. Verify text streaming, tool calls, structured output, search, image/PDF processing, voice and organization budget accounting. Disable features the selected profile cannot serve. |
| Background jobs | The three [Kubernetes CronJobs](../../deploy/k8s/cronjobs.yaml) use synchronous POST requests to the internal Service. Vercel GET requests still queue the daily and topics workflows. |
| Image and release | The Dockerfile builds the v2 standalone server and packages its Drizzle migrations. GitHub Actions publishes to GHCR and deploys the selected image by digest. See the release procedure below. |

Complete these application changes and build the v2 image before taking down v1. The v1 implementation and cluster-specific notes are in the sibling repository under `ru-crm-v1-ap/docs/deploy/`, `deploy/k8s/app/` and `.github/workflows/`.

## Build and deploy the image

The [build-and-deploy workflow](../../.github/workflows/dev.yml) uses the GitHub Environment `dev` in the **v2 repository**. Set its variable `NEXT_PUBLIC_APP_URL` to the public HTTPS origin and its secrets `KUBE_SERVER`, `KUBE_CA_DATA` (base64) and `KUBE_TOKEN` from the existing deployer. The cluster's `ghcr-pull` credentials need read access to the new repository's GHCR package. Application credentials come from the existing `salesdaily/crm-env` Secret.

1. A push to `main` builds and publishes `ghcr.io/<owner>/<repo>:dev-sha-<short-sha>`. To build a branch manually, open **Actions → build-and-deploy → Run workflow**, select the branch, enable **build** and clear **deploy**.
2. For the first deployment, complete the database and storage steps below and configure the target Secret. A deploy runs the v2 Drizzle migrator against its `DATABASE_URL`.
3. Run the workflow on the same branch with **deploy** enabled. Leave **tag** empty to select that commit's image, or enter an existing release tag. A migration Job uses the same image digest as the web pods. If the Job fails, the workflow stops before updating the application.
4. The workflow patches the `app` container on the existing `salesdaily/crm` Deployment, waits for rollout and checks `/api/health` over HTTPS. A Deployment scaled to zero for the first restore starts with two replicas. Existing nonzero replica counts are preserved. Scheduling of the background pipelines is a separate step below.

## 1. Export the v2 data

Use the direct Neon connection, PostgreSQL 17 client tools for the documented PG17 servers, and a private directory outside the checkout. For a PG18 dump client targeting PG17, add `--no-statistics`. The shell examples assume Bash. Supply connection strings through the operator's environment.

```bash
set -euo pipefail
umask 077
transfer_dir=$(mktemp -d)
pg_dump --dbname="$NEON_DIRECT_URL" --format=custom --no-owner --no-privileges \
  --schema=public --schema=drizzle --file="$transfer_dir/v2.dump"
pg_restore --list "$transfer_dir/v2.dump" > "$transfer_dir/archive.list"
grep 'TABLE DATA drizzle __drizzle_migrations ' "$transfer_dir/archive.list"
grep -vE ' SCHEMA - public | COMMENT - SCHEMA public ' \
  "$transfer_dir/archive.list" > "$transfer_dir/restore.list"
```

The archive must contain both the CRM tables and the Drizzle journal. The restore list skips ownership-sensitive entries for the existing public schema. Schema-filtered dumps require the target extensions to be available separately. Retain the v2 `CREDENTIALS_ENCRYPTION_KEY` for the encrypted source credentials in the dump.

## 2. Replace the target database

Suspend the v1 daily CronJob, finish or stop any running v1 Jobs, and scale the v1 Deployment to zero. Wait for its pods to terminate. This releases the application connections and prevents writes from v1 while the database is rebuilt.

Use the managed PostgreSQL administration connection to the maintenance database for the following commands. Set `TARGET_DB_NAME` to the existing **v1 application database** and `TARGET_DB_OWNER` to its intended owner. The database service, roles and other databases on the instance remain in use. The documented PG17 locale supports Cyrillic case folding and search.

```bash
psql "$TARGET_MAINTENANCE_URL" -X -v ON_ERROR_STOP=1 \
  -v target_db="$TARGET_DB_NAME" -v db_owner="$TARGET_DB_OWNER" <<'SQL'
DROP DATABASE :"target_db" WITH (FORCE);
CREATE DATABASE :"target_db" OWNER :"db_owner"
  TEMPLATE template0 ENCODING 'UTF8'
  LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8'
  LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8';
SQL
```

If the managed application role lacks database creation rights, use the h3llo administrative account or provider console for the same replacement. Use a TLS connection as the intended application schema owner for restore. Set `TARGET_PG_URL` to the recreated database. Use a libpq-compatible TLS mode and the trusted CA.

```bash
psql "$TARGET_PG_URL" -X -v ON_ERROR_STOP=1 \
  -c 'CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public' \
  -c 'CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public'
```

A Neon archive can include column options such as `ALTER COLUMN id SET (pg_attver=92594448)` inside the table definition. The target rejects this option. Keep the table definition and remove these standalone statements from the pre-data SQL. Render all three sections locally before opening the target transaction. Allow enough temporary space for the uncompressed SQL. If an earlier restore failed with `--single-transaction`, resume here using the existing archive, restore list and target database.

```bash
set -euo pipefail
archive="$transfer_dir/v2.dump"
opts=(--no-owner --no-privileges --use-list="$transfer_dir/restore.list")
pg_restore "${opts[@]}" --section=pre-data --file=- "$archive" |
  sed -E '/^ALTER TABLE ONLY .+ ALTER COLUMN .+ SET \(pg_attver=[0-9]+\);$/d' \
  > "$transfer_dir/pre.sql"
pg_restore "${opts[@]}" --section=data --file="$transfer_dir/data.sql" "$archive"
pg_restore "${opts[@]}" --section=post-data --file="$transfer_dir/post.sql" "$archive"
psql "$TARGET_PG_URL" -X -v ON_ERROR_STOP=1 --single-transaction \
  -f "$transfer_dir/pre.sql" -f "$transfer_dir/data.sql" -f "$transfer_dir/post.sql"
```

The full restore includes the application schema, data and migration history in `drizzle.__drizzle_migrations`. When the Neon snapshot already includes every migration required by the v2 image, the database is ready for that release. Continue with step 3.

If a later v2 release requires migrations that were absent from the Neon snapshot, apply them to the target with `pnpm db:migrate` before deploying that release. See the [v2 database migration workflow](../specs/db-migrations/workflow.md).

## 3. Copy files and configure v2

1. Configure private rclone remotes for source R2 and target h3llo S3. Set `R2_SOURCE` and `H3LLO_TARGET` to their respective `remote:bucket` paths. Copy into the bucket configured for v2 with `rclone copy "$R2_SOURCE" "$H3LLO_TARGET"`. Verify the copied content with `rclone check "$R2_SOURCE" "$H3LLO_TARGET" --one-way --download`. Preserve object keys used by database rows, including parsed markdown, original documents, chat uploads and avatars.
2. Update the application Secret from the full v2 environment. Include the recreated database URL, pool limit, v2 encryption key, better-auth secret and URL, Nylas credentials for email OTP, S3 credentials, cron secret and the keys required by the selected AI profile. Set public client URLs when building the image. Check the public domain used by invitations, guest order links and Telegram webhooks.
3. Apply the v2 AI configuration and model assignments to the imported registry. Move each active Telegram bot webhook to the v2 domain when its handler is ready. If another v2 deployment uses the same mailboxes, bots or delivery recipients, choose one active processor for those integrations to prevent duplicate messages.

## 4. Deploy and check the development environment

Deploy the tested v2 image through the existing app Service and ingress. Start with the CronJobs suspended. Verify the following through the public hostname and the new pods.

- **Database** — compare counts for organizations, users, companies and deals with the Neon export. Inspect the migration journal and test Cyrillic company search.
- **Login and files** — sign in using an actual email OTP. Open an imported document and avatar. Upload a new document and download it again.
- **AI and background work** — stream a chat answer, run a tool-assisted request and check usage against the organization budget. Run each job once and inspect its completion and application run records.
- **Schedules** — enable the jobs on the schedules declared in the [CronJob manifest](../../deploy/k8s/cronjobs.yaml). Configure each CronJob to forbid overlapping runs. Retire the corresponding Vercel schedules if they process the same live sources.

Remove the private transfer directory with the CRM dump after verification. Future schema changes follow the [v2 database migration workflow](../specs/db-migrations/workflow.md).

## Enable v2 background jobs

For the result each job produces, its required settings and a read-only check of the live schedules, see [Background jobs](../docs/background-jobs.md).

Deploy the v2 image with the synchronous cron routes first. The app container and jobs both read `CRON_SECRET` from `salesdaily/crm-env`. Ensure this deployment owns scheduling for the sources and recipients it processes.

Validate and apply the manifests. They update the existing `crm-daily-pipeline` and create the topics and notification jobs. All three are suspended on apply.

```bash
kubectl apply --dry-run=server -f deploy/k8s/cronjobs.yaml
kubectl apply -f deploy/k8s/cronjobs.yaml
kubectl -n salesdaily get cronjobs
```

Run one job at a time to verify the application result while the schedules remain paused.

```bash
for cron in crm-daily-pipeline crm-topics-pipeline crm-notifications; do
  job="${cron}-check-$(date +%s)"
  kubectl -n salesdaily create job "$job" --from="cronjob/$cron" || break
  kubectl -n salesdaily logs -f "job/$job" --pod-running-timeout=5m || break
  kubectl -n salesdaily wait --for=condition=complete "job/$job" --timeout=30s || break
done
```

The daily and topics responses include the run ID for the corresponding application journal. A non-success pipeline status produces HTTP 500, and topics produces HTTP 409 if another run is still in progress. The notification response includes the organization and check failure counts. Use the job and app logs to diagnose failures before enabling the schedules.

```bash
for cron in crm-daily-pipeline crm-topics-pipeline crm-notifications; do
  kubectl -n salesdaily patch cronjob "$cron" --type=merge -p '{"spec":{"suspend":false}}' || break
done
kubectl -n salesdaily get cronjobs
```

Reapplying the manifest restores `suspend: true`. The current schedules use UTC. Each CronJob has `concurrencyPolicy: Forbid` and a ten-minute starting deadline.
