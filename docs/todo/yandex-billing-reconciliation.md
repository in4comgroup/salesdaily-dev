# Yandex AI Studio billing reconciliation

Status: postponed.

The pilot imports public USD tariffs for YandexGPT Pro 5.1 and estimates the cost of new calls from usage tokens. SalesDaily uses those estimates for reporting and organization limits. Actual Yandex charges are unavailable in the usage ledger. Calls recorded before pricing was configured retain their original values.

When reconciliation is scheduled, compare estimates with Yandex Cloud Billing by billing account, folder, SKU and period. Account for billing currency, taxes, contract rates, discounts and any separately billed tools before comparing totals. Use [the Billing usage API](https://yandex.cloud/ru/docs/billing/operations/get-charges-via-api) or [a billing export](https://yandex.cloud/ru/docs/billing/operations/get-folder-report).

Establish whether the provider exposes a stable request-level billing identifier before populating `ai_usage_event.cost_actual_usd`. Where the billing source is aggregate, report reconciliation at that same level.

See [the migration runbook](../migrate/README.md#yandex-tariff-sync) and [the usage and cost spec](../specs/models/04-usage-and-cost.md#4-exact-cost-reconcile).
