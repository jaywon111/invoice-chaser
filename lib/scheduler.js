// Automatic reminders: a tick every minute sends each open invoice's due
// stage (see dueStep in chaser.js) through AgentMail. No click needed.
// A stage is only marked sent after a live send succeeds; failures back off
// 15 minutes and retry. Paid invoices are never touched.
const { dueStep, nextStep, emailFor, isPaused, newReplyToken, STEPS } = require('./chaser');
const { processReplies } = require('./replies');
const memory = require('./memory');

const RETRY_MS = 15 * 60 * 1000;
const state = { running: false, intervalMs: null, lastTickAt: null, lastResult: null };

async function sendStage(inv, step, sendEmail, now, auto, invoices) {
  if (!inv.replyToken) inv.replyToken = newReplyToken();
  // Client memory (Pinecone, local fallback) adjusts wording only.
  try { const h = await memory.hintFor(invoices || [inv], inv); inv.memoryHint = h && h.hint; inv.memorySource = h && h.source; }
  catch { inv.memoryHint = null; }
  const res = await sendEmail(emailFor(inv, step));
  delete inv.memoryHint;
  if (res.ok) {
    inv.sentSteps = [...new Set([...(inv.sentSteps || []), step.day])].sort((a, b) => a - b);
    inv.sentLog = [...(inv.sentLog || []), { day: step.day, tone: step.tone, at: now.toISOString(), mode: res.mode, auto: !!auto }];
    delete inv.lastError; delete inv.nextAttemptAt;
  } else {
    inv.lastError = { day: step.day, at: now.toISOString(), error: res.error || res.mode || 'send failed' };
    inv.nextAttemptAt = new Date(now.getTime() + RETRY_MS).toISOString();
  }
  return res;
}

// One scheduler pass: poll the agent inbox for client replies FIRST (a reply
// pauses the chase before another reminder can go out), then send due stages.
async function tick(invoices, sendEmail, now = new Date(), opts = {}) {
  const summary = { at: now.toISOString(), checked: invoices.length, sent: [], failed: [], replies: null };
  if (opts.fetchReplies) {
    try {
      const box = await opts.fetchReplies();
      if (box && box.ok) {
        summary.replies = await processReplies(invoices, box.messages || [],
          { sendEmail, now, processed: opts.processed || new Set(), ownAddress: box.inbox || '', ownAddresses: box.addresses || [box.inbox, box.email].filter(Boolean) });
      } else summary.replies = { error: (box && box.error) || 'inbox unavailable' };
    } catch (e) { summary.replies = { error: String(e.message || e) }; }
  }
  // Expired promises resume automatically.
  for (const inv of invoices)
    if (inv.status === 'promise' && inv.pausedUntil && new Date(inv.pausedUntil) <= now) {
      inv.status = 'open'; delete inv.pausedUntil;
    }
  for (const inv of invoices) {
    if (inv.status === 'paid') continue;
    if (inv.nextAttemptAt && new Date(inv.nextAttemptAt) > now) continue;
    const step = dueStep(inv, now);
    if (!step) continue;
    const res = await sendStage(inv, step, sendEmail, now, true, invoices);
    (res.ok ? summary.sent : summary.failed).push({ id: inv.id, number: inv.number, day: step.day, mode: res.mode });
  }
  state.lastTickAt = summary.at;
  state.lastResult = summary;
  return summary;
}

// Manual "Send next reminder now": sends the due stage, or the next upcoming
// stage early if nothing is due yet. Returns {step, res} or null if done/paid.
async function sendManual(inv, sendEmail, now = new Date(), invoices) {
  if (inv.status === 'paid' || isPaused(inv, now)) return null;
  const step = dueStep(inv, now) || nextStep(inv, now) ||
    [...STEPS].reverse().find(s => !(inv.sentSteps || []).includes(s.day)) || null;
  if (!step) return null;
  const res = await sendStage(inv, step, sendEmail, now, false, invoices);
  return { step, res };
}

function start({ load, save, sendEmail, fetchReplies, loadMeta, saveMeta, intervalMs = 60 * 1000, autostart = true }) {
  state.running = true;
  state.intervalMs = intervalMs;
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      const invoices = load();
      const meta = loadMeta ? loadMeta() : {};
      const processed = new Set(meta.processedMessageIds || []);
      const summary = await tick(invoices, sendEmail, new Date(), { fetchReplies, processed });
      const repliesChanged = summary.replies && summary.replies.matched && (summary.replies.matched.length || summary.replies.notified.length);
      if (summary.sent.length || summary.failed.length || repliesChanged) save(invoices);
      if (saveMeta) saveMeta({ ...meta, processedMessageIds: [...processed].slice(-500) });
    } catch (e) {
      state.lastResult = { at: new Date().toISOString(), error: String(e.message || e) };
    } finally { busy = false; }
  };
  if (autostart) {
    run(); // catch up immediately on boot / wake
    const timer = setInterval(run, intervalMs);
    if (timer.unref) timer.unref();
  }
  return { run, state };
}

module.exports = { tick, sendManual, sendStage, start, state, RETRY_MS };
