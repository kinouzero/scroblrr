import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { settingSecret } from './storage.js';

const digest = (value) => createHash('sha256').update(value).digest();

export async function webhookConfig() {
  const url = await settingSecret('SCROBLRR_WEBHOOK_URL');
  const secret = await settingSecret('SCROBLRR_WEBHOOK_SECRET');
  const owner = process.env.SCROBLRR_WEBHOOK_OWNER?.trim().toLowerCase();
  if (!url && !secret && !owner) return;
  let target;
  try { target = new URL(url); } catch { throw new Error('Invalid SCROBLRR_WEBHOOK_URL'); }
  if (target.protocol !== 'https:' || target.username || target.password || target.hash ||
      !secret || secret.length < 32 || !/^[a-z0-9][a-z0-9_.-]{2,63}$/.test(owner ?? '')) {
    throw new Error('Configure a fixed HTTPS webhook, a local owner, and a secret of at least 32 characters');
  }
  return { owner, url: target.href, secret, binding: digest(JSON.stringify([owner, target.href, secret])).toString('hex') };
}

async function postWatch(config, event, signal) {
  const { id, title, episode, platform, watchedAt, ids, observedSeconds } = event;
  // TVDB can be added later. Keep the payload stable across deliveries of the same ID.
  const body = JSON.stringify({ type: 'watch.completed', id, title, episode, platform, watchedAt,
    ids: { tmdb: ids.tmdb }, observedSeconds });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', config.secret).update(timestamp + '.' + body).digest('hex');
  const timeout = AbortSignal.timeout(6000);
  let response;
  try {
    response = await fetch(config.url, { method: 'POST', redirect: 'manual', body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': id,
        'Scroblrr-Timestamp': timestamp, 'Scroblrr-Signature': 'sha256=' + signature } });
  } catch {
    return { status: 0, retryAt: 0 };
  }
  const after = response.headers.get('Retry-After') ?? '';
  const retryAt = /^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after);
  // Headers establish the delivery outcome even if closing an unused response stream fails.
  await response.body?.cancel().catch(() => {});
  return { status: response.status, retryAt: Number.isSafeInteger(retryAt) ? retryAt : 0 };
}

export function webhookWorker(config, history, signal, logger, delivering) {
  let timer;
  let running = false;
  function schedule(delay = 0) {
    if (signal?.aborted || running) return;
    clearTimeout(timer);
    timer = setTimeout(run, Math.min(3600000, Math.max(delay, 0))).unref();
  }

  async function deliver(job) {
    const { id, attempts, expires } = job;
    const event = history.get(id);
    if (!event || event.corrected || !event.ids?.tmdb || Date.now() >= expires) {
      history.settleWebhook(id, config.binding);
      return;
    }
    delivering.set('webhook', id);
    try {
      const { status, retryAt } = await postWatch(config, event, signal);
      if (!status && signal?.aborted) return;
      const ok = status >= 200 && status < 300;
      const retry = !status || status === 408 || status === 429 || status >= 500;
      const now = Date.now();
      const next = Math.max(retryAt, now + Math.min(3600000, 30000 * 2 ** attempts));
      // A receiver limit also applies to jobs queued while this request was in flight.
      const cooldown = status === 429 || (status === 503 && retryAt > now) ? next : undefined;
      history.settleWebhook(id, config.binding, retry && attempts < 9 && next < expires ? next : undefined, cooldown);
      logger.log(ok ? 'info' : 'warn', ok ? 'webhook.sent' : 'webhook.failed',
        { watchId: id, httpStatus: status, attempts: attempts + 1 });
    } finally { delivering.delete('webhook'); }
  }

  async function run() {
    if (signal?.aborted) return;
    running = true;
    let delay;
    try {
      const job = history.nextWebhook(config.binding);
      if (!job) return;
      const remaining = Math.min(job.next, job.expires) - Date.now();
      if (remaining > 0) delay = remaining;
      else {
        await deliver(job);
        delay = 250;
      }
    } catch (error) {
      logger.log('error', 'webhook.storage_failed', { errorType: error.name });
      delay = 30000;
    } finally { running = false; }
    schedule(delay);
  }
  schedule();
  return schedule;
}

export function metricsEndpoint(token) {
  if (token && !/^[a-zA-Z0-9._~-]{32,256}$/.test(token)) throw new Error('Invalid SCROBLRR_METRICS_TOKEN');
  const key = token && digest('Bearer ' + token);
  const counters = new Map([
    ['watch.recorded', 'watches'], ['watch.identified', 'identifications'], ['tracker.delivery_completed', 'deliveries'],
    ['tracker.delivery_failed', 'delivery_errors'], ['playback.persistence_failed', 'persistence_errors'],
    ['catalog.lookup_failed', 'catalog_errors'], ['webhook.sent', 'webhooks'], ['webhook.failed', 'webhook_errors'],
  ]);
  const values = new Map();
  return {
    enabled: Boolean(key),
    authorized: (header) => Boolean(key && typeof header === 'string' && timingSafeEqual(digest(header), key)),
    observe(event) {
      if (counters.has(event)) values.set(event, (values.get(event) ?? 0) + 1);
    },
    render(lan) {
      const lines = [];
      function metric(name, type, value) {
        lines.push('# TYPE scroblrr_' + name + ' ' + type, 'scroblrr_' + name + ' ' + value);
      }
      metric('uptime_seconds', 'gauge', Math.floor(process.uptime()));
      metric('resident_memory_bytes', 'gauge', process.memoryUsage.rss());
      if (lan) {
        metric('collector_up', 'gauge', Number(lan.state === 'ok'));
        metric('collector_restarts_total', 'counter', lan.restarts);
        if (lan.lastSignalAt) metric('collector_last_signal_timestamp_seconds', 'gauge', Math.floor(lan.lastSignalAt / 1000));
      }
      for (const [event, name] of counters) metric(name + '_total', 'counter', values.get(event) ?? 0);
      return lines.join('\n') + '\n';
    },
  };
}
