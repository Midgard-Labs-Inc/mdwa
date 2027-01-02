#!/usr/bin/env node
// Checks where a wallet's birthday lands (extension/src/birthday.js) under
// Node against an in-process stub indexer. It needs no network and no
// browser.
//
//   node scripts/birthday-check.mjs
//
// Covered: a new wallet at the tip; an instant (when a phrase was created, as
// the wallet's later networks use, or a restore's date) at the last block at
// or before it, the start before the first block, the tip after it; which
// instant the shared wallet's later networks use: a date stored with the seed
// (a restore's or a rescan's) over when a created phrase was made.
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { birthdayBlock, birthdayInstant, sharedInstant, shieldedAnchor } from '../extension/src/birthday.js';

let checks = 0;
const ok = async (label, fn) => { await fn(); checks++; console.log(`ok  ${label}`); };

// A chain of 20 blocks, one every 6 seconds from 1 January 2026 00:00:03 UTC.
const FIRST = Date.UTC(2026, 0, 1, 0, 0, 3);
const TIP = 19;
const blockOf = h => (h >= 0 && h <= TIP ? { height: h, timestamp: FIRST + h * 6000, protocolVersion: 1, zswapEndIndex: 0 } : null);
let replies = [];
const pages = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const { query, variables } = JSON.parse(Buffer.concat(chunks));
  res.writeHead(200, { 'content-type': 'application/json' });
  if (query.includes('zswapLedgerEvents')) {
    if (query.includes('fenrirBlockTransactions')) pages.push(variables);
    return res.end(JSON.stringify(replies.shift() ?? { errors: [{ message: 'unexpected query' }] }));
  }
  const block = blockOf(variables?.h ?? TIP);
  if (block && block.height >= 14) block.zswapEndIndex = 1;
  res.end(JSON.stringify({ data: { block } }));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const indexer = `http://127.0.0.1:${server.address().port}/graphql`;
const at = h => ({ height: h, time: blockOf(h).timestamp });

await ok('a new wallet is born at the tip', async () => assert.deepEqual(await birthdayBlock(indexer), at(TIP)));
await ok('a creation time between two blocks gives the block before it', async () => {
  assert.deepEqual(await birthdayBlock(indexer, blockOf(7).timestamp + 5999), at(7));
  assert.deepEqual(await birthdayBlock(indexer, blockOf(7).timestamp), at(7));
});
await ok('a creation time before the first block is the start, one after the tip the tip', async () => {
  assert.equal(await birthdayBlock(indexer, FIRST - 1), null);
  assert.deepEqual(await birthdayBlock(indexer, blockOf(TIP).timestamp + 60000), at(TIP));
});
await ok('a restore date is placed by the same lookup, from 00:00 UTC', async () => {
  assert.equal(await birthdayBlock(indexer, birthdayInstant('2026-01-01')), null);
  assert.deepEqual(await birthdayBlock(indexer, birthdayInstant('2026-01-02')), at(TIP));
});
await ok('the shared wallet\'s later networks use its stored date, created or restored', async () => {
  const createdAt = blockOf(7).timestamp;
  assert.equal(sharedInstant({ restored: false, createdAt, date: null }), createdAt);
  assert.equal(sharedInstant({ restored: true, createdAt, date: null }), null);
  assert.equal(sharedInstant({ restored: false, createdAt, date: '2026-01-02' }), birthdayInstant('2026-01-02'));
  assert.equal(sharedInstant({ restored: true, createdAt, date: '2026-01-02' }), birthdayInstant('2026-01-02'));
});

// A tagged Ledger 9 output at Merkle index 0. Its event id is independent
// of its leaf number. Exercise the real event decoder on both paths.
const output = {
  id: 713, protocolVersion: 2001100,
  raw: '6d69646e696768743a6576656e745b7631345d3a040021012a0100000000000000000000000000000000000000000000000000000000000000000000010101010101010101010101010101010101010101010101010101010101010101020100',
};
const hash = '11'.repeat(32);
const anchor = () => shieldedAnchor(indexer, TIP, 2000000n);
const expected = { height: 14, eventId: output.id, mtIndex: 0n, protocolVersion: 2001100n };
const withOutput = { id: 101, zswapLedgerEvents: [output] };
const empty = { id: 102, zswapLedgerEvents: [] };
const page = (transactions, nextAfter, extra = {}) => ({
  data: { fenrirBlockTransactions: { transactions, nextAfter, generation: 0, blockHash: hash, ...extra } },
});
const tooMany = { errors: [{ message: 'too many transactions', extensions: { code: 'PAGE_REQUIRED' } }] };

await ok('ordinary blocks use the portable transaction query', async () => {
  replies = [{ data: { block: { transactions: [withOutput] } } }];
  assert.deepEqual(await anchor(), expected);
  assert.equal(pages.length, 0);
});

await ok('a busy block can put the wallet anchor on the fourth page', async () => {
  // IDs increase but can have gaps. The cursor names the last transaction.
  const full = last => page(Array.from({ length: 100 }, (_, i) => ({ ...empty, id: last - 99 + i })), last);
  replies = [tooMany, full(101), full(205), full(306), page([{ ...withOutput, id: 307 }], null)];
  assert.deepEqual(await anchor(), expected);
  assert.deepEqual(pages.map(p => [p.h, p.after, p.generation]), [
    [14, null, null], [14, 101, 0], [14, 205, 0], [14, 306, 0],
  ]);
});

for (const [label, reply] of [
  ['a new generation', page([empty], null, { generation: 1 })],
  ['a different block', page([empty], null, { blockHash: '22'.repeat(32) })],
  ['a stuck cursor', page([empty], 101)],
  ['a cursor beyond the last transaction', page([empty], 104)],
  ['a transaction repeated across pages', page([withOutput], null)],
  ['transactions out of order', page([{ ...empty, id: 103 }, empty], null)],
  ['an unsafe transaction id', page([{ ...empty, id: Number.MAX_SAFE_INTEGER + 1 }], null)],
  ['a missing list of events', page([{ id: 102 }], null)],
  ['a missing cursor', page([empty], undefined)],
  ['a missing block', { data: { fenrirBlockTransactions: null } }],
  ['a rewind', { errors: [{ message: 'chain rewound', extensions: { code: 'CHAIN_REWOUND' } }] }],
]) await ok(label + ' discards even a plausible anchor from the previous page', async () => {
  replies = [tooMany, page([withOutput], 101), reply];
  await assert.rejects(anchor(), /page|rewound/);
  assert.equal(replies.length, 0);
});

await ok('the last output must still agree with the tree after paging', async () => {
  replies = [tooMany, page([empty], null)];
  await assert.rejects(anchor(), /no output/);
});

await ok('a malformed event id cannot become the wallet cursor', async () => {
  replies = [tooMany, page([{ id: 1, zswapLedgerEvents: [{ ...output, id: '713' }] }], null)];
  await assert.rejects(anchor(), /event id/);
});

await ok('unrelated indexer errors never request pages', async () => {
  const before = pages.length;
  replies = [{ errors: [{ message: 'unavailable', extensions: { code: 'INDEX_READ' } }] }];
  await assert.rejects(anchor(), /unavailable/);
  assert.equal(pages.length, before);
});

server.close();
console.log(`\n${checks} checks passed`);
