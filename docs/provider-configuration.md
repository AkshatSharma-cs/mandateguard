# Provider setup and troubleshooting

Use a private `.env` and keep provider credentials in the backend environment. The tracked template documents the flags and expected values. [Environment template](../.env.example)

## Model parsing and extraction

- Set `LLM_PROVIDER` to `gemini`, `anthropic`, `groq` or `openai`. Live and record modes require `LLM_API_KEY` and an `LLM_MODEL` supported by your provider account.
- `LLM_MODE=replay` uses matching local fixtures. `live` contacts the configured provider and `record` also saves responses to local fixtures. Missing fixtures fail closed.
- Optional live fallback uses `LLM_FALLBACK_PROVIDER` and `LLM_FALLBACK_MODEL`, plus `LLM_FALLBACK_API_KEY` for a different provider. Fallback is limited to transient failures. Historical Gemini fixtures may also be found under the former default fallback model.
- Gemini uses generateContent, Anthropic uses Messages, and Groq and OpenAI use Chat Completions. JSON mode and temperature support depend on the model. [Gemini](https://ai.google.dev/api/generate-content) · [Anthropic](https://docs.anthropic.com/en/api/messages) · [Groq](https://console.groq.com/docs/api-reference) · [OpenAI](https://platform.openai.com/docs/api-reference/chat/create)

When model calls fail, check the provider, model and key configuration and inspect the backend logs for fallback. Requests share a 30-second budget across providers. Transient network and HTTP errors allow up to two attempts per provider, subject to that budget. A Retry-After longer than two seconds skips the retry. Permanent errors and malformed responses stop the request.

```sh
node --test server/test/llm-adapters.test.js server/test/llm-reliability.test.js
```

Those tests simulate model responses. To check live access, configure a provider, key and model locally with `LLM_MODE=live`, then run this command from the repository root. It can incur provider charges.

```sh
node --input-type=module -e "import {llmJson} from './server/src/llm/provider.js'; const r=await llmJson({system:'Return JSON with ok set to true',user:'ping'}); console.log(r.ok === true ? 'OK' : 'Unexpected response')"
```

To replay the recorded security demonstrations, set `LLM_MODE=replay` and run `npm run attacks` with matching fixtures. [Recorded results and settings](../attacks/RESULTS.md)

## Product discovery

Set `CHANNEL3_API_KEY` to enable live Channel3 search. Confirm available quota before testing live. Set `INCLUDE_DEMO_LISTINGS=true` to include the curated catalogue in a controlled local setup. Shopify uses a separate adapter with its own authentication and enable flags. [Provider settings and retailer scope](refinement-batch-3.md)

## PayPal Sandbox

Use a Sandbox developer app and buyer account. In a controlled local setup, configure `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` and `PAYPAL_BUSINESS_EMAIL`. Webhook reconciliation also needs `PAYPAL_WEBHOOK_ID` and a reachable HTTPS listener. Enable `PAYPAL_SANDBOX_ENABLED` for the controlled run. To exercise the enrolled demo-store offer, allow `acme.localhost` in the mandate. [Local demo and Sandbox relay](local-demo.md)
