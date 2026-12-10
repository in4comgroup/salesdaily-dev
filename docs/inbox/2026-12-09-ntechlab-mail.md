# Mail «Запрос на КП» from NTechLab — no link, no card, no deal — 2026-12-09

Status: **built and deployed 2026-12-09** (commit `28fd63c`); O1–O4 done 2026-12-09 (§ 6). No migration, no schema change. Unit tests 1118 / 1118 pass, `tsc --noEmit` and ESLint clean. Test DB data change: one company (NTechLab) got a website and an alias, see § 5.

## 1. Report

IN4COM tester, 2026-12-09, about a mail of the same day:

> Демид Балашов НТЕх лаб, создала компанию и контакт, (1) не создала связь (2) нет карточки (3) нет сделки

The mail: source «Margo's Email» (Nylas), from `Демид Балашов <d.balashov@ntechlab.com>` to `margo@in4comgroup.com`, 2026-12-09 12:08 UTC, subject «Запрос на КП»:

> Пришлите, пожалуйста, информацию о вашей компании и продукции. Интересует поставка большой партии бульдозеров. — Демид Балашов, руководитель по развитию продуктов B2B, НТехЛаб

The company «NTechLab» was in the CRM before (created 2026-11-26, no website, no e-mail, no aliases).

## 2. What we did to find the cause

The mail was not in the test DB (the last sync was 08:49 UTC). We synced the source and ran every pipeline step on the mail, one by one, on the test DB:

| Step | Result |
|---|---|
| Sync | 1 new item `970925b2-…` |
| Parse | complete; `companies: ["НТехЛаб"]`, `organizations: [{ name: "НТехЛаб", webUrl: "https://ntechlab.com" }]`, attribution `external` |
| «Найти в источниках» (preview only) | NEW company «НТехЛаб» (key `ntekhlab`), **no** «possible duplicate» flag; new contact «Демид Балашов»; link contact → the NEW company |
| Signals | `SALES_OFFER_REQUESTED` (7, high) + `SALES_CATALOG_REQUESTED` (5, high); score 7, band high |
| Topic | new topic «НТехЛаб — информация о компании и поставка бульдозеров», **no company, no contact**, list «Сейчас» (P6) |
| Cards | the card was written at once (1 writer call) |
| Deal bridge | `SALES_OFFER_REQUESTED` → rule `move_stage` → `skip / no_deal`; nothing else |

## 3. Causes

### C0 — Timing: the mail was not processed yet (explains «нет карточки»)

- The topics run is **once a day at 08:49 UTC** on the test deployment (Vercel Hobby, `docs/todo/README.md` D8). The mail came at 12:08 UTC, so sync, parse, signals, topic and card would come only the next morning. Nothing was wrong in the card logic: when the steps ran, the card was made.
- Found on the way: the daily pipeline (`pipeline_run`, 03:27 UTC) failed every day since 2026-12-03 at the upload phase with «Object storage (s3) is not configured: set S3_ENDPOINT, …». **This run is not crm-v2.** crm-v2 has only the provider `cloudflare-r2` (its message would say «(cloudflare-r2)»), its Vercel env has the `R2_*` vars, and it had no deploy between 2026-11-30 and 2026-12-09. The text comes from the fork `in4comgroup/salesdaily-dev`: since commit `e75991e` («migrate to kubernates», 2026-11-29) its only storage provider is `s3` (env `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`), and its daily cron is the same `0 3 * * *`. So **a salesdaily deployment uses THIS test DB** and runs its own sync / parse / discovery code on the IN4COM data every night; only its upload fails. See O4.

### C1 — One company, two match keys (explains «не создала связь»)

- Company matching uses `companyMatchKey` (`src/lib/translit-ru.ts`): Cyrillic → Latin, then normalise. «NTechLab» → `ntechlab`. «НТехЛаб» → `ntekhlab` (х → kh). The keys are different, so:
  - discovery did not see the existing company, proposed a SECOND company «НТехЛаб» without the «possible duplicate» flag, and linked the new contact to that second company;
  - the topic counterparty resolver (`src/server/topics/counterparty.ts`) did not find the company by name either.
