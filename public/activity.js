import { dateFormat, element, exitReasons, retryDateFormat, watchArtwork, watchLabel } from './dashboard.js';

const $ = (id) => document.getElementById(id);
const clock = new Intl.DateTimeFormat('fr-FR', { timeStyle: 'medium' });
const outcomes = {
  playing: 'En cours', paused: 'En pause', buffering: 'Chargement', interrupted: 'Signal perdu',
  unconfirmed: 'Fin non confirmée', confirmed: 'Fin confirmée', recovered: 'Fin récupérée',
  ignored: 'Ignoré', duplicate: 'Doublon écarté', pending: 'Vérification en cours',
};
const actions = { ...outcomes, start: 'Début du suivi', play: 'Lecture', pause: 'Pause', seek: 'Déplacement',
  interruption: 'Interruption du signal', stop: 'Arrêt', next: 'Changement de titre' };

function duration(seconds) {
  const full = Math.max(0, Math.floor(seconds || 0));
  const pad = (n) => String(n).padStart(2, '0');
  return (full >= 3600 ? Math.floor(full / 3600) + ':' : '') + pad(Math.floor(full / 60) % 60) + ':' + pad(full % 60);
}

function search(api, mediaLink) {
  const dialog = $('search-dialog');
  const input = $('library-query');
  const filter = $('repeat-filter');
  const result = $('library-results');
  let revision = 0;
  let page = 1;
  let timer;

  function row(item) {
    const li = element('li');
    const copy = element('div');
    copy.append(mediaLink(item), element('small', [item.episode && 'S' + item.episode.season + ' E' + item.episode.number,
      item.platform, dateFormat.format(new Date(item.watchedAt))].filter(Boolean).join(' · ')));
    li.append(watchArtwork(item), copy);
    if (item.viewings > 1) li.append(element('span', item.viewing === 1 ? '1ʳᵉ lecture' : 'Revu × ' + (item.viewing - 1), 'repeat-badge'));
    return li;
  }

  async function load(target) {
    clearTimeout(timer);
    const request = ++revision;
    const params = new URLSearchParams({ q: input.value.trim(), repeats: Number(filter.checked), page: target });
    result.setAttribute('aria-busy', 'true');
    try {
      const data = await api('library?' + params);
      if (request !== revision || !dialog.open) return;
      page = data.page;
      const stats = [data.total + (data.total > 1 ? ' visionnages' : ' visionnage')];
      if (data.repeats) stats.push(data.repeats + (data.repeats > 1 ? ' revisionnages' : ' revisionnage'));
      if (data.repeatedSeconds) stats.push(duration(data.repeatedSeconds) + ' en relecture');
      $('library-count').textContent = data.total ? stats.join(' · ') : 'Aucun résultat dans la bibliothèque.';
      result.replaceChildren(...data.items.map(row));
      $('library-pages').hidden = data.pageCount <= 1;
      $('library-page').textContent = page + ' / ' + data.pageCount;
      $('library-prev').disabled = page <= 1;
      $('library-next').disabled = page >= data.pageCount;
      dialog.scrollTop = 0;
    } catch (error) {
      if (request === revision) $('library-count').textContent = error.message;
    } finally {
      if (request === revision) result.removeAttribute('aria-busy');
    }
  }

  function open(repeats = false) {
    if (document.querySelector('dialog[open]') || $('dashboard').hidden) return;
    filter.checked = repeats;
    input.value = '';
    $('library-pages').hidden = true;
    $('library-count').textContent = 'Recherche…';
    dialog.showModal();
    input.focus();
    void load(1);
  }
  $('search-open').addEventListener('click', () => open());
  document.addEventListener('keydown', (event) => {
    if (event.key.toLowerCase() !== 'k' || !(event.metaKey || event.ctrlKey) || $('dashboard').hidden) return;
    if (document.querySelector('dialog[open]') && !dialog.open) return;
    event.preventDefault();
    if (dialog.open) input.select();
    else open();
  });
  input.addEventListener('input', () => {
    revision++;
    clearTimeout(timer);
    timer = setTimeout(() => load(1), 250);
  });
  filter.addEventListener('change', () => load(1));
  $('library-prev').addEventListener('click', () => load(page - 1));
  $('library-next').addEventListener('click', () => load(page + 1));
  dialog.addEventListener('close', () => {
    revision++;
    clearTimeout(timer);
    result.replaceChildren();
  });
  return () => { if (dialog.open) void load(page); };
}

function sessionCard(session) {
  const card = element('details', '', 'session-card');
  card.dataset.session = session.id;
  const top = element('summary');
  const heading = element('div');
  heading.append(element('strong', watchLabel(session)),
    element('small', [session.device, session.platform, dateFormat.format(session.startedAt)].filter(Boolean).join(' · ')));
  const state = element('span', outcomes[session.outcome] ?? 'En attente', 'session-outcome');
  state.dataset.outcome = session.outcome;
  top.append(heading, state);
  const list = element('ol', '', 'session-events');
  card.addEventListener('toggle', () => {
    if (!card.open || list.childElementCount) return;
    for (const entry of session.events) {
      const row = element('li');
      const position = Number.isFinite(entry.position) ? duration(entry.position) : '';
      const offset = Number.isFinite(entry.from) ? duration(entry.from) + ' → ' + position : position;
      const label = [actions[entry.type] ?? 'Signal', exitReasons[entry.reason]].filter(Boolean).join(' · ');
      row.append(element('time', clock.format(entry.at)), element('span', label), element('small', offset));
      list.append(row);
    }
  });
  card.append(top, element('p', 'Temps observé · ' + duration(session.observed) +
    (session.duration ? ' sur ' + duration(session.duration) : ''), 'stats-note'), list);
  return card;
}

