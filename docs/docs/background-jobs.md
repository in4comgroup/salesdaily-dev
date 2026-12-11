# Background jobs

## Which job produces each result?

| Expected result | Kubernetes CronJob | When it happens |
| --- | --- | --- |
| New mail appears in Sources and is parsed | `crm-daily-pipeline` or `crm-topics-pipeline` | Enable «Авторазбор» (Auto parse) on the active source. The daily job processes the backlog across organizations. The topics job also fetches and parses recent items for organizations in «Тень» (Shadow) or «Включено» (On) mode. |
| A company, contact or link appears in the CRM | Either pipeline, after parsing | Enable «Создавать компании и контакты автоматически» (Create companies and contacts automatically) for the organization. Each run applies the default selection from «Найти в источниках» (Find in sources). Possible duplicates and low-confidence candidates stay available for manual review. |
| A topic or topic card appears for a member | `crm-topics-pipeline` | The run extracts signals, resolves topics, runs CRM checks and evaluates which topics need attention. Eligible topics get a card. Members see the results in On mode. |
| A deal proposal, deal update or topic digest appears | `crm-topics-pipeline` | After the card phase, the job evaluates the organization's funnel rules and deal state. With a go/no-go entry gate, a qualifying new opportunity goes to a member for approval. Delivery then sends eligible topic digests and Telegram pushes according to the organization's and member's settings. |
| A task reminder, AI limit notice or source failure notification appears | `crm-notifications` | The job checks conditions for every organization, regardless of topics mode. It also delivers eligible Telegram copies held outside working hours and purges expired notifications. |
| AI model prices and usage costs are refreshed | `crm-daily-pipeline` | The daily job also ingests due AI chat segments as source items, applies chat and Telegram retention rules, and uploads parsed source items to object storage. |

To shorten the wait from incoming mail to a topic card, adjust the **topics** schedule. Its intake can fetch the mail and pass it to the signal, topic and card phases in the same run. Intake skips source processing while a recent daily run is in progress. Per-run limits can leave eligible items for a later run. [Topics intake](../../src/server/topics/intake.ts) · [Phase order](../../src/server/topics/phases.ts) · [Processing limits](../../src/server/orchestration/config.ts)

## Check the active schedule and last successful run

The Kubernetes manifest defines the schedules and time zone. Applying it enables scheduled runs for all three jobs (`suspend: false`). Inspect the live cluster to see which jobs are enabled and when each last ran successfully. [CronJob manifest](../../deploy/k8s/cronjobs.yaml) · [Rollout and activation](../deploy/README.md#enable-v2-background-jobs)

```bash
kubectl -n salesdaily get cronjob crm-daily-pipeline crm-topics-pipeline crm-notifications \
  -o 'custom-columns=JOB:.metadata.name,SCHEDULE:.spec.schedule,TZ:.spec.timeZone,SUSPENDED:.spec.suspend,LAST_START:.status.lastScheduleTime,LAST_SUCCESS:.status.lastSuccessfulTime'
```

For a specific run, inspect its Kubernetes Job log. The daily and topics responses include the run ID for the `pipeline_run` or `topics_run` journal. Use that ID to check phase results when a job finished but an expected record is missing. The notifications response reports organization and check failure counts. [Job logs and responses](../deploy/README.md#enable-v2-background-jobs)

On Vercel, the scheduler uses the routes and schedules declared in the Vercel configuration. Kubernetes calls the routes directly through the in-cluster Service. [Vercel configuration](../../vercel.ts) · [Deployment operations](./operations.md#deployment-vercel)
