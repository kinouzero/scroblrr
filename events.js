import { UserError } from './storage.js';

// Invalidate an account snapshot without ever putting watch or credential data on the stream.
export function openEvents(current, signal) {
  const groups = new Map();
  let total = 0;
  function broadcast(group, message) {
    for (const [res, valid] of group.clients) {
      if (res.writableEnded || res.destroyed) continue;
      if (!valid() || res.writableNeedDrain) res.end();
      else res.write(message);
    }
  }
  function change(owner) {
    const group = groups.get(owner);
    if (!group || group.pending) return;
    group.pending = setTimeout(() => {
      group.pending = undefined;
      broadcast(group, 'data: changed\n\n');
    }, 350).unref();
  }
  function subscribe(req, res, owner) {
    const group = groups.get(owner) ?? { clients: new Map() };
    if (total >= 128 || group.clients.size >= 6) throw new UserError(429, 'Trop de tableaux de bord ouverts.');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'private, no-store, no-transform',
      'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
    });
    res.write('retry: 5000\ndata: ready\n\n');
    groups.set(owner, group);
    group.clients.set(res, () => current(req)?.id === owner);
    total++;
    res.once('close', () => {
      if (group.clients.delete(res)) total--;
      if (group.clients.size) return;
      clearTimeout(group.pending);
      groups.delete(owner);
    });
  }
  const heartbeat = setInterval(() => {
    for (const group of groups.values()) broadcast(group, 'data: heartbeat\n\n');
  }, 15000).unref();
  signal.addEventListener('abort', () => {
    clearInterval(heartbeat);
    for (const group of groups.values()) {
      clearTimeout(group.pending);
      for (const res of group.clients.keys()) res.end();
    }
  }, { once: true });
  return { subscribe, change };
}
