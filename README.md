# Invoice Chaser

Get paid, without the awkward chase.

Freelancers and small businesses finish the work, then wait weeks to be paid. Chasing a client for money is awkward, and easy to forget. Invoice Chaser handles the follow-up: add an invoice once, and the agent writes to the client on a polite-to-firm schedule until the invoice is settled.

**Live:** https://invoice-chaser-carb3.sprites.app
**Mirror:** https://fly-invoice-chaser.vercel.app

## How it works

1. **Log in with an email code** — no password; a 6-digit code arrives via AgentMail, and your ledger is private to your account. Then add your business name and the invoice: client, email, amount, due date.
2. **The agent chases automatically** — a gentle heads-up three days before the due date, a note on the day, then a polite follow-up (+3), a firm reminder (+7), and a final notice (+14). A scheduler on the Sprite checks every minute and sends each stage when it falls due; no click and no open page needed. Stages already passed when an invoice is added are skipped, not sent late out of order — add an invoice on its due date and it starts at "Due today". Each step is visible on the ledger's reminder rail, and invoices collapse/expand individually.
3. **The agent reads replies** — reminders carry no Reply-To bypass, so client replies land in the agent's AgentMail inbox. The scheduler polls that inbox every minute (before sending any reminder), matches each reply to its invoice by the unique `[ref:…]` token quoted in every reminder (falling back to invoice number/sender), so identical invoice numbers across owners never cross, and classifies it: *paid claim, promise, dispute, question,* or other. A paid claim, dispute, or question pauses the chase; a promise pauses until the promised date, then resumes automatically. The owner gets an email summary of every reply, and the ledger shows the client's words and a Resume button.
4. **Paid means stop** — mark the invoice paid and the agent stops writing immediately.

## Built on Fly Sprites

The agent runs as the `http` service on the Sprite `invoice-chaser` (Fly org `jay-269`), a small Node server on port 8080 with a public URL.

Three Sprites connectors, keys never on the Sprite:

- **AgentMail** sends reminders and receives client replies.
- **Pinecone** is client memory: replies and settlements are embedded into a per-owner namespace (`invoice-chaser-memory` index, created on first use). Before each reminder the agent recalls that client's past behaviour (promises, questions, disputes, late payment) and adjusts wording, never the schedule. Without the connector it falls back to the same hint derived from the local ledger.
- **WorkOS** (Custom API connector to `api.workos.com`, AuthKit PKCE, no client secret on the Sprite) offers optional "Continue with WorkOS" login. Email-code/password login stays as fallback and existing users/ledgers are preserved: a WorkOS sign-in with the same email opens the same ledger.

Email goes through the **AgentMail Sprites connector**. The app discovers the connector at runtime with `sprite-env connectors find agentmail` and calls the gateway at `http://sprite.internal/v1/gateway/agentmail/<connection_id>/v0/...`. The AgentMail API key is stored encrypted in the Fly organisation and never lands on the Sprite.

Inbox discovery handles inbox-scoped keys: it tries listing inboxes, falls back to `/v0/auth/me` when listing is forbidden, and creates an inbox only if none exists. Until the connector is connected, sends are simulated so the demo never emails anyone by accident.

The preferred public sender is `ledgerpost-700@agentmail.to` (`AGENTMAIL_PREFERRED_EMAIL` overrides it). AgentMail can change an inbox's main address in place, keeping threads/messages/API keys. On the free plan the old address is not kept as a receiving alias (aliases need a paid plan), so rename before real clients rely on the old address. Changing the address requires an AgentMail key with `inbox_update`. The app is rename-safe either way: discovery prefers the renamed main address, reply polling keeps using the stable `inbox_id`, and own-mail filtering recognises both old and new addresses. Client replies are cleaned before display/classification, stripping quoted `On ... wrote:` history so only the client's new words show.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/health` | Service, connector and scheduler status |
| `POST /api/auth/request` · `/verify` · `/logout`, `GET /api/auth/me` | Email-code login + session |
| `GET /api/invoices` | Your ledger only (login required) |
| `POST /api/invoices` | Add an invoice; due stage sends immediately |
| `POST /api/invoices/sync` | Merge browser invoices into the backend ledger |
| `POST /api/invoices/:id/send` | Manual: send next reminder now |
| `POST /api/invoices/:id/paid` | Mark paid; agent stops |
| `POST /api/send` | Send a raw email via the connector |
| `POST /api/invoices/:id/resume` | Resume a reply-paused chase |
| `POST /api/classify` | Classify a client reply |
| `POST /api/next` | Preview the next reminder step and email |

## Run locally

```bash
npm start   # port 8080, override with PORT
npm test    # 42 tests
```

For a live send outside a Sprite, set `AGENTMAIL_API_KEY` and, optionally, `AGENTMAIL_INBOX_ID`.
Pinecone/WorkOS setup: connect Pinecone in Fly dashboard (grant `invoice-chaser`); for WorkOS create a WorkOS project, enable AuthKit, register redirect URI `https://invoice-chaser-carb3.sprites.app/api/auth/workos/callback`, add a Custom API connector (base `https://api.workos.com`, header `Authorization: Bearer <key>`, grant `invoice-chaser`), then set `WORKOS_CLIENT_ID` and `WORKOS_GATEWAY_URL` on the Sprite.

## Email identity and deliverability

Reminders use a plain subject (`Invoice INV-1234 from Your Business`), name the business in the first line and signature, and send both plain-text and simple HTML versions. The payload sets **no** `reply_to`: clients reply to the agent's inbox, the agent reads and classifies the reply, pauses the chase where appropriate, and emails the owner a summary at the address saved with the invoice. Before sending, the app also tries to set the AgentMail inbox `display_name` to the business name; AgentMail controls From display name at inbox level, not per message, and an inbox-scoped key may refuse that update, so the subject/body identification does not depend on it.

The shared `@agentmail.to` address can still land in spam: it carries shared sending reputation and, on the free tier, a “Sent via AgentMail” footer. AgentMail's docs say the Free plan includes 1 custom domain. With a domain the owner controls, add it in the AgentMail Console, publish the exact records AgentMail returns (receiving MX, `mail` MX for bounces, SPF TXT on `mail.<domain>`, DKIM selector TXT, and DMARC TXT with a `rua=mailto:` reporting address), wait for verification, then create/use an inbox on that domain. That gives the business its own authenticated sending domain and reputation. No domain or DNS change is made by this app.

## Honest limits

Reply classification is rule-based, and a client saying "paid" pauses the chase but does not settle it: payment confirmation is still manual, you tap **Mark paid — stop**. Processed reply ids persist in `data/meta.json` so re-polls never double-notify. Invoices persist in a JSON file on the Sprite's disk (`data/invoices.json`, atomic writes) and sync from the browser, so the scheduler owns them even when the page is closed. If the Sprite sleeps or restarts, the scheduler catches up on wake/boot rather than at the exact minute. Accounts are email-code login with hashed codes/sessions (`data/auth.json`); every invoice is owner-scoped server-side. Honest limits: one shared AgentMail inbox serves all owners (reply tokens keep matching exact), sessions are bearer tokens in browser storage, and there is no account recovery beyond requesting a fresh code, no roles/teams, and no payment collection. Next step: a payment webhook that settles the invoice automatically.
