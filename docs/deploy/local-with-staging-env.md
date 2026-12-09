# Run locally with a staging environment file

Run the current checkout against staging services while keeping the environment file outside the repository. From the repository root, install the dependencies with Node.js 22 and the same pnpm version used by the [staging build](../../Dockerfile).

```bash
corepack pnpm@10.34.6 install --frozen-lockfile
```

## Load the file in Bash

Use this command if the file consists of trusted Bash-compatible assignments. `source` executes the file as Bash code. Quote values that contain shell metacharacters, such as a database URL with `&`. Replace the path with the location of your file.

```bash
(
  set -a
  source "$HOME/path/to/staging.env" || exit 1
  set +a

  export BETTER_AUTH_URL='http://localhost:3000'
  export NEXT_PUBLIC_APP_URL='http://localhost:3000'
  unset NODE_ENV

  corepack pnpm@10.34.6 dev --hostname 127.0.0.1
)
```

The subshell keeps the staging variables out of the parent shell. Unsetting `NODE_ENV` lets Next.js select development mode.

## Load a dotenv file directly

Node.js can parse a dotenv file directly. Replace the path with the location of your file. The variables set before `node` override the file values.

```bash
NODE_ENV=development \
BETTER_AUTH_URL=http://localhost:3000 \
NEXT_PUBLIC_APP_URL=http://localhost:3000 \
NODE_OPTIONS="--max-old-space-size=8192 --dns-result-order=ipv4first" \
node --env-file="/absolute/path/to/staging.env" \
  ./node_modules/next/dist/bin/next dev --hostname 127.0.0.1
```

## Verify company web enrichment

Open `http://localhost:3000/clients` and sign in by email OTP with an existing staging account that can edit the test company. In its drawer, click «Заполнить из интернета» (Fill from the web). In the browser's Network tab, check that the local `POST /api/clients/<id>/profile` request with `{"action":"enrich"}` returns HTTP 200.

With the staging `DATABASE_URL`, successful enrichment can write to the staging company record and uses the configured AI credentials. Use a copy of the database to keep test writes isolated. If the PostgreSQL host is reachable only from the cluster, use a tunnel or a database endpoint reachable from your machine.
