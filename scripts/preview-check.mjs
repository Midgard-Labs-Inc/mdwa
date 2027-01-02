#!/usr/bin/env node
// Run with npm run check:previews. No browser, network or wallet required.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeConnector } from '../extension/src/connector.js';
import { makePreviews } from '../extension/src/previews.js';

const now = Date.UTC(2026, 0, 1, 12);
const minute = 60_000;

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const released = [];
  const wallet = { facade: { revert: async recipe => { released.push(recipe); } } };
  const previews = makePreviews(p => p.network === 'dev' && p.wallet === wallet);
  const keep = (kind, minutes = 30) => previews.keep(
    { kind, wallet, network: 'dev', recipe: kind }, new Date(now + minutes * minute).toISOString(),
  );
  return { previews, keep, released, wallet };
}

for (const kind of ['send', 'dust']) {
  test(`${kind} uses the earlier deadline even before the timer runs`, async t => {
    const { previews, keep, released } = setup(t);
    const long = keep(kind);
    const short = keep(kind, 2);
    assert.equal(long.expiresAt, now + 10 * minute);
    assert.equal(short.expiresAt, now + 2 * minute);
    t.mock.timers.setTime(short.expiresAt);
    assert.throws(() => previews.take(short.id, kind), { code: 'PreviewExpired' });
    await previews.drop(short.id);
    assert.deepEqual(released, [kind]);
    assert.equal(previews.take(long.id, kind).recipe, kind);
    assert.throws(() => previews.take(long.id, kind), { code: 'PreviewExpired' });
    t.mock.timers.tick(30 * minute);
    await previews.clear();
    assert.deepEqual(released, [kind]);
  });

  test(`${kind} releases once if expiry, cancellation and closing the wallet overlap`, async t => {
    const { previews, keep, released, wallet } = setup(t);
    const { id } = keep(kind);
    t.mock.timers.tick(10 * minute);
    assert.throws(() => previews.take(id, kind), { code: 'PreviewExpired' });
    await Promise.all([previews.drop(id), previews.clear(wallet), previews.drop(id)]);
    assert.deepEqual(released, [kind]);
    assert.equal(previews.size, 0);
  });
}

test('shutdown on the same network releases only the old wallet and rejects late builds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const released = [];
  const wallet = () => ({ facade: { revert: async recipe => { released.push(recipe); } } });
  const old = wallet();
  let current = old;
  const previews = makePreviews(p => p.wallet === current);
  const keep = (wallet, recipe) => previews.keep({ kind: 'send', wallet, network: 'dev', recipe });
  const stale = keep(old, 'stale');
  current = wallet();
  const fresh = keep(current, 'fresh');
  await previews.clear(old);
  assert.throws(() => keep(old, 'late'), { code: 'PreviewExpired' });
  assert.throws(() => previews.take(stale.id, 'send'), { code: 'PreviewExpired' });
  assert.throws(() => previews.take(fresh.id, 'dust'), { code: 'PreviewExpired' });
  assert.equal(previews.take(fresh.id, 'send').recipe, 'fresh');
  assert.equal(previews.size, 0);
  assert.deepEqual(released, ['stale', 'late']);
});

test('an unpaid DUST estimate has a deadline and no reservation to revert', async t => {
  const { previews, released, wallet } = setup(t);
  const estimate = previews.keep({ kind: 'dust', wallet, network: 'dev', recipe: null });
  assert.equal(estimate.expiresAt, now + 10 * minute);
  await previews.drop(estimate.id);
  assert.deepEqual(released, []);
});

test('an approved dApp preview can expire while waiting for the wallet', async t => {
  const { previews, keep, released } = setup(t);
  const preview = keep('dapp');
  const connector = makeConnector({
    takePreview: previews.take, dropPreview: previews.drop,
    async withBusy(kind, stage, run) {
      t.mock.timers.setTime(preview.expiresAt);
      return run();
    },
  });
  await assert.rejects(connector.complete(preview), { code: 'PreviewExpired' });
  assert.deepEqual(released, ['dapp']);
  assert.equal(previews.size, 0);
});

test('a failed dApp wait releases its reservation without signing', async t => {
  const { previews, keep, released } = setup(t);
  const preview = keep('dapp');
  const connector = makeConnector({
    takePreview: previews.take, dropPreview: previews.drop,
    async withBusy() { throw new Error('wallet busy'); },
  });
  await assert.rejects(connector.complete(preview), /wallet busy/);
  assert.deepEqual(released, ['dapp']);
  assert.equal(previews.size, 0);
});
