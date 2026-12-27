# MandateGuard

MandateGuard is an authorization gateway for AI shopping agents: **AI proposes. MandateGuard validates. You authorize. PayPal executes.** It checks proposed purchases against shopper-confirmed limits, treats seller-provided text as untrusted, and verifies the exact PayPal Sandbox order before capture.

## Why it exists

Shopping agents can misunderstand a request, be manipulated by text embedded in a product listing, or propose a cart that exceeds the shopper's limits. MandateGuard inserts a reviewable policy boundary between an agent's proposal and payment.

## How it works

```text
Shopper confirms limits -> Agent proposes -> MandateGuard evaluates
                                             |
                         Audit trail <- Decision and evidence
                                             |
                       Shopper approves PayPal Sandbox order
                                             |
                          Server verifies order before capture
```

Shoppers can use standing preferences or create a task-specific mandate. Listing extraction runs in an isolated, no-tools model step; extracted seller instructions are evidence, never authority. A deterministic policy engine checks price, seller/domain, category, quantity, bundles, add-ons, currency, freshness, and duplicates. The buyer reviews the result before any controlled checkout.

## Checkout boundary

The integrated checkout uses PayPal Sandbox only. Demo-store orders are sandbox orders and do not represent a real purchase or shipment. An allowed external listing can also create a clearly disclosed sandbox simulation: MandateGuard does not buy from that retailer and no real money moves. **Open at store** is a separate handoff; MandateGuard does not control or verify an external retailer's checkout.

## Features

- Confirmed standing profiles and task mandates with explicit limits.
- Channel3 marketplace discovery, with optional curated demo listings.
- Quarantined listing analysis and deterministic policy decisions with reasons and rule evidence.
- Up to three allowed alternatives evaluated under the same mandate.
- Manifest V3 browser companion for checking a product page against the default profile.
- PayPal Sandbox Orders API, PayPal JavaScript SDK approval, and server-side order verification before capture.
- Append-only, hash-chained audit events and replayable security demonstrations.

## Technology

Node.js 20+, Express, PostgreSQL (`pg`), Zod, React 19, TypeScript, Vite, Tailwind CSS v4, Motion, and a Manifest V3 browser extension in JavaScript. SQLite is retained only for the offline legacy export tool. LLM REST adapters support Gemini and Anthropic, as well as fixture replay. PayPal uses OAuth 2.0 and Orders v2.

## Run locally

1. Install dependencies: `npm install` and ensure PostgreSQL is running. Create an empty database named `mandateguard` (or choose another database URL).
2. Copy `.env.example` to `.env`, set `DATABASE_URL` to the local PostgreSQL connection string, and keep `PGSSLMODE=disable` for a local server. Hosted production databases must use `PGSSLMODE=verify-full`.
3. Run `npm run migrate:pg` to initialize the schema. `npm start` also applies pending migrations before listening.
4. `LLM_MODE=replay` is the default; replay needs matching fixtures. Configure an LLM provider and key for live parsing and extraction.

### LLM provider configuration

Set `LLM_PROVIDER` to `gemini`, `anthropic`, `groq`, or `openai`. For live or record mode, set `LLM_API_KEY` and `LLM_MODEL` to a model supported by your provider account. Keep keys in the backend environment. Gemini uses generateContent, Anthropic uses Messages, and Groq and OpenAI use Chat Completions with JSON output. Model support for JSON mode and temperature varies by provider and model.

`LLM_MODE=live` makes requests, `record` also saves responses to local fixtures, and `replay` reads matching fixtures without contacting a provider. Optional fallback requires `LLM_FALLBACK_PROVIDER` and `LLM_FALLBACK_MODEL`, plus `LLM_FALLBACK_API_KEY` when using a different provider. Live fallback is attempted only after transient errors. Historical Gemini replay can also look up the former default fallback model.

Run `node --test server/test/llm-adapters.test.js` for offline adapter tests. These use simulated responses and do not verify live provider availability.

Run `node --test server/test/llm-reliability.test.js` for offline retry and timeout tests. Requests share a 30-second budget across providers. Transient network errors and HTTP 408, 429, 500, 502, 503 and 504 allow up to two attempts per provider. Retry-After delays above two seconds skip the retry. Permanent errors and malformed responses stop the request. Configured fallback is reported in backend logs.

For an optional live smoke test, configure `LLM_MODE=live`, the provider, its supported model and its backend API key locally. Repeat for `gemini`, `anthropic`, `groq` and `openai` with the corresponding model and key. Run the following command from the repository root. It makes one small request and may incur provider charges.

