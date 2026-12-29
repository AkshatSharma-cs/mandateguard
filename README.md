# MandateGuard

**Let AI shop. Keep the final say.**

MandateGuard is a purchase authorization gateway for AI shopping. Search across stores, compare offers and set the rules an assistant must follow. MandateGuard checks the evidence and explains what qualifies for your approval, what is blocked and what needs more evidence.

[Try the live app](https://mandateguard-demo-f3i9.onrender.com/app/) · [Play the 15-second demo](https://mandateguard-demo-f3i9.onrender.com/app/media/MandateGuard-15s-wide.mp4) · [How it works](#how-it-works)

[![Play the 15-second MandateGuard demo about a wireless mouse with a $25 limit](web/public/media/wide.jpg)](https://mandateguard-demo-f3i9.onrender.com/app/media/MandateGuard-15s-wide.mp4)

**Why block a $21.25 mouse with a $25 budget?** The shopper excludes add-ons. A $6 warranty breaks that rule and raises the total to $27.25. MandateGuard blocks approval and explains both reasons. An assistant can propose the offer, but only the shopper can authorize it.

## Try it in a minute

1. Open Shop and search for **Wireless mouse under $20**. [Open Shop](https://mandateguard-demo-f3i9.onrender.com/app/)
2. Compare up to three offers, check seller and price evidence, or filter by retailer.
3. Open **Mandates** to review and confirm a shopping request. Use **Activity** to inspect recorded decisions. Mandates and Activity support temporary guest sessions.

## How it works

A **mandate** is a set of purchasing rules confirmed by the shopper. For example, “under $20” excludes $20.00, while “up to $20” includes it. An item-price limit and a shipping-inclusive total limit answer different questions.

```mermaid
flowchart TD
    UI["React and TypeScript frontend"] --> API
    subgraph Backend["Node.js and Express backend"]
        API["Application API"] --> Discovery["Product discovery"]
        API --> Mandate["Shopper-confirmed mandate"]
        Discovery --> Evidence["Evidence normalization"]
        Evidence --> Policy["Deterministic authorization engine"]
        Mandate --> Policy
        Policy -->|"Eligible offer + shopper approval"| Snapshot["Signed approval snapshot"]
        Policy --> Audit["Audit and reconciliation"]
    end
    Discovery <--> Channel3["Channel3"]
    Discovery <-.-> Shopify["Optional Shopify integration"]
    Snapshot --> DB[("PostgreSQL persistence")]
    Snapshot -.-> PayPal["Optional PayPal Sandbox checkout"]
    PayPal -.->|"Payment outcomes and verified webhooks"| Audit
    Audit --> DB
```

| Stage | What MandateGuard checks |
| --- | --- |
| Discovery | Product relevance, retailer restrictions, price and availability. A search match alone cannot authorize a purchase. |
| Evidence | Track field-level provenance and flag stale, missing or conflicting evidence. Listing extraction runs in a no-tools model step. |
| Decision | Evaluate the proposed terms and return a match, a block or a request for more evidence. |
| Approval | Bind the shopper’s consent to the reviewed offer. Changed terms require another check. |

## Engineering highlights

- **Deterministic authorization.** The policy engine makes the decision from shopper-confirmed rules and evidence. Model output can contribute evidence and has no authority to grant approval.
- **Merchant and seller verification.** Verify the merchant website and the seller separately. A marketplace listing may come from a third-party seller with different trust evidence.
- **Single-use purchase approvals.** An immutable, signed snapshot binds the approval to the exact offer and mandate version. Checkout revalidates both before reserving the approval.
- **Concurrency-safe payment reservations.** PostgreSQL transactions reserve work atomically, and stable idempotency keys protect retries from duplicate payment requests.
- **Webhook reconciliation.** Verify incoming PayPal webhooks, deduplicate by event ID and reconcile uncertain outcomes against provider state.
- **Hash-linked audit history.** Each event links to the previous event in its chain so changes or gaps can be detected. Application and registry administration events are tracked separately.

## Security and reliability

- **Guest access** uses temporary, server-side sessions with a 12-hour limit. Expiry ends access. Financial and audit records may be retained.
- **Account protection** includes scrypt password hashing, hashed session tokens, HttpOnly session cookies, CSRF checks and rate limiting.

## Availability

| Status | Scope |
| --- | --- |
| Implemented | Product comparison, shopper-confirmed mandates, policy evaluation, approval and audit history. The PostgreSQL migration is complete. |
| Public on Render | The app uses Neon PostgreSQL, live Channel3 discovery and replay-mode LLM configuration. Public payment execution is disabled. **Open at store** hands the shopper to the retailer. MandateGuard does not execute external merchant purchases. |
| Independently verified locally | PayPal Sandbox with a controlled $14.99 order. Sandbox transfers no real funds and ships no goods. |
| Optional integrations | Shopify catalog authentication is implemented and disabled in production. Direct Amazon API access is unconfirmed. Model providers and controlled demo inventory can be configured locally. |
| Planned | Public release of the Manifest V3 browser companion. An unpacked local prototype is available. [Browser companion](extension/README.md) |

## Stack

| Layer | Technology |
| --- | --- |
| Web | React, TypeScript, Vite |
| Backend | Node.js, Express, Zod |
| Persistence | PostgreSQL, versioned migrations and separate runtime and administrative roles |
| Discovery | Channel3 and an optional Shopify adapter |
| Hosting | Render and Neon PostgreSQL |

## Local development

Use Node.js 24, npm and a dedicated local PostgreSQL database. Install dependencies from the repository root.

```sh
npm ci
npm --prefix web ci
npm run test:offline
```

Copy `.env.example` to a private `.env` if one does not already exist. Set `DATABASE_URL` to the local database, `PGSSLMODE=disable` for local PostgreSQL without TLS, and `APP_BASE_URL=http://localhost:5173` for Vite. Configure the approval signing settings and use `LLM_MODE=replay` for offline model fixtures. Keep API keys on the server. Live product search requires a provider key and can consume credits. [Environment template](.env.example) · [Provider setup and troubleshooting](docs/provider-configuration.md)

Apply migrations with the migration owner using `npm run migrate:pg`. Apply the role grants for your database roles, then set `DATABASE_URL` to the restricted runtime login and `MIGRATE_ON_START=false` for the app. Hosted production requires verified TLS. [Role grants](scripts/registry-grants.sql) · [Windows demo](docs/local-demo.md) · [Hosted settings](docs/refinement-batch-3.md)

```sh
npm run dev
```

Open the local web app. To serve a production build locally, set `APP_BASE_URL=http://localhost:3000`, run `npm run build:web` and then `npm start`. [Vite development app](http://localhost:5173/app/) · [Locally served build](http://localhost:3000/app/)

## Verification

- **Unit tests.** The Batch 3 release run recorded **400 passing unit tests** with zero failures.
- **Browser assertions.** Media release verification exercised About playback, Shop and workspace behavior in Chrome using fixture-backed application responses.
- **Fixture replays.** Batch 3 verification replayed five previously recorded Channel3 responses offline. [Batch 3 verification notes](docs/refinement-batch-3.md#verification-and-release)

| Command | Scope |
| --- | --- |
| `npm run test:discovery` | Check server suite registration |
| `npm run test:offline` | Offline regression tests |
| `npm run test:unit` | Unit tests including legacy SQLite coverage |
| `npm run test:integration` | PostgreSQL integration tests using a dedicated `TEST_DATABASE_URL` |
| `npm --prefix web exec -- tsc -p web/tsconfig.json` | Frontend TypeScript validation from the repository root |
| `npm run build:web` | Production frontend build |

For integration tests, set `TEST_DATABASE_URL` explicitly to a dedicated database with a standalone `test` marker, such as `mandateguard_test`. The runner checks database identity and creates and drops an isolated schema. `npm test` runs the unit suite followed by the PostgreSQL integration suite. The legacy SQLite tools are limited to backup/export and explicit import into the isolated PostgreSQL archive. [Database operations and archive](docs/architecture.md#legacy-sqlite-archive)

## Further reading

[API reference](docs/API.md) · [OpenAPI contract](docs/openapi.yaml) · [Merchant integration](docs/INTEGRATION.md) · [Registry administration](docs/registry-administration.md) · [Recorded security demonstrations](attacks/RESULTS.md)

## License

[MIT](LICENSE)