function readerCard(row) {
  const card = element('section', '', 'reader-sample');
  card.append(element('h3', [row.device, row.platform].filter(Boolean).join(' · ') || 'Lecteur'));
  const list = element('dl');
  for (const [label, value] of [['Sessions', row.sessions], ['Coupures', row.interruptions],
    ['Enregistrées', row.confirmed], ['Récupérées', row.recovered], ['En attente', row.pending],
    ['Délai moyen d’envoi', row.deliveries ? duration(row.deliverySeconds / row.deliveries) : '—']]) {
    const metric = element('div');
    metric.append(element('dt', label), element('dd', String(value)));
    list.append(metric);
  }
  card.append(list);
  return card;
}

export function initializeActivity(api, mediaLink) {
  const refreshSearch = search(api, mediaLink);
  const dialog = $('activity-dialog');
  const report = $('activity-report');
  let data;
  let revision = 0;
  function show(readers) {
    $('activity-sessions').setAttribute('aria-pressed', String(!readers));
    $('activity-readers').setAttribute('aria-pressed', String(readers));
    if (!data) return;
    const expanded = new Set([...report.querySelectorAll('details[open]')].map((item) => item.dataset.session));
    const focused = document.activeElement?.closest('details')?.dataset.session;
    report.replaceChildren(...(readers ? data.readers.map(readerCard) : data.sessions.map(sessionCard)));
    for (const card of report.querySelectorAll('details')) {
      if (expanded.has(card.dataset.session)) card.open = true;
      if (focused === card.dataset.session) card.querySelector('summary').focus({ preventScroll: true });
    }
    $('activity-summary').textContent = data.sessions.length ?
      '7 derniers jours · ' + data.sessions.length + (data.sessions.length === 1 ? ' session observée' : ' sessions observées') +
        (data.sessions.length === 128 ? ' (limite atteinte)' : '') +
        (readers ? ' · Le délai moyen utilise les envois horodatés.' : '') :
      'Aucune session à afficher sur les sept derniers jours.';
  }
  $('activity-sessions').addEventListener('click', () => show(false));
  $('activity-readers').addEventListener('click', () => show(true));
  async function load() {
    const current = ++revision;
    try {
      const result = await api('activity');
      if (current !== revision || !dialog.open) return;
      if (data && JSON.stringify(data) === JSON.stringify(result)) return;
      data = result;
      show($('activity-readers').getAttribute('aria-pressed') === 'true');
    } catch (error) {
      if (current !== revision) return;
      data = undefined;
      report.replaceChildren();
      $('activity-summary').textContent = error.message;
    }
  }
  $('activity-open').addEventListener('click', () => {
    dialog.showModal();
    $('activity-summary').textContent = 'Chargement…';
    void load();
  });
  dialog.addEventListener('close', () => { revision++; data = undefined; report.replaceChildren(); });
  return (privateMode, historyChanged) => {
    if (historyChanged) refreshSearch();
    if (!dialog.open) return;
    if (!privateMode) return void load();
    revision++;
    data = undefined;
    report.replaceChildren();
    $('activity-summary').textContent = 'Activité masquée en mode privé.';
  };
}

export function backupStatus(backup) {
  const label = { waiting: 'En attente', checking: 'En cours', verified: 'Vérifiée', failed: 'Échec' }[backup.status];
  return { label: label ?? 'Inconnue', detail: backup.checkedAt && retryDateFormat.format(new Date(backup.checkedAt)),
    tone: backup.status === 'verified' ? 'active' : backup.status === 'failed' ? 'offline' : 'waiting' };
}

// Coalesce background signals without starving a slower HTTP response. Only explicit
// navigation or a local setting change makes the in-flight snapshot obsolete.
export function snapshotRefresh(load) {
  let running;
  return async function refresh(replace = false) {
    if (running) {
      running.repeat = true;
      running.obsolete ||= replace;
      return;
    }
    const request = { repeat: false, obsolete: false };
    running = request;
    try { await load(() => request.obsolete); }
    finally {
      running = undefined;
      if (request.repeat) void refresh();
    }
  };
}

// Refresh via the authenticated status route. The stream carries no account data.
export function streamStatus(refresh) {
  let stream;
  let startup;
  let lastMessage = 0;
  let lastRefresh = Date.now();
  function visible() {
    return !document.hidden && !$('dashboard').hidden;
  }
  function request() {
    clearTimeout(startup);
    lastRefresh = Date.now();
    refresh();
  }
  function connect() {
    if (!visible() || stream || !window.EventSource) return;
    const source = new EventSource('/api/events');
    stream = source;
    source.onmessage = ({ data }) => {
      if (stream !== source) return;
      lastMessage = Date.now();
      if (data === 'changed' || data === 'ready') request();
    };
    source.onerror = () => {
      if (stream !== source) return;
      lastMessage = 0;
      if (source.readyState === EventSource.CLOSED) stream = undefined;
    };
  }
  function disconnect() {
    clearTimeout(startup);
    stream?.close();
    stream = undefined;
    lastMessage = 0;
  }
  connect();
  // The initial ready signal normally loads the first snapshot. A buffering proxy
  // must not delay the dashboard until the first fallback polling cycle.
  if (stream) startup = setTimeout(request, 250);
  else request();
  setInterval(() => {
    if (!visible()) return;
    const now = Date.now();
    if (now - lastMessage >= 35000 || now - lastRefresh >= 60000) request();
    if (!stream) connect();
  }, 5000);
  document.addEventListener('visibilitychange', () => {
    if (!visible()) disconnect();
    else {
      connect();
      if (!stream) request();
    }
  });
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', connect);
}