```powershell
node --input-type=module -e "import {llmJson} from './server/src/llm/provider.js'; const r=await llmJson({system:'Return JSON with ok set to true',user:'ping'}); console.log(r.ok === true ? 'OK' : 'Unexpected response')"
```

Provider references include [Gemini](https://ai.google.dev/api/generate-content), [Anthropic](https://docs.anthropic.com/en/api/messages), [Groq](https://console.groq.com/docs/api-reference) and [OpenAI](https://platform.openai.com/docs/api-reference/chat/create). Availability and parameter support depend on the selected model.
5. For live marketplace search, set `CHANNEL3_API_KEY`. Set `INCLUDE_DEMO_LISTINGS=true` only when you want curated demo listings available.
6. To exercise payment, configure a PayPal developer Sandbox app and buyer account, then set `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, and `PAYPAL_BUSINESS_EMAIL`.
7. Build the web console with `npm run build:demo`, then run `npm start`; or run backend and Vite together with `npm run dev`.
8. Open `http://localhost:3000/app/` after the build, or `http://localhost:5173/app/` in development. Register a personal account, then create and confirm a profile before running a protected search. To allow the sample demo-store product, include `acme.localhost` in approved websites.

Authentication uses server-side PostgreSQL sessions. Passwords are scrypt hashed; session cookies are HttpOnly, SameSite=Lax, Secure in production, and expire after seven days. State-changing authenticated requests require the CSRF cookie/header pair. Personal workspace ownership is applied by the database helpers using the authenticated request context. Authentication and direct API isolation are not optional frontend checks.

## Demo deployment

The Render Blueprint requires an externally provisioned PostgreSQL connection supplied as the secret `DATABASE_URL`; it does not create paid or free database infrastructure. Configure Sandbox PayPal only. `DEMO_MODE=true` is a demo disclosure/workspace setting and does not enable SQLite. The server refuses production startup without PostgreSQL and requires verified TLS. Review Render's current service and database pricing before provisioning; no deployment is claimed by this repository. See [architecture and migration notes](docs/architecture.md).

## Browser companion

Load the `extension/` directory unpacked from `chrome://extensions` or `edge://extensions` with Developer mode enabled. The extension reads product details from the active tab only after you open it and review the extracted fields. It does not submit purchases; it opens MandateGuard for review and sandbox approval. See [extension/README.md](extension/README.md).

## Tests and security suite

Run database-free tests with `npm run test:offline`. The `npm run test:unit` command also runs the legacy SQLite export fixture, which writes temporary database files. Run `npm run test:discovery` to verify that every server test suite is assigned exactly once. PostgreSQL integration tests require a dedicated database whose name includes a standalone `test` marker (for example `mandateguard_test`); the runner creates and drops a uniquely named schema inside that database, never truncates it, and refuses production mode or a mismatched database identity. It requires the explicit `TEST_DATABASE_URL` variable and does not fall back to `DATABASE_URL`.

```powershell
$env:TEST_DATABASE_URL = 'postgresql://mandateguard:password@localhost:5432/mandateguard_test'
$env:PGSSLMODE = 'disable'
npm run test:integration
npm test  # unit suite, then required PostgreSQL integration suite
```

The integration command fails immediately if the test URL is missing or PostgreSQL cannot be reached. SQLite legacy export requires the development dependency `better-sqlite3`; export creates a separate backup and does not alter the source. The importer is validated by the PostgreSQL integration suite and writes only to `legacy_archive` with ownership unmapped. Run the attack demonstration in replay mode with `LLM_MODE=replay npm run attacks`; matching fixtures are needed for meaningful replay coverage. Missing fixtures fail closed. See [attacks/RESULTS.md](attacks/RESULTS.md) for the recorded run and its settings.

## API and project docs

- [Merchant integration quickstart](docs/INTEGRATION.md)
- [API reference](docs/API.md) and [OpenAPI contract](docs/openapi.yaml)

## Limitations

The integrated payment path is Sandbox only. Marketplace coverage depends on Channel3 and retailer offers, and external price or availability may change. Page evaluation checks what the page claims; it does not control the retailer's checkout. The comparison agent can vary between runs, and the security suite is demonstrative rather than a general security evaluation. PostgreSQL persistence and production deployment remain unimplemented. Usage-based API pricing is a hypothesis, not a validated business model.

## License

MIT. See [LICENSE](LICENSE).