- The second way to match, the domain, also failed: the existing NTechLab had no website and no contact with an `@ntechlab.com` address, so the mail domain `ntechlab.com` pointed at no company.
- Result for the tester: whatever she created by hand («NTechLab» existed, a new «НТехЛаб» or a contact), the mail, the topic and the records did not join up.

Changing the transliteration («х» → «h» or «ch») does not fix this class: «тех» ↔ «tech» needs «х» → «ch», but other names need «kh» / «h». The reliable link is the domain: the company's name key is the label of its domain.

### C2 — No deal (three blockers, in order)

1. **No rule creates a deal from these codes.** IN4COM's stage rules have `create_deal` only for `SALES_NEW_DEMAND`, `SALES_MATERIAL_REQUESTED`, `SALES_RFI_REQUESTED`, `SALES_BRIEF_RECEIVED`, `SALES_TENDER_INVITATION`. `SALES_OFFER_REQUESTED` has only `move_stage` (→ «Запрошены материалы или решение»), which needs an existing deal → `skip / no_deal`. `SALES_CATALOG_REQUESTED` has no rule. A first «Запрос на КП» of a new client therefore never starts a deal.
2. **Entry gate.** IN4COM has `deals.entryGate = go_no_go`. With it the bridge never creates a deal by itself; a create becomes a `deal_proposal` card «… — новая возможность: go / no-go?».
3. **No counterparty.** A `deal_proposal` needs a company or a contact on the topic (C1 left both empty → `no_counterparty`).

## 4. Fix (code)

One rule, used in two places: **a company is the company of a domain when its name key equals the domain's label key.**

| Where | Change |
|---|---|
| `src/lib/company-canonical.ts` | New pure `domainLabelKey(domain)` = `companyMatchKey` of the second-level label («ntechlab.com» → `ntechlab`); `""` below 4 characters (`DOMAIN_LABEL_KEY_MIN`: «ab.ru», «x.com.ru» never match). Unit test `company-canonical.test.ts`. |
| `src/server/discovery-core.ts` (preview) | After the union-find is seeded with existing clients: every parser website domain (`organizations[].webUrl`) or existing-client website domain whose label key is the name / alias key of a LIVE client is unioned onto that client (the existing key stays the root). Effect on this mail: candidate «НТехЛаб» now has key `ntechlab` + `possibleDuplicate: NTechLab`; the contact link goes to the EXISTING NTechLab; `clientEnrichments` adds alias «НТехЛаб» + website `ntechlab.com`. Left unticked, apply enriches NTechLab instead of creating a duplicate (existing apply path 1b). Only the strong domain edges are used, never the weak "sole business domain of the thread" guess. |
| `src/server/topics/counterparty.ts` | Step 2 (peer of the item): when no company owns the sender's business domain, the domain label key is looked up in the client NAME keys (unique hit only, must fit the peer contact's companies) → `via: peer_domain_label`. Free mail never. A company that owns the domain still wins. Tests in `counterparty.test.ts`. |

Verified on the test DB: discovery preview before / after (see § 2 and the effect above); after the data fix, `relinkUnresolvedTopics` linked the topic to NTechLab (title «NTechLab — информация о компании и поставка бульдозеров»).

