import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';

export function savedHistory(file) {
  if (!existsSync(file + '.sqlite')) return { events: [] };
  const db = new DatabaseSync(file + '.sqlite', { readOnly: true });
  try {
    const events = db.prepare('SELECT payload FROM watches ORDER BY watched DESC, seq DESC').all().map(({ payload }) => JSON.parse(payload));
    return { events, ...JSON.parse(db.prepare('SELECT schedule FROM metadata').get().schedule) };
  } finally { db.close(); }
}
