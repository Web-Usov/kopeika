import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { announce, sendOne } from '../../scripts/return-notice.ts';

test('private recipients only, no repeats, consent rechecked before sending', async (t) => {
  const db = new DatabaseSync(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'kopeika-return-'));
  const path = join(dir, 'receipt');
  t.after(() => {
    db.close();
    if (existsSync(path)) unlinkSync(path);
    rmdirSync(dir);
  });
  db.exec(`CREATE TABLE users(id INTEGER, notify INTEGER, lang TEXT);
  INSERT INTO users VALUES (-1,1,'ru'),(0,1,'ru'),(1,0,'ru'),(2,1,'ru'),(2,1,'ru'),(3,1,'ru'),(4,1,'en')`);
  assert.deepEqual(await announce(db, path), { dryRun: true, eligible: 3, excluded: 1, alreadyClaimed: false });
  assert.equal(existsSync(path), false);
  const seen: number[] = [];
  const result = await announce(
    db,
    path,
    async (id, text) => {
      await assert.rejects(announce(db, path, assert.fail), { code: 'EEXIST' });
      seen.push(id);
      assert.match(text, id === 2 ? /^Привет! 👋 Копейка/ : /^Hi! 👋 Kopeika/);
      db.exec('UPDATE users SET notify=0 WHERE id=3');
      return 'accepted';
    },
    async () => {},
  );
  assert.deepEqual(seen, [2, 4]);
  assert.ok('accepted' in result);
  assert.equal(result.accepted, 2);
  assert.equal(result.revoked, 1);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(path, 'utf8').trim().split('\n').at(-1) ?? '').phase, 'finished');
  await assert.rejects(announce(db, path, assert.fail), { code: 'EEXIST' });
});

test('accept only a verified private Telegram response and never retry an uncertain request', async () => {
  const send = (status: number, data: unknown) =>
    sendOne('fixture', 1, 'notice', async () => Response.json(data, { status }));
  const success = { ok: true, result: { chat: { id: 1, type: 'private' }, message_id: 1 } };
  assert.equal(await send(200, success), 'accepted');
  success.result.chat.id = 2;
  assert.equal(await send(200, success), 'unknown');
  assert.equal(await send(403, { ok: false, error_code: 403 }), 'forbidden');
  assert.equal(await send(400, { ok: false, error_code: 400 }), 'failed');
  assert.equal(await send(502, { ok: false, error_code: 502 }), 'unknown');
  let attempts = 0;
  assert.equal(
    await sendOne('fixture', 1, 'notice', async () => {
      attempts++;
      throw new Error();
    }),
    'unknown',
  );
  assert.equal(attempts, 1);
});

test('an interrupted request leaves the campaign locked without logging recipients', async (t) => {
  const db = new DatabaseSync(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'kopeika-return-'));
  const path = join(dir, 'receipt');
  t.after(() => {
    db.close();
    if (existsSync(path)) unlinkSync(path);
    rmdirSync(dir);
  });
  db.exec('CREATE TABLE users(id INTEGER, notify INTEGER, lang TEXT); INSERT INTO users VALUES (987654321,1,NULL)');
  await assert.rejects(
    announce(db, path, async () => {
      throw new Error('interrupted');
    }),
    /interrupted/,
  );
  const marker = readFileSync(path, 'utf8');
  assert.match(marker, /"phase":"sending"/);
  assert.doesNotMatch(marker, /987654321|interrupted/);
  await assert.rejects(announce(db, path, assert.fail), { code: 'EEXIST' });
});
