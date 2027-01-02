// A preview owns its recipe until exactly one of two things happens. A
// submitter takes it, or cancellation gives the booked coins back to the SDK.
const LIFETIME_MS = 10 * 60 * 1000;

function expired() {
  return Object.assign(new Error('This preview has expired. Review it again.'), { code: 'PreviewExpired' });
}

async function release(p) {
  if (!p.recipe) return;
  try { await p.wallet.facade.revert(p.recipe, 'cancelled'); } catch { /* the wallet may already be stopped */ }
}

export function makePreviews(isCurrent) {
  const held = new Map();

  function keep(entry, ttl) {
    // A balance operation can finish after the session has closed.
    if (!isCurrent(entry)) {
      void release(entry);
      throw expired();
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    const deadline = ttl == null ? Infinity : Date.parse(ttl);
    const expiresAt = Number.isNaN(deadline) ? now : Math.min(now + LIFETIME_MS, deadline);
    const timer = setTimeout(() => drop(id), Math.max(0, expiresAt - now));
    held.set(id, { ...entry, timer, expiresAt });
    return { id, expiresAt };
  }

  async function drop(id) {
    const p = held.get(id);
    if (!p) return;
    // Timer, Edit and session shutdown may race. A new review can wait for
    // the same release before trying to book these coins again.
    if (!p.releasing) {
      clearTimeout(p.timer);
      p.releasing = Promise.resolve().then(() => release(p)).finally(() => held.delete(id));
    }
    await p.releasing;
  }

  function take(id, kind) {
    const p = held.get(id);
    // Background timers can run late. Check the deadline on the action too.
    if (!p || p.releasing || p.kind !== kind) throw expired();
    if (Date.now() >= p.expiresAt || !isCurrent(p)) {
      void drop(id);
      throw expired();
    }
    held.delete(id);
    clearTimeout(p.timer);
    return p;
  }

  async function clear(wallet) {
    for (const [id, p] of [...held]) if (!wallet || p.wallet === wallet) await drop(id);
  }

  return { keep, drop, take, clear, get size() { return held.size; } };
}
