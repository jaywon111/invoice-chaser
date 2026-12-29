# Invoice Chaser

Get paid, without the awkward chase.

Freelancers and small businesses finish the work, then wait weeks to be paid. Chasing a client for money is awkward, and easy to forget. Invoice Chaser handles the follow-up: add an invoice once, and the agent writes to the client on a polite-to-firm schedule until the invoice is settled.

**Live:** https://invoice-chaser-carb3.sprites.app
**Mirror:** https://fly-invoice-chaser.vercel.app

## How it works

1. **Add your details and the invoice** — your business/name and reply-to email are saved on the device and stored with each invoice; then client, email, amount, due date.
2. **The agent chases automatically** — a gentle heads-up three days before the due date, a note on the day, then a polite follow-up (+3), a firm reminder (+7), and a final notice (+14). A scheduler on the Sprite checks every minute and sends each stage when it falls due; no click and no open page needed. Stages already passed when an invoice is added are skipped, not sent late out of order — add an invoice on its due date and it starts at "Due today". Each step is visible on the ledger's reminder rail, and invoices collapse/expand individually.
3. **Paid means stop** — mark the invoice paid and the agent stops writing immediately. Replies can be classified as paid, promise, dispute, or question.

## Built on Fly Sprites

The agent runs as the `http` service on the Sprite `invoice-chaser` (Fly org `jay-269`), a small Node server on port 8080 with a public URL.

Email goes through the **AgentMail Sprites connector**. The app discovers the connector at runtime with `sprite-env connectors find agentmail` and calls the gateway at `http://sprite.internal/v1/gateway/agentmail/<connection_id>/v0/...`. The AgentMail API key is stored encrypted in the Fly organisation and never lands on the Sprite.

Inbox discovery handles inbox-scoped keys: it tries listing inboxes, falls back to `/v0/auth/me` when listing is forbidden, and creates an inbox only if none exists. Until the connector is connected, sends are simulated so the demo never emails anyone by accident.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/health` | Service, connector and scheduler status |
| `GET /api/invoices` | Backend ledger (source of truth) |
| `POST /api/invoices` | Add an invoice; due stage sends immediately |
| `POST /api/invoices/sync` | Merge browser invoices into the backend ledger |
| `POST /api/invoices/:id/send` | Manual: send next reminder now |
| `POST /api/invoices/:id/paid` | Mark paid; agent stops |
| `POST /api/send` | Send a raw email via the connector |
| `POST /api/classify` | Classify a client reply |
| `POST /api/next` | Preview the next reminder step and email |

## Run locally

```bash
npm start   # port 8080, override with PORT
npm test    # 23 tests
```

For a live send outside a Sprite, set `AGENTMAIL_API_KEY` and, optionally, `AGENTMAIL_INBOX_ID`.

## Email identity and deliverability

Reminders use a plain subject (`Invoice INV-1234 from Your Business`), name the business in the first line and signature, include the reply-to email in the body, and send both plain-text and simple HTML versions. The AgentMail send payload sets `reply_to` to `Your Business <you@example.com>`, so client replies go to the owner. Before sending, the app also tries to set the AgentMail inbox `display_name` to the business name; AgentMail controls From display name at inbox level, not per message, and an inbox-scoped key may refuse that update, so the subject/body/Reply-To identification does not depend on it.

The shared `@agentmail.to` address can still land in spam: it carries shared sending reputation and, on the free tier, a “Sent via AgentMail” footer. AgentMail's docs say the Free plan includes 1 custom domain. With a domain the owner controls, add it in the AgentMail Console, publish the exact records AgentMail returns (receiving MX, `mail` MX for bounces, SPF TXT on `mail.<domain>`, DKIM selector TXT, and DMARC TXT with a `rua=mailto:` reporting address), wait for verification, then create/use an inbox on that domain. That gives the business its own authenticated sending domain and reputation. No domain or DNS change is made by this app.

## Honest limits

Reply classification is rule-based. Payment confirmation is manual: you tap **Mark paid — stop**. Invoices persist in a JSON file on the Sprite's disk (`data/invoices.json`, atomic writes) and sync from the browser, so the scheduler owns them even when the page is closed. If the Sprite sleeps or restarts, the scheduler catches up on wake/boot rather than at the exact minute. There is no login yet: anyone with the link can see the ledger and add invoices, so treat it as a demo, not a private account. Next steps: AgentMail reply polling and a payment webhook that stops the chase automatically.
