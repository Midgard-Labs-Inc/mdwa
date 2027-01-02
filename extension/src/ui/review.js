// A review holds one prepared transaction. Refreshing it always returns to
// review, even if the outputs and fee happen to be unchanged.
import { useEffect, useRef, useState } from 'react';
import { ui } from './api.js';

const cancel = id => ui('cancel', { id }).catch(() => {});

// Include seconds since the action ends at this exact time.
export const reviewBy = preview => new Date(preview.expiresAt).toLocaleString('en-US', {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
});

export function useReview() {
  const [preview, setPreview] = useState(null);
  const [reason, setReason] = useState(null);
  const held = useRef(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (held.current) cancel(held.current);
    };
  }, []);

  useEffect(() => {
    if (!preview || reason) return;
    const check = () => { if (Date.now() >= preview.expiresAt) setReason('expired'); };
    const timer = setTimeout(() => setReason('expired'), Math.max(0, preview.expiresAt - Date.now()));
    // A popup or side panel can resume after its timers were suspended.
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [preview, reason]);

  async function prepare(build) {
    if (held.current) await cancel(held.current);
    held.current = null;
    if (!mounted.current) return;
    const next = await build();
    if (!mounted.current) return cancel(next.id);
    held.current = next.id;
    setReason(Date.now() >= next.expiresAt ? 'expired' : null);
    setPreview(next);
  }

  async function submit(action) {
    if (!preview || reason) return false;
    if (Date.now() >= preview.expiresAt) {
      setReason('expired');
      return false;
    }
    try {
      await ui(action, { id: preview.id });
      clear();
      return true;
    } catch (error) {
      // Only a busy refusal guarantees that the worker still holds the recipe.
      if (error.code === 'WalletBusy') throw error;
      if (error.code === 'PreviewExpired') {
        setReason('expired');
        return false;
      }
      setReason('failed');
      throw new Error(`${error.message} Check Activity before trying again.`, { cause: error });
    }
  }

  function clear() {
    held.current = null;
    setPreview(null);
    setReason(null);
  }

  function discard() {
    const id = held.current;
    clear();
    if (id) return cancel(id);
  }

  return { preview, expired: reason === 'expired', needsReview: !!reason, prepare, submit, discard };
}
