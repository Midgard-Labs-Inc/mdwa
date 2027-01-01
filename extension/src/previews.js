// A preview owns its recipe until exactly one of two things happens. A
// submitter takes it, or cancellation gives the booked coins back to the SDK.
const LIFETIME_MS = 10 * 60 * 1000;

export function makePreviews(isCurrent) {
  const held = new Map();

  function keep(entry, ttl) {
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
      p.releasing = Promise.resolve()
        .then(() => p.recipe && p.wallet.facade.revert(p.recipe, 'cancelled'))
        .catch(() => {})
        .finally(() => held.delete(id));
    }
    await p.releasing;
  }

  function take(id, kind) {
    const p = held.get(id);
    // Background timers can run late. Check the deadline on the action too.
    if (p && (Date.now() >= p.expiresAt || !isCurrent(p))) void drop(id);
    if (!p || p.releasing || p.kind !== kind) {
      throw Object.assign(new Error('This preview has expired. Review it again.'), { code: 'PreviewExpired' });
    }
    held.delete(id);
    clearTimeout(p.timer);
    return p;
  }

  async function clear(network) {
    for (const [id, p] of held) if (!network || p.network === network) await drop(id);
  }

  return { keep, drop, take, clear, get size() { return held.size; } };
}
