// Listing big buckets against a fake Cloud Storage: pages are read one at a
// time and only totals are kept (the nightly refresh once ran out of memory).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const PER_PAGE = 1000;
const names = [];
for (let d = 1; d <= 9; d++) {
  const id = `2026120${d}T020000Z`;
  for (let i = 0; i < 400; i++) names.push(`runs/${id}/firestore/default/output-${i}`);
  if (d !== 9) names.push(`runs/${id}/manifest.json`);
}
names.push('runs/not-a-set/x');
for (let i = 0; i < 2500; i++) names.push(`files/b/o/img-${i}`);
const pages = [];
let downloads = 0;
let failPage = 0;

const server = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.searchParams.get('alt') === 'media') {
    downloads++;
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ status: 'succeeded', steps: {}, firestore: {}, storage: {} }));
  }
  const match = names.filter((n) => n.startsWith(u.searchParams.get('prefix')));
  const from = Number(u.searchParams.get('pageToken') || 0);
  pages.push({ prefix: u.searchParams.get('prefix'), from, fields: u.searchParams.get('fields') });
  if (failPage && pages.length === failPage) { res.statusCode = 403; return res.end('{"error":{"code":403,"message":"no access"}}'); }
  const items = match.slice(from, from + PER_PAGE).map((name) => ({ name, size: '10' }));
  res.setHeader('content-type', 'application/json');
  return res.end(JSON.stringify({ items, ...(from + PER_PAGE < match.length ? { nextPageToken: String(from + PER_PAGE) } : {}) }));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.STORAGE_EMULATOR_HOST = `http://127.0.0.1:${server.address().port}`;
process.env.GOOGLE_CLOUD_PROJECT = 'demo';
const { listSets, storeBytes } = await import('../lib/cloud.js');
test.after(() => { server.close(); server.closeAllConnections(); });

test('storeBytes adds up every page and asks only for names and sizes', async () => {
  pages.length = 0;
  assert.equal(await storeBytes('b'), 25000);
  assert.deepEqual(pages.map((p) => p.from), [0, 1000, 2000]);
  assert.ok(pages.every((p) => p.fields === 'items(name,size),nextPageToken'));
});

test('listSets groups sets across pages, reads only new manifests', async () => {
  const sets = await listSets('b');
  assert.equal(sets.length, 9);
  assert.equal(sets[0].id, '20261209T020000Z');
  assert.notEqual(sets[0].status, 'succeeded');
  assert.ok(sets.slice(1).every((s) => s.status === 'succeeded' && s.bytes === 4010));
  assert.equal(downloads, 8);
  await listSets('b', new Map(sets.map((s) => [s.id, s])));
  assert.equal(downloads, 8);
});

test('a page that cannot be read fails the listing instead of returning part of it', async () => {
  pages.length = 0; failPage = 2;
  await assert.rejects(storeBytes('b'), /no access/);
  failPage = 0;
});
