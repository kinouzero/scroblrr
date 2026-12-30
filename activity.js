// Aggregate only observed sessions. A missing signal cannot tell us what played during a gap.
export function activity(sessions, watches) {
  const groups = new Map();
  for (const { id, device, platform, outcome, interruptions } of sessions) {
    const key = JSON.stringify([device, platform]);
    const row = groups.get(key) ?? { device, platform, sessions: 0, interruptions: 0, confirmed: 0, recovered: 0,
      pending: 0, deliveries: 0, deliverySeconds: 0 };
    row.sessions++;
    row.interruptions += interruptions || 0;
    const watch = watches.get(id);
    if (watch) {
      row.confirmed++;
      if (watch.recovered || outcome === 'recovered') row.recovered++;
      if (watch.catalogPending) row.pending++;
      for (const receipt of Object.values(watch.receipts ?? {})) {
        const elapsed = Date.parse(receipt.sentAt) - Date.parse(watch.watchedAt);
        if (!Number.isFinite(elapsed) || elapsed < 0) continue;
        row.deliveries++;
        row.deliverySeconds += Math.round(elapsed / 1000);
      }
    }
    groups.set(key, row);
  }
  return { sessions, readers: [...groups.values()] };
}

// Explicitly select numeric counters. The download must never serialize arbitrary provider or reader fields.
export function diagnostic(report, waiting, health, backup) {
  const result = {
    days: 7, sessions: report.sessions.length,
    interruptions: report.readers.reduce((sum, item) => sum + item.interruptions, 0),
    recorded: report.readers.reduce((sum, item) => sum + item.confirmed, 0),
    recovered: report.readers.reduce((sum, item) => sum + item.recovered, 0),
    waiting: waiting.count, blocked: waiting.blocked,
    catalogs: { ok: 0, limited: 0, unavailable: 0 },
    deliveries: { sent: 0, unchanged: 0, failed: 0, uncertain: 0, pending: 0 },
  };
  for (const { state } of Object.values(health.providers)) {
    if (Object.hasOwn(result.catalogs, state)) result.catalogs[state]++;
  }
  for (const { status, count } of health.deliveries) {
    const name = ['missing-id', 'awaiting-id', 'dispatching'].includes(status) ? 'pending' : status;
    if (Object.hasOwn(result.deliveries, name)) result.deliveries[name] += count;
  }
  if (['waiting', 'checking', 'verified', 'failed'].includes(backup?.status)) result.backup = backup.status;
  return result;
}
