#!/usr/bin/env node
// Run with npm run check:history. No browser, wallet secrets or network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MidnightBech32m, UnshieldedAddress } from '@midnightntwrk/wallet-sdk';
import { makeConnector } from '../extension/src/connector.js';
import * as midnight from '../extension/src/midnight.js';

const hash = i => i.toString(16).padStart(64, '0');
const entry = i => ({
  hash: hash(i), identifiers: [`id-${i}`], timestamp: new Date(1000 + i),
  lifecycle: { status: 'finalized' }, status: 'SUCCESS',
  shielded: { receivedCoins: [{ type: 'A', value: BigInt(i) + 1n }] },
});
function history(entries) {
  const wallet = { reads: 0, facade: { getAllFromTxHistory: async () => { wallet.reads++; return entries; } } };
  return wallet;
}

test('every page matches the full activity list, including stable ties, pending entries and offers', async () => {
  const entries = Array.from({ length: 41 }, (_, i) => ({ ...entry(i), timestamp: new Date(i % 7) }));
  entries[3].lifecycle.finalizedBlock = { height: 31, timestamp: new Date(2100) };
  entries[6].status = 'PARTIAL_SUCCESS';
  entries.push({ ...entry(51), lifecycle: { status: 'pending' }, timestamp: null });
  entries.push({ ...entry(52), lifecycle: { status: 'rejected' }, hash: 'cancelled bytes' });
  entries.push({ ...entry(53), lifecycle: { status: 'rejected' }, hash: 'offer bytes' });
  const offered = { kind: 'offer', id: 'offer', at: 99, ids: ['offer', 'other'] };
  const meta = {
    'id-1': { kind: 'send', fee: '2', sent: [{ kind: 'shielded', type: 'A', amount: '4' }] },
    'id-53': { kind: 'offer', id: 'id-53', at: 88 }, offer: offered, other: offered,
  };
  const wallet = history(entries);
  const all = await midnight.historyItems(wallet, null, meta);
  assert.equal(all.length, 44);
  // Pending goes first. Entry 3 uses its final block time and ties keep SDK order.
  const first = await midnight.historyPage(wallet, null, meta, 0, 9);
  assert.deepEqual(first.items.map(item => item.hash), [
    hash(51), hash(3), 'id-53', 'offer', ...[6, 13, 20, 27, 34].map(hash),
  ]);
  assert.equal(all[0].status, 'pending');
  assert.equal(all[1].block, 31);
  assert.equal(all[2].status, 'expired');
  assert.equal(all[3].hash, 'offer');
  assert.equal(all.find(i => i.hash === hash(6)).partial, true);
  assert.deepEqual(all.find(i => i.hash === hash(1)).deltas.map(d => d.amount), ['-4', '-2']);
  for (const limit of [1, 8, 50]) {
    for (let offset = 0; offset <= all.length + limit; offset += limit) {
      assert.deepEqual(await midnight.historyPage(wallet, null, meta, offset, limit), {
        total: all.length, items: all.slice(offset, offset + limit),
      });
    }
  }
  assert.equal((await midnight.historyDetail(wallet, null, 'other', meta)).hash, 'offer');
  assert.equal(await midnight.historyDetail(wallet, null, 'id-52', meta), null);
});

test('one activity page formats only its visible rows, and a detail reads a single snapshot', async () => {
  let amounts = 0, timestamps = 0;
  const entries = Array.from({ length: 2000 }, (_, i) => ({
    ...entry(i),
    get timestamp() { timestamps++; return new Date(i); },
    shielded: { receivedCoins: [{ type: 'A', get value() { amounts++; return 1n; } }] },
  }));
  const wallet = history(entries);
  const page = await midnight.historyPage(wallet, null, {}, 10, 8);
  assert.equal(page.items.length, 8);
  assert.equal(page.total, entries.length);
  assert.equal(amounts, 8);
  assert.equal(timestamps, entries.length);
  assert.equal(wallet.reads, 1);
  const detail = await midnight.historyDetail(wallet, null, 'id-7');
  assert.equal(detail.hash, hash(7));
  assert.equal(detail.shielded.receivedCoins[0].value, '1');
  assert.equal(wallet.reads, 2);
});

test('connector pages exclude private previews and unfilled offers before slicing and never read amounts', async () => {
  const entries = Array.from({ length: 6 }, (_, i) => ({
    ...entry(i), get shielded() { throw new Error('unused amount'); },
  }));
  entries[4].hash = 'offer bytes';
  entries[3].hash = 'cancelled preview';
  entries[2].status = 'PARTIAL_SUCCESS';
  entries[1].status = 'FAILURE';
  entries[0].lifecycle.status = 'rejected';
  const wallet = history(entries);
  const app = makeConnector({
    live: async () => ({ wallet, s: null }),
    txMeta: async () => ({ 'id-4': { kind: 'offer', id: 'id-4' } }),
  });
  const page = pageNumber => app.getTxHistory({ pageNumber, pageSize: 2 });
  assert.deepEqual(await page(0), [5, 2].map(i => ({
    txHash: hash(i), txStatus: { status: 'finalized', executionStatus: { 0: 'Success' } },
  })));
  assert.deepEqual(await page(1), [
    { txHash: hash(1), txStatus: { status: 'finalized', executionStatus: { 0: 'Failure' } } },
    { txHash: hash(0), txStatus: { status: 'discarded' } },
  ]);
  assert.equal(wallet.reads, 2);
});

test('lifecycle status and the two wallet address forms survive paging', async () => {
  const address = new UnshieldedAddress(Buffer.alloc(32, 7));
  const bech32 = MidnightBech32m.encode('dev-1', address).asString();
  const state = {
    unshielded: { address },
    lifecycle: [{ identifiers: ['id-2'], status: { _tag: 'Confirmed' } }],
  };
  const transfer = {
    ...entry(2), lifecycle: { status: 'pending' }, shielded: null,
    unshielded: {
      createdUtxos: [
        { owner: address.hexString, tokenType: 'A', value: 6n },
        { owner: bech32, tokenType: 'A', value: 3n },
        { owner: 'other', tokenType: 'A', value: 50n },
      ],
    },
  };
  const wallet = history([{ ...entry(1), lifecycle: null }, transfer]);
  wallet.networkId = 'dev-1';
  const { items } = await midnight.historyPage(wallet, state, {}, 0, 1);
  assert.deepEqual(items[0].deltas, [{ kind: 'unshielded', type: 'A', amount: '9' }]);
  const detail = await midnight.historyDetail(wallet, state, hash(2));
  assert.equal(detail.status, 'confirmed');
  assert.deepEqual(detail.deltas, items[0].deltas);
  const app = makeConnector({ live: async () => ({ wallet, s: state }), txMeta: async () => ({}) });
  assert.deepEqual(await app.getTxHistory({ pageNumber: 0, pageSize: 3 }), [
    { txHash: hash(2), txStatus: { status: 'confirmed', executionStatus: {} } },
    { txHash: hash(1), txStatus: { status: 'pending' } },
  ]);
});

test('a released preview cannot hide a visible detail with the same identifier', async () => {
  const visible = entry(7);
  const cancelled = { ...visible, hash: 'cancelled bytes', lifecycle: { status: 'rejected' } };
  const wallet = history([cancelled, visible]);
  const detail = await midnight.historyDetail(wallet, null, visible.identifiers[0]);
  assert.equal(detail?.hash, visible.hash);
  assert.equal(detail?.status, 'finalized');
  assert.equal(wallet.reads, 1);
});
