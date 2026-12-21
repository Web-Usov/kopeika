// One-shot return notice. This campaign has already run. The default CLI only counts eligible users.
// Keep the original marker across deployments. Losing it or running on another host bypasses deduplication.
import { closeSync, existsSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { createT, pickLang } from '../shared/i18n/index.ts';

const receipt = '/var/lib/kopeika-return-20261222.jsonl';
type Outcome = 'accepted' | 'forbidden' | 'failed' | 'unknown';
type Send = (id: number, text: string) => Promise<Outcome>;

export async function sendOne(
  token: string,
  id: number,
  text: string,
  request: typeof fetch = fetch,
): Promise<Outcome> {
  try {
    const response = await request(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: id, text }),
    });
    const data = await response.json();
    if (
      response.ok &&
      data.ok === true &&
      data.result?.chat?.type === 'private' &&
      data.result.chat.id === id &&
      Number.isSafeInteger(data.result.message_id)
    )
      return 'accepted';
    if (data.ok === false && data.error_code === 403) return 'forbidden';
    if (data.ok === false && data.error_code >= 400 && data.error_code < 500) return 'failed';
  } catch {
    // Network errors may include the bot URL. Never log them or retry a possible success.
  }
  return 'unknown';
}

export async function announce(
  db: DatabaseSync,
  path: string,
  send?: Send,
  pause: (ms: number) => Promise<void> = sleep,
) {
  const users = db.prepare('SELECT DISTINCT id FROM users WHERE id > 0 AND notify = 1 ORDER BY id').all() as {
    id: number;
  }[];
  const { excluded } = db
    .prepare('SELECT count(DISTINCT id) AS excluded FROM users WHERE id > 0 AND notify IS NOT 1')
    .get() as { excluded: number };
  const allowed = db.prepare('SELECT lang FROM users WHERE id = ? AND notify = 1');
  if (users.some(({ id }) => !Number.isSafeInteger(id) || id <= 0)) throw new Error();
  const counts = { eligible: users.length, excluded, accepted: 0, forbidden: 0, failed: 0, unknown: 0, revoked: 0 };
  if (!send) return { dryRun: true, eligible: users.length, excluded, alreadyClaimed: existsSync(path) };

  // O_EXCL claims this entire campaign once. Keep the claim even on a crash.
  const fd = openSync(path, 'wx', 0o600);
  function record(phase: string) {
    writeFileSync(fd, `${JSON.stringify({ time: new Date().toISOString(), phase, ...counts })}\n`);
    fsyncSync(fd);
  }
  try {
    record('claimed');
    const dir = openSync(dirname(path), 'r');
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
    for (const [index, { id }] of users.entries()) {
      if (index) await pause(1000);
      const current = allowed.get(id);
      if (!current) {
        counts.revoked++;
      } else {
        record('sending');
        const t = createT(pickLang(typeof current.lang === 'string' ? current.lang : null));
        counts[await send(id, t('bot.returnNotice'))]++;
      }
      record('recorded');
    }
    record('finished');
    return counts;
  } finally {
    closeSync(fd);
  }
}

async function main(args: string[]) {
  if (args.length && (args.length !== 1 || args[0] !== '--send')) throw new Error();
  const { DB_PATH, BOT_TOKEN } = process.env;
  if (!DB_PATH || (args.length && !BOT_TOKEN)) throw new Error();
  // Never import db.ts here: opening the app database would also run migrations.
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const send: Send | undefined = args.length && BOT_TOKEN ? (id, text) => sendOne(BOT_TOKEN, id, text) : undefined;
    const result = await announce(db, receipt, send);
    console.log(JSON.stringify(result));
    if ('accepted' in result && result.accepted !== result.eligible) process.exitCode = 1;
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(
      error.code === 'EEXIST' ? 'Campaign already claimed.' : 'Check arguments, environment and campaign state.',
    );
    process.exitCode = 1;
  });
}