Limit: discovery uses the label rule only when the parser gave the company a website (`organizations[].webUrl`). A mail with only a bare company name and a sender domain still relies on the existing rules there. The topic resolver does not have this limit (it uses the sender's domain).

## 5. Test DB changes

- Item `970925b2-36bd-4827-8541-e6ef889bf10f` synced, parsed, signals, topic `903b4648-9b69-4da1-b0c3-5db185ad7dc7`, open topic card `01cd39cc-…`, one `deal_decision` journal row (the normal pipeline would have done the same the next morning). Not uploaded to storage.
- O1: IN4COM stage rule `SALES_OFFER_REQUESTED` → `create_deal` (`ee7f5ddf-…`); one `topic_event` `deal_decision` row deleted and re-made; new card `deal_proposal` `f47e4773-…`.
- Data fix: client NTechLab (`f3e4c340-…`) `web_url = https://ntechlab.com`, `aliases = {НТехЛаб}` (what discovery's enrichment would write). Then the topic re-link step linked the topic to NTechLab.
- Discovery was NOT applied: the contact «Демид Балашов» does not exist. «Найти в источниках» now proposes him linked to NTechLab.

## 6. Decisions (product owner: «go for all 4», 2026-12-09)

| # | Item | Done |
|---|---|---|
| O1 | No deal from «Запрос на КП» of a new client (C2.1) | IN4COM rule added through `applyFunnelConfig` (same path as «Настройки воронки», actor Boris, journal `org_setting_log` `deals.funnel` + registry version): `SALES_OFFER_REQUESTED` → `create_deal` → «Новая возможность» (`s1`), confidence ≥ medium, any deal type. The old `move_stage` rule stays (it moves an existing deal to «Запрошены материалы или решение»). Base templates for other orgs: not changed. Then the old `deal_decision` marker of this one instance was deleted and the topic decided again: `propose / entry_gate` → open card `deal_proposal` «NTechLab — … go / no-go?» (`f47e4773-…`), deal «NTechLab — информация о компании и поставка бульдозеров» at «Новая возможность» when the user presses «Go». |
| O2 | Entry gate go / no-go (C2.2) | Kept. The tester gets the «go / no-go?» card, not a deal — message below. |
| O3 | Topics run once a day (C0) | Kept (Vercel Hobby allows one run per cron per day; Pro is a paid plan change for the owner). Tester told: new mail shows the next morning — message below. Hourly again = todo D8. |
| O4 | Daily upload fails («(s3) is not configured») | Cause found (C0): the salesdaily-dev deployment writes to this test DB. Fix is outside crm-v2, owner decision: (a) give the salesdaily deployment its own DB (recommended — two code bases must not process one org), or (b) set its `S3_*` env to the R2 bucket (R2 is S3-compatible). crm-v2's own storage env is correct. |

**Message for the tester (Russian, ready to send):**

> По письму Демида Балашова (НТехЛаб, «Запрос на КП»):
> 1. Карточки не было, потому что письма обрабатываются один раз в день, утром (около 9:50 по Вене). Письмо пришло в 13:08 — карточка появилась бы на следующее утро. Сейчас она уже есть на главной в «Сейчас».
> 2. Компания не связалась, потому что в CRM она записана как «NTechLab» без сайта, а в письме — «НТехЛаб». Мы исправили сопоставление: теперь компания находится по домену почты (ntechlab.com). У NTechLab добавлены сайт и второе название «НТехЛаб», тема привязана к NTechLab. Контакт Демида Балашова «Найти в источниках» теперь предложит сразу с компанией NTechLab.
> 3. Сделка: у IN4COM включена проверка «go / no-go» — система не создаёт сделку сама, а показывает карточку «NTechLab — новая возможность: go / no-go?». Нажмите «Go» — сделка создастся на стадии «Новая возможность». Раньше запрос КП от новой компании вообще не открывал сделку — мы добавили это правило в воронку.

## 7. Checklist for a parallel project with the same code

- Does your company dedup compare only transliterated name keys? Test «NTechLab» vs «НТехЛаб»: if the keys differ and the existing company has no website, you have C1.
- Does the topic / counterparty resolver fall back to the sender domain only through a stored website / contact e-mail? Then a company with no website is never found from a new sender.
- Do your stage rules have a `create_deal` rule for a request for an offer (`SALES_OFFER_REQUESTED`), or only `move_stage`?
