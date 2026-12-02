# Kubernetes and Yandex cutover checklist

Status as of 2026-12-02. All three Kubernetes CronJobs returned `ok: true` when run manually. The target buckets accept new writes.

## Kubernetes acceptance

- [ ] Confirm `SUSPEND=False` for all three CronJobs. After the first scheduled runs at 03:00, 08:00, and 09:00 UTC, check that `LAST SCHEDULE` advanced and each corresponding Job reached `1/1` completions. If Vercel schedules process the same live sources or notify the same recipients, disable the duplicate schedules before letting Kubernetes take over. [Background job rollout](../deploy/README.md#enable-v2-background-jobs)
- [ ] Compare organization, user, company, and deal counts with the Neon snapshot. Verify the Drizzle migration journal. Through the public hostname, sign in with email OTP and test Cyrillic company search. [Development deployment checks](../deploy/README.md#4-deploy-and-check-the-development-environment)
- [ ] Open a document and an avatar imported from the previous environment to confirm that the original object keys still resolve. Upload and download a new document through the app if this round trip has yet to be verified. [File migration](../deploy/README.md#3-copy-files-and-configure-v2)
- [ ] If Telegram is in use, verify that each active bot webhook points to the new public hostname and accepts an incoming message. [Integration cutover](../deploy/README.md#3-copy-files-and-configure-v2)

## Yandex acceptance and Vercel retirement

- [ ] Review explicit process assignments, the default gateway, fallback models, and the chat model picker. Resolve any required process without a compatible Yandex model before disabling Vercel. [Migration plan](../migrate/README.md#шаги-внедрения-и-переключения)
- [ ] In «Использование ИИ» (AI Usage), confirm that representative new calls use the `yandex` gateway. For models with configured rates, confirm that estimated costs count toward the organization limit. Actual Yandex charge reconciliation is postponed. [Tariff sync](../migrate/README.md#yandex-tariff-sync) · [Billing reconciliation TODO](yandex-billing-reconciliation.md)
- [ ] Run `pnpm chat:eval` on a dedicated test organization with sufficient AI budget and apply the acceptance thresholds from the [migration plan](../migrate/README.md#шаги-внедрения-и-переключения).
- [ ] Save the gateway configuration, model assignments, and image digest for rollback. Once acceptance passes, disable the Vercel AI gateway if it is still enabled. Over a full scheduled cycle, verify that model calls, catalog sync, and cost reconciliation make no Vercel AI Gateway requests. Keep the key available during the rollback period. After that period, remove it from active environments and revoke it once its other consumers have been ruled out. [Migration plan](../migrate/README.md#шаги-внедрения-и-переключения) · [Rollback](../migrate/README.md#откат)
