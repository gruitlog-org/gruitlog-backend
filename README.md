# gruitlog-backend

gruitlog's API and database (Cloudflare D1). No address of its own: only
[gruitlog-bff](https://github.com/gruitlog-org/gruitlog-bff) reaches it, with a
shared key, and tells it who is asking. What gruitlog is:
[gruitlog](https://github.com/gruitlog-org/gruitlog).

- `src/organizations/`: the brewery, its details, and who may do what.
- `src/register/`: lists, recipes, deliveries, brews, finished lots, tracing
  (`router.ts` has every address). Only `ledger.ts` writes `stock_movements`.
- `src/excise/`: the rates and the calculation (`rules.ts`), the weekly return,
  the brewing declaration, the stock cards, and the tasks.

An installation has one brewery (`ORG_CREATION=single`), created by an address in
`INSTANCE_ADMIN_EMAILS`; everyone else is invited.

| Role | |
|---|---|
| `admin` | everything, users and settings included |
| `brewer` | records everything |
| `viewer` | reads |

## Run it

Everything at once: `node dev.mjs` in the `gruitlog` repo. By itself:

```sh
cp .dev.vars.example .dev.vars   # works as it is
npm ci
npm run db:local                 # the local database
npm run dev                      # http://localhost:8889
```

`npm test`, `npm run typecheck`. It runs on Node too: `npm run build:node`.

A change to the database is a new file in `migrations/` **and** the same in
`schema.sql`; a test compares the two. The Free plan allows 50 queries per
request: the tests count them (`src/query-budget.ts`).

## Where it comes from

Started from [arcanum-backend](https://github.com/arcanum-pos/arcanum-backend)
at `391fd1c`. A security fix there after that commit may be needed here too.

AGPL-3.0-or-later.
