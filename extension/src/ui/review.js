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
  const [expired, setExpired] = useState(false);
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
    if (!preview) return;
    const check = () => { if (Date.now() >= preview.expiresAt) setExpired(true); };
    const timer = setTimeout(() => setExpired(true), Math.max(0, preview.expiresAt - Date.now()));
    // A popup or side panel can resume after its timers were suspended.
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [preview]);

  async function prepare(build) {
    if (held.current) await cancel(held.current);
    held.current = null;
    if (!mounted.current) return;
    const next = await build();
    if (!mounted.current) return cancel(next.id);
    held.current = next.id;
    setExpired(Date.now() >= next.expiresAt);
    setPreview(next);
  }

  async function submit(action) {
    if (!preview || expired) return false;
    if (Date.now() >= preview.expiresAt) {
      setExpired(true);
      return false;
    }
    try {
      await ui(action, { id: preview.id });
      clear();
      return true;
    } catch (error) {
      if (error.code !== 'PreviewExpired') throw error;
      setExpired(true);
      return false;
    }
  }

  function clear() {
    held.current = null;
    setPreview(null);
    setExpired(false);
  }

  function discard() {
    const id = held.current;
    clear();
    if (id) return cancel(id);
  }

  return { preview, expired, prepare, submit, discard };
}
