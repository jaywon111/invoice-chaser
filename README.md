# Invoice Chaser

Get paid, without the awkward chase.

Freelancers and small businesses finish the work, then wait weeks to be paid. Chasing a client for money is awkward, and easy to forget. Invoice Chaser handles the follow-up: add an invoice once, and the agent writes to the client on a polite-to-firm schedule until the invoice is settled.

**Live:** https://invoice-chaser-carb3.sprites.app
**Mirror:** https://fly-invoice-chaser.vercel.app

## How it works

1. **Add the invoice** — client, email, amount, due date.
2. **The agent chases** — a gentle heads-up before the due date, a note on the day, then a polite follow-up, a firm reminder, and a final notice. Each step is visible on the ledger's reminder rail.
3. **Paid means stop** — mark the invoice paid and the agent stops writing immediately. Replies can be classified as paid, promise, dispute, or question.

## Built on Fly Sprites

The agent runs as the `http` service on the Sprite `invoice-chaser` (Fly org `jay-269`), a small Node server on port 8080 with a public URL.

Email goes through the **AgentMail Sprites connector**. The app discovers the connector at runtime with `sprite-env connectors find agentmail` and calls the gateway at `http://sprite.internal/v1/gateway/agentmail/<connection_id>/v0/...`. The AgentMail API key is stored encrypted in the Fly organisation and never lands on the Sprite.

Inbox discovery handles inbox-scoped keys: it tries listing inboxes, falls back to `/v0/auth/me` when listing is forbidden, and creates an inbox only if none exists. Until the connector is connected, sends are simulated so the demo never emails anyone by accident.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/health` | Service and connector status |
| `POST /api/send` | Send the next reminder for an invoice |
| `POST /api/classify` | Classify a client reply |
| `POST /api/next` | Preview the next reminder step and email |

## Run locally

```bash
npm start   # port 8080, override with PORT
npm test    # 8 tests
```

For a live send outside a Sprite, set `AGENTMAIL_API_KEY` and, optionally, `AGENTMAIL_INBOX_ID`.

## Honest limits

Reply classification is rule-based. Payment confirmation is manual: you tap **Mark paid — stop**. Demo invoices persist in the browser's local storage. The natural next steps are a scheduled chase loop on the Sprite, AgentMail reply polling, and a payment webhook that stops the chase automatically.
