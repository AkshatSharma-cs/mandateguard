# Persistent local demonstration

Run from the MandateGuard repository in PowerShell 7. The launcher reuses the existing isolated PostgreSQL cluster on 127.0.0.1:55439. It can provision a fresh demo database within that cluster. It expects the existing cluster and its Windows-protected administrator credential.

```powershell
Set-Location D:\Projects_\mandateguard
pwsh -NoProfile -File .\scripts\local-demo.ps1 -Action Start
pwsh -NoProfile -File .\scripts\local-demo.ps1 -Action Stop
```

Open [MandateGuard](http://127.0.0.1:5173/app/) and register a local account. Registration, mandates, approvals and settings persist in mandateguard_demo_local across restarts. The launcher runs the backend on loopback port 3000 and the Vite frontend on loopback port 5173.

With the application stopped, use `-Action Initialize` after adding migrations or changing grants. The launcher checks the database owner and cluster identity. Migration, application and registry logins use separate Windows-protected credentials. The startup process uses the runtime login and skips migrations. Registry enrollment uses the writer login, and current controlled inventory evidence is renewed when needed. Revoked records require explicit review.

The private root configuration stays in place. The launcher supplies local database and application settings, AI replay, Shopify discovery, controlled inventory and a disabled Sandbox gate. If approval signing is absent, it retains a Windows-protected local signing secret for future restarts. The development process files and logs are under the existing isolated cluster's demo-local directory outside the repository.

Genuine Sandbox verification still requires the Sandbox webhook ID, an authorized public HTTPS listener, and separate activation approval.

## Temporary Sandbox webhook relay

Use the existing local demo backend. The relay listens on loopback port 4389 and forwards only POST /api/paypal/webhook to the backend. The separate Quick Tunnel has a temporary HTTPS URL that can change on restart. The relay forwards the JSON request bytes and five PayPal transmission headers and returns the backend status.

```powershell
pwsh -NoProfile -File .\scripts\local-paypal-webhook.ps1 -Action Start
pwsh -NoProfile -File .\scripts\local-paypal-webhook.ps1 -Action Stop
node .\scripts\validate-paypal-sandbox.js
```

Start prints the exact destination for the Sandbox app webhook. Stop affects only the relay and tunnel. The launcher looks for the official Windows binary under the local MandateGuard tools directory and then on PATH. The OAuth utility reads the private root configuration, permits only the Sandbox OAuth POST and prints variable presence and the result. It cannot submit payment requests.

The buyer returns to the loopback frontend on the same computer. Keep APP_BASE_URL on the frontend origin. The webhook tunnel cannot serve the buyer return or cancellation page. End-to-end redirect behavior remains part of the genuine Sandbox run.

[Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) · [PayPal event names](https://developer.paypal.com/api/rest/webhooks/event-names/)
