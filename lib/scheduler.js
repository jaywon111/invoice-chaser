// Automatic reminders: a tick every minute sends each open invoice's due
// stage (see dueStep in chaser.js) through AgentMail. No click needed.
// A stage is only marked sent after a live send succeeds; failures back off
// 15 minutes and retry. Paid invoices are never touched.
const { dueStep, nextStep, emailFor, STEPS } = require('./chaser');

const RETRY_MS = 15 * 60 * 1000;
const state = { running: false, intervalMs: null, lastTickAt: null, lastResult: null };

async function sendStage(inv, step, sendEmail, now, auto) {
  const res = await sendEmail(emailFor(inv, step));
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

// One scheduler pass over the ledger. Returns a summary; caller persists.
async function tick(invoices, sendEmail, now = new Date()) {
  const summary = { at: now.toISOString(), checked: invoices.length, sent: [], failed: [] };
  for (const inv of invoices) {
    if (inv.status === 'paid') continue;
    if (inv.nextAttemptAt && new Date(inv.nextAttemptAt) > now) continue;
    const step = dueStep(inv, now);
    if (!step) continue;
    const res = await sendStage(inv, step, sendEmail, now, true);
    (res.ok ? summary.sent : summary.failed).push({ id: inv.id, number: inv.number, day: step.day, mode: res.mode });
  }
  state.lastTickAt = summary.at;
  state.lastResult = summary;
  return summary;
}

// Manual "Send next reminder now": sends the due stage, or the next upcoming
// stage early if nothing is due yet. Returns {step, res} or null if done/paid.
async function sendManual(inv, sendEmail, now = new Date()) {
  if (inv.status === 'paid') return null;
  const step = dueStep(inv, now) || nextStep(inv, now) ||
    [...STEPS].reverse().find(s => !(inv.sentSteps || []).includes(s.day)) || null;
  if (!step) return null;
  const res = await sendStage(inv, step, sendEmail, now, false);
  return { step, res };
}

function start({ load, save, sendEmail, intervalMs = 60 * 1000 }) {
  state.running = true;
  state.intervalMs = intervalMs;
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      const invoices = load();
      const summary = await tick(invoices, sendEmail, new Date());
      if (summary.sent.length || summary.failed.length) save(invoices);
    } catch (e) {
      state.lastResult = { at: new Date().toISOString(), error: String(e.message || e) };
    } finally { busy = false; }
  };
  run(); // catch up immediately on boot / wake
  const timer = setInterval(run, intervalMs);
  if (timer.unref) timer.unref();
  return { run, state };
}

module.exports = { tick, sendManual, sendStage, start, state, RETRY_MS };
