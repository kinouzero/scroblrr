import {
  catalogStates, dashboardState, dateFormat, dayKey, element, episodeLabel, exitReasons, fetchMonth, groupWatches, historyTime,
  initializeDashboard, initializeMedia, renderOnChange, retryDateFormat, watchArtwork, watchLabel,
} from './dashboard.js';
import { initializeMobile } from './mobile.js';
import { backupStatus, initializeActivity, snapshotRefresh, streamStatus } from './activity.js';
import { initializeIdentity, listAccounts, preferencesDialog } from './identity.js';

const $ = (id) => document.getElementById(id);
const labels = { simkl: 'SIMKL', floppy: 'Floppy', yamtrack: 'Yamtrack' };
const deliveryLabels = { unchanged: 'accepté sans ajout', 'connection-changed': 'suspendu · destination modifiée',
  pending: 'en attente', failed: 'échec', export: 'ancien export',
  'missing-id': 'identifiant compatible requis', 'awaiting-id': 'en attente du catalogue', dispatching: 'en cours', uncertain: 'réception à vérifier' };
const deliveryIssues = {
  authorization: 'autorisation à vérifier', 'rate-limited': 'limite d’envoi atteinte', unavailable: 'service indisponible',
  rejected: 'envoi refusé', 'media-not-found': 'titre ou épisode inconnu du tracker',
  'invalid-response': 'réponse inattendue', network: 'connexion au tracker interrompue', 'delivery-failed': 'échec de l’envoi',
};
const playerStates = {
  playing: ['En lecture', 'active'], paused: ['En pause', 'waiting'], buffering: ['Chargement', 'waiting'],
  waiting: ['En attente', 'idle'], idle: ['En veille', 'idle'], unreachable: ['Hors ligne', 'offline'],
  'pairing-required': ['Appairage requis', 'waiting'],
};
const readerPriority = new Map([['playing', 0], ['buffering', 1], ['paused', 2], ['pairing-required', 3], ['unreachable', 5]]);
const readerStatus = (player) => player.preview?.state ?? player.status;
const playerDetails = { metadata: 'Métadonnées insuffisantes', unclassified: 'Type de contenu non transmis',
  'unknown-app': 'Service de lecture non reconnu' };
const readerOutcomes = { ignored: 'Visionnage ignoré', confirmed: 'Dernière fin confirmée', unconfirmed: 'Dernière fin non confirmée',
  verifying: 'Vérification de l’enchaînement en cours',
  gap: 'Dernière fin non confirmée après une coupure de signal', paused: 'Dernière fin non confirmée après une pause' };
const playbackStates = { playing: 'Lecture', paused: 'En pause', buffering: 'Chargement' };
const serviceUnavailable = 'Le service scroblrr est indisponible.';
const historyDay = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'full' });
let state;
let historyPage = 1;
let historyLoading = false;
let selectedPairing;
let pairingStarting = false;
let playbackReceivedAt = 0;
let playbackDisconnectedAt = Infinity;
let playbackClockTimer;
const playbackClocks = [];
const nowPlayingCards = new Map();
const artworkRetryDelay = 60000;

let activeAccount;
async function api(path, body) {
  const headers = activeAccount ? { 'X-Scroblrr-Account': activeAccount } : {};
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`/api/${path}`, {
    headers, ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  if (path === 'me') activeAccount = response.headers.get('X-Scroblrr-Account');
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error ?? 'Le service est indisponible.'), { status: response.status });
  return result;
}

function notice(message) {
  $('notice').textContent = message ?? '';
  $('notice').hidden = !message;
}

function renderTracker(name, configured, current, urls = []) {
  const badge = $(`${name}-state`);
  badge.textContent = configured ? 'Configuré' : urls.length ? 'À connecter' : 'Hôte manquant';
  badge.dataset.active = String(configured);
  $(`${name}-unavailable`).hidden = urls.length > 0;
  $(`${name}-config`).hidden = urls.length === 0;
  $(`${name}-disconnect`).hidden = !configured;
  const selector = $(`${name}-url`);
  const link = $(`${name}-visit`);
  const secret = $(name + '-config').querySelector('input[type="password"]');
  const optionsChanged = Array.from(selector.options, ({ value }) => value).join('\n') !== urls.join('\n');
  if (optionsChanged) selector.replaceChildren(...urls.map((url) => new Option(url, url)));
  if (current && (optionsChanged || current !== selector.dataset.current)) selector.value = current;
  selector.dataset.current = current ?? '';
  selector.onchange = () => {
    secret.placeholder = current && selector.value === current ?
      (name === 'floppy' ? 'Laisser vide pour la clé actuelle' : 'Laisser vide pour le jeton actuel') : '';
    if (selector.value) link.href = selector.value;
    else link.removeAttribute('href');
  };
  selector.onchange();
}

function renderConnections() {
  for (const reset of connectionTests) reset();
  const trackers = Object.entries(labels).filter(([id]) => id === 'simkl' ? state.connected : state[id]);
  const summary = $('tracker-summary');
  const names = trackers.map(([, label]) => label).join(' · ');
  const message = names || 'Aucun tracker connecté';
  if (summary.textContent !== message) {
    summary.textContent = message;
    summary.dataset.connected = String(Boolean(names));
  }
  $('simkl-state').textContent = state.connected ? 'Connecté' : state.pending ? 'En attente' : 'À connecter';
  $('simkl-state').dataset.active = String(state.connected);
  renderTracker('floppy', state.floppy, state.floppyUrl, state.floppyUrls);
  renderTracker('yamtrack', state.yamtrack, state.yamtrackUrl, state.yamtrackUrls);
  $('simkl-client-fields').hidden = state.simklClientConfigured;
  $('client-id').required = !state.simklClientConfigured;
  $('connect').hidden = state.connected || Boolean(state.pending);
  if (document.activeElement !== $('client-id') && !$('client-id').value) $('client-id').value = state.clientId;
  $('disconnect').hidden = !state.connected && !state.pending;
  $('simkl-test').hidden = !state.connected;
  $('disconnect').textContent = state.pending ? 'Annuler la connexion' : 'Déconnecter';
  $('pin').hidden = !state.pending;
  if (state.pending) {
    $('pin-link').href = state.pending.url;
    $('pin-code').textContent = state.pending.code;
  } else {
    $('pin-link').removeAttribute('href');
    $('pin-code').textContent = '';
  }
  const publicCatalog = $('catalog-public-state');
  publicCatalog.hidden = false;
  publicCatalog.textContent = state.catalog ? 'Automatique' : 'Indisponible';
  publicCatalog.dataset.active = String(state.catalog);
  const tmdb = $('catalog-state');
  tmdb.textContent = state.catalogPersonal ? 'Jeton personnel' : state.catalogShared ? 'Configuré sur le serveur' : 'Facultatif';
  tmdb.dataset.active = String(state.catalogPersonal || state.catalogShared);
  $('catalog-token').placeholder = state.catalogPersonal || state.catalogShared ? 'Laisser vide pour le jeton actuel' : '';
  $('catalog-save').textContent = state.catalogPersonal ? 'Remplacer le jeton' : 'Ajouter le jeton';
  $('catalog-disconnect').hidden = !state.catalogPersonal;
  if (state.error) $('settings-feedback').textContent = state.error;
}

function deliveryStatus(target, status, issue, lookup) {
  const schedule = state.deliverySchedule?.[target];
  const reason = deliveryIssues[issue];
  if (status === 'failed') return reason ?? deliveryLabels.failed;
  if (status === 'uncertain') return [deliveryLabels.uncertain, reason].filter(Boolean).join(' · ');
  if (target === 'simkl' && status === 'missing-id') {
    if (!schedule?.connected) return 'connexion requise';
    if (lookup?.expired) return 'recherche expirée';
    if (lookup) return reason ?? (lookup.kind === 'series' ? 'série à identifier' : 'épisode à identifier');
  }
  if (status !== 'pending' || !schedule) return deliveryLabels[status];
  if (!schedule.connected) return 'connexion requise';
  if (schedule.retryAt) {
    const retry = `reprise le ${retryDateFormat.format(new Date(schedule.retryAt))}`;
    return [reason, retry].filter(Boolean).join(' · ');
  }
  return 'en attente d’envoi';
}

const filterForm = $('history-filters');
let filters = new URLSearchParams();
let searchTimer;
let focusHistory = false;

function toggleFilters(open) {
  $('filter-fields').hidden = !open;
  $('filter-toggle').setAttribute('aria-expanded', String(open));
}

function applyFilters() {
  clearTimeout(searchTimer);
  const query = new URLSearchParams();
  for (const [key, value] of new FormData(filterForm)) {
    if (!value.trim()) continue;
    if (key === 'from' || key === 'until') {
      const date = new Date(value + 'T00:00:00');
      if (key === 'until') date.setDate(date.getDate() + 1);
      query.set(key, date.getTime());
    } else query.set(key, value.trim());
  }
  const invalid = query.has('from') && query.has('until') && Number(query.get('from')) >= Number(query.get('until'));
  $('filter-message').textContent = invalid ? 'La date de début doit précéder la date de fin.' : '';
  if (invalid || query.toString() === filters.toString()) return;
  filters = query;
  const count = filters.size - Number(filters.has('q'));
  $('filter-count').textContent = count || '';
  navigateHistory(1, true);
}

$('filter-toggle').addEventListener('click', () => toggleFilters($('filter-fields').hidden));
filterForm.addEventListener('submit', (event) => { event.preventDefault(); applyFilters(); });
filterForm.addEventListener('reset', () => setTimeout(applyFilters, 0));
filterForm.addEventListener('input', ({ target }) => {
  clearTimeout(searchTimer);
  if (target.name === 'q') searchTimer = setTimeout(applyFilters, 280);
  else applyFilters();
});

const mediaLink = initializeMedia(api, labels, deliveryStatus);
const renderDashboard = initializeDashboard(api, update, notice, mediaLink);
const refreshActivity = initializeActivity(api, mediaLink);

function editButton(item) {
  const edit = element('button', 'Modifier', 'subtle watch-edit');
  edit.type = 'button';
  edit.dataset.watch = item.id;
  edit.setAttribute('aria-label', 'Modifier le visionnage de ' + watchLabel(item));
  edit.setAttribute('aria-haspopup', 'dialog');
  edit.addEventListener('click', () => editWatch(item));
  return edit;
}

function identificationButton(item, diagnostic) {
  const button = element('button', '', 'subtle watch-identify');
  button.type = 'button';
  button.dataset.watch = item.id;
  const limited = item.simklLookup?.rateLimited || (diagnostic?.state === 'rate-limited' && diagnostic.retryAt);
  button.disabled = Boolean(limited || state.privateUntil > Date.now());
  function loading(active) {
    button.textContent = active ? 'Recherche en cours…' : 'Relancer l’identification';
    button.setAttribute('aria-label', button.textContent + ' · ' + watchLabel(item));
    button.setAttribute('aria-busy', String(active));
    button.setAttribute('aria-disabled', String(active || button.disabled));
  }
  loading(diagnostic?.state === 'identifying');
  button.addEventListener('click', async () => {
    if (button.getAttribute('aria-disabled') === 'true') return;
    loading(true);
    try {
      await api('history', { id: item.id, revision: item.revision, action: 'identify' });
      await readStatus(true);
    } catch (error) {
      notice(error.message);
      if (error.status === 409 || error.status === 429) void readStatus(true);
    } finally { loading(false); }
  });
  return button;
}

function watchDiagnostics(item, copy) {
  if (item.recovered) copy.append(element('div', 'Fin confirmée après vérification', 'watch-diagnostic meta'));
  const diagnostic = state.automatic?.catalogDiagnostics?.[item.id];
  if (item.catalogPending && diagnostic?.state !== 'identifying') {
    const explanation = catalogStates[diagnostic?.state] ?? catalogStates.queued;
    const retryAt = diagnostic?.retryAt && `nouvelle recherche le ${retryDateFormat.format(new Date(diagnostic.retryAt))}`;
    copy.append(element('div', [explanation, retryAt].filter(Boolean).join(' · '), 'watch-diagnostic meta'));
  }
  if (item.simklLookup) {
    const { kind, expired, retryAt, rateLimited } = item.simklLookup;
    const subject = kind === 'series' ? 'Identifiant TVDB de la série' : 'Numérotation de l’épisode sur SIMKL';
    const detail = expired ? 'aucune correspondance confirmée' :
      retryAt ? `nouvelle recherche le ${retryDateFormat.format(new Date(retryAt))}` : 'recherche en cours';
    const parts = [subject, rateLimited && catalogStates['rate-limited'], detail];
    copy.append(element('div', parts.filter(Boolean).join(' · '), 'watch-diagnostic meta'));
  }
  if (item.catalogPending || (item.corrected && !item.ids?.tmdb) || item.simklLookup?.retryAt) {
    copy.append(identificationButton(item, diagnostic));
  }
}

function watchAside(item) {
  const aside = element('div', '', 'watch-aside');
  if (Object.keys(item.targets).length) {
    const delivery = element('div', '', 'delivery');
    for (const [key, status] of Object.entries(item.targets)) {
      const receipt = item.receipts?.[key];
      const description = { checking: 'Vérification en cours', verified: 'Présence confirmée', acknowledged: 'Envoi accepté',
        unconfirmed: 'Réception non confirmée', missing: 'Absent du tracker' }[receipt?.state];
      if (description && ['sent', 'unchanged', 'uncertain'].includes(status)) {
        const line = element('span', labels[key] + ' · ' + description, receipt.state === 'verified' ? 'delivery-sent' : '');
        if (receipt.retryAt) line.title = 'Nouvelle vérification le ' + retryDateFormat.format(new Date(receipt.retryAt));
        delivery.append(line);
      } else if (status === 'sent') {
        const badge = element('span', labels[key], 'delivery-sent');
        badge.title = `Envoyé à ${labels[key]}`;
        badge.append(element('span', ' · envoyé', 'visually-hidden'));
        delivery.append(badge);
      } else {
        const text = deliveryStatus(key, status, item.deliveryIssues?.[key], item.simklLookup);
        delivery.append(element('div', `${labels[key]} · ${text}`));
      }
    }
    if (Object.values(item.targets).includes('failed')) {
      const retry = element('button', 'Réessayer', 'subtle');
      retry.setAttribute('aria-label', 'Réessayer l’envoi de ' + watchLabel(item));
      retry.addEventListener('click', () => action(retry, () => api('retry', { id: item.id }), notice));
      delivery.append(retry);
    }
    if (item.previousTrackers?.length) {
      delivery.append(element('div', 'Envoi initial vers ' + item.previousTrackers.map((key) => labels[key]).join(', ')));
    }
    aside.append(delivery);
  } else {
    const prior = item.previousTrackers?.map((key) => labels[key]).join(', ');
    aside.append(element('div', item.corrected ? 'Corrigé localement' + (prior ? ' · Envoi initial vers ' + prior : '') :
      'Aucun tracker associé', 'delivery'));
  }
  return aside;
}

function watchTime(item) {
  const watched = new Date(item.watchedAt);
  const time = element('time', '—', 'watch-date');
  if (Number.isFinite(watched.getTime())) {
    time.textContent = historyTime.format(watched);
    time.dateTime = watched.toISOString();
    time.title = dateFormat.format(watched);
  }
  return time;
}

function episodeGroup(group, expanded) {
  const details = element('details', '', 'watch-group');
  details.dataset.key = group.at(-1).id;
  details.open = expanded.has(details.dataset.key);
  const summary = element('summary', group.length + ' épisodes');
  const failures = group.some(({ targets }) => Object.values(targets).some((status) => ['failed', 'uncertain'].includes(status)));
  const waiting = group.some((item) => item.catalogPending ||
    Object.values(item.targets).some((status) => !['sent', 'unchanged'].includes(status)));
  if (failures || waiting) summary.append(element('small', failures ? 'À vérifier' : 'En attente'));
  details.append(summary);
  for (const item of group) {
    const row = element('div', '', 'group-entry');
    const copy = element('div', '', 'group-copy');
    copy.append(element('span', episodeLabel(item.episode), 'episode-number'), watchTime(item), editButton(item));
    watchDiagnostics(item, copy);
    row.append(copy, watchAside(item));
    details.append(row);
  }
  return details;
}

function renderPagination() {
  const page = state?.historyPage;
  $('history-panel').setAttribute('aria-busy', historyLoading);
  $('history-pagination').hidden = !(page?.pageCount > 1);
  $('history-page').textContent = page ? `Page ${page.page} sur ${page.pageCount}` : '';
  $('history-previous').setAttribute('aria-disabled', String(historyLoading || !page || page.page <= 1));
  $('history-next').setAttribute('aria-disabled', String(historyLoading || !page || page.page >= page.pageCount));
}

function renderHistory() {
  const page = state?.historyPage;
  const items = page?.items ?? [];
  renderPagination();
  $('empty').hidden = items.length !== 0;
  $('empty-title').textContent = !page ? (historyLoading ? 'Chargement de l’historique…' : 'Historique indisponible') : 'Aucun visionnage';
  $('empty-text').textContent = page ? 'Les films et épisodes terminés apparaissent ici automatiquement.' : '';
  const platforms = filterForm.elements.platform;
  if (state?.platforms && platforms.options.length === 1) {
    for (const name of state.platforms) platforms.add(new Option(name, name));
  }
  if (page && filters.size) {
    $('empty-title').textContent = 'Aucun résultat';
    $('empty-text').textContent = 'Essaie un autre titre ou modifie les filtres.';
  }
  $('simkl-settings-open').hidden = !page || state?.connected || Boolean(filters.size);
  $('watch-count').textContent = page?.total ?? '';
  let previousDay;
  const list = $('history');
  const expanded = new Set([...list.querySelectorAll('details[open]')].map((node) => node.dataset.key));
  const active = document.activeElement;
  const focused = active?.closest('.watch-group')?.dataset.key;
  list.replaceChildren(...groupWatches(items).map((group) => {
    const [item] = group;
    const row = element('li');
    const watched = new Date(item.watchedAt);
    const day = Number.isFinite(watched.getTime()) ? historyDay.format(watched) : 'Date inconnue';
    if (day !== previousDay) {
      row.append(element('h3', day, 'watch-day'));
      previousDay = day;
    }
    const copy = element('div', '', 'watch-copy');
    const heading = element('div', '', 'watch-title');
    heading.append(mediaLink(item));
    if (item.episode) {
      const first = group.at(-1).episode;
      const label = episodeLabel(first) + (group.length > 1 ? '–' + item.episode.number : '');
      heading.append(element('span', label, 'episode-number'));
    }
    copy.append(heading);
    const sub = [item.platform, item.year, item.type === 'unknown' ? 'Contenu non identifié' : undefined].filter(Boolean);
    if (sub.length) copy.append(element('div', sub.join(' · '), 'watch-metadata meta'));
    row.append(watchTime(item), watchArtwork(item), copy);
    if (group.length === 1) {
      heading.append(editButton(item));
      watchDiagnostics(item, copy);
      row.append(watchAside(item));
    } else {
      row.classList.add('grouped');
      row.append(episodeGroup(group, expanded));
    }
    return row;
  }));
  if (active?.dataset.watch) {
    const buttons = [...list.querySelectorAll('button[data-watch]')].filter((node) =>
      node.dataset.watch === active.dataset.watch && !node.disabled && !node.closest('details:not([open])'));
    const target = buttons.find((node) => node.className === active.className) ?? buttons[0];
    if (target) return target.focus({ preventScroll: true });
  }
  if (focused) {
    const current = [...list.querySelectorAll('details')].find((node) => node.dataset.key === focused);
    current?.querySelector('summary').focus({ preventScroll: true });
  }
}

function editWatch(item) {
  const form = $('watch-form');
  const fields = form.elements;
  const dialog = $('watch-dialog');
  const originalKind = item.episode ? 'episode' : 'movie';
  fields.title.value = item.title;
  fields.kind.value = originalKind;
  fields.season.value = item.episode?.season ?? '';
  fields.number.value = item.episode?.number ?? '';
  fields.tmdb.value = item.ids?.tmdb ?? '';
  $('watch-context').textContent = [item.platform, dateFormat.format(new Date(item.watchedAt))].join(' · ');
  $('watch-error').textContent = '';
  function toggleNumbers() {
    $('watch-numbers').hidden = $('watch-numbers').disabled = fields.kind.value !== 'episode';
  }
  toggleNumbers();
  fields.kind.onchange = () => { toggleNumbers(); fields.tmdb.value = ''; };
  fields.title.oninput = () => { fields.tmdb.value = ''; };
  async function submit(change) {
    $('watch-save').disabled = $('watch-delete').disabled = true;
    try {
      await api('history', { id: item.id, revision: item.revision, ...change });
      dialog.close();
      void readStatus(true);
    } catch (error) {
      $('watch-error').textContent = error.message;
    } finally { $('watch-save').disabled = $('watch-delete').disabled = false; }
  }
  form.onsubmit = (event) => {
    event.preventDefault();
    void submit({ action: 'correct', title: fields.title.value, kind: fields.kind.value, tmdb: fields.tmdb.value,
      episode: { season: fields.season.valueAsNumber, number: fields.number.valueAsNumber } });
  };
  $('watch-delete').onclick = () => {
    if (confirm('Supprimer ce visionnage de « ' + item.title + ' » de ton historique local ?')) void submit({ action: 'delete' });
  };
  dialog.showModal();
}

function navigateHistory(page, filtering = false) {
  if (!filtering && state?.historyPage?.page === page) return;
  focusHistory = !filtering;
  historyPage = page;
  historyLoading = true;
  if (filtering) {
    if (state) delete state.historyPage;
    renderHistory();
  } else renderPagination();
  void readStatus(true);
}

function playbackTime(seconds, showHours) {
  const whole = Math.floor(seconds);
  const minute = Math.floor(whole / 60) % 60;
  const second = String(whole % 60).padStart(2, '0');
  if (!showHours) return `${minute}:${second}`;
  return `${Math.floor(whole / 3600)}:${String(minute).padStart(2, '0')}:${second}`;
}

function updatePlaybackClock({ position, sampledAt, maxAge, progress, timing, total }, now) {
  const duration = progress.max;
  const elapsedSeconds = sampledAt === undefined ? 0 : Math.max(0, Math.min(now - sampledAt, maxAge)) / 1000;
  const current = Math.min(duration, position + elapsedSeconds);
  const elapsed = playbackTime(current, duration >= 3600);
  if (progress.value !== current) progress.value = current;
  const text = `${elapsed} / ${total}`;
  if (timing.textContent !== text) {
    timing.textContent = text;
    progress.setAttribute('aria-valuetext', `${elapsed} sur ${total}`);
  }
  if (sampledAt === undefined || elapsedSeconds * 1000 >= maxAge || current >= duration) return Infinity;
  return Math.min((Math.floor(current) + 1 - current) * 1000, (duration - current) * 1000,
    maxAge - elapsedSeconds * 1000);
}

function refreshPlaybackClocks() {
  clearTimeout(playbackClockTimer);
  const now = Math.min(performance.now(), playbackDisconnectedAt);
  let delay = Infinity;
  for (const clock of playbackClocks) delay = Math.min(delay, updatePlaybackClock(clock, now));
  if (Number.isFinite(delay) && !document.hidden && playbackDisconnectedAt === Infinity) {
    playbackClockTimer = setTimeout(refreshPlaybackClocks, Math.max(4, Math.ceil(delay)));
  }
}

const trackingLabels = {
  series: ['Ignorer la série', 'Série ignorée', 'Toutes les saisons'],
  movie: ['Ignorer le film', 'Film ignoré', 'Film'],
  title: ['Ignorer le titre', 'Titre ignoré', 'Titre'],
};

async function changeTracking(button, body) {
  const settings = $('settings').open;
  const feedback = $('ignored-feedback');
  feedback.textContent = '';
  await action(button, () => api('ignored', body), (message) => {
    if (settings) feedback.textContent = message;
    else notice(message);
    void readStatus(true);
  }, ({ ignored }) => {
    state.ignored = ignored;
    renderIgnored();
    void readStatus(true);
  });
}

function renderIgnored() {
  const rules = state.ignored ?? [];
  const list = $('ignored-list');
  const signature = JSON.stringify(rules.map(({ id }) => id));
  if (list.dataset.rules === signature) return;
  const focused = list.contains(document.activeElement);
  list.dataset.rules = signature;
  $('ignored-empty').hidden = rules.length > 0;
  $('ignored-count').textContent = rules.length;
  list.replaceChildren(...rules.map(({ id, title, kind }) => {
    const row = element('li');
    const label = element('span', title);
    label.append(element('small', trackingLabels[kind][2]));
    const restore = element('button', 'Rétablir', 'subtle');
    restore.type = 'button';
    restore.setAttribute('aria-label', 'Rétablir le suivi de ' + title);
    restore.addEventListener('click', () => changeTracking(restore, { action: 'restore', id }));
    row.append(label, restore);
    return row;
  }));
  if (focused) (list.querySelector('button') ?? $('settings-navigation').querySelector('[aria-pressed="true"]')).focus();
}

function createMediaCard() {
  const node = $('media-template').content.firstElementChild.cloneNode(true);
  return {
    node, artwork: node.querySelector('.media-artwork'), icon: node.querySelector('[role="img"]'),
    toggle: node.querySelector('.tracking-toggle'), trackingState: node.querySelector('.tracking-state'),
    player: node.querySelector('.media-source'), title: node.querySelector('h2'),
    details: node.querySelector('.media-episode'), timeline: node.querySelector('.media-timeline'),
    progress: node.querySelector('progress'), timing: node.querySelector('.media-time'), retryArtworkAt: 0,
  };
}

function updateMediaArtwork(card, entity, artworkKey, now) {
  if (card.artworkKey !== artworkKey) {
    card.artworkKey = artworkKey;
    card.artwork.replaceChildren();
    card.retryArtworkAt = 0;
  }
  if (!artworkKey || card.artwork.firstChild || now < card.retryArtworkAt) return;
  const image = element('img');
  image.alt = '';
  image.hidden = true;
  image.addEventListener('load', () => { image.hidden = false; }, { once: true });
  image.addEventListener('error', () => {
    if (image.parentNode !== card.artwork) return;
    image.remove();
    card.retryArtworkAt = performance.now() + artworkRetryDelay;
  }, { once: true });
  image.src = '/api/collector/artwork?' + new URLSearchParams({ device: entity, key: artworkKey });
  card.artwork.append(image);
}

function updateMediaCard(card, { entity, label, platform, preview, progressAgeMs, progressMaxAgeMs, artworkKey, tracking, ignoredId }, now) {
  const { toggle, trackingState } = card;
  card.node.toggleAttribute('data-ignored', Boolean(ignoredId));
  toggle.setAttribute('aria-disabled', String(!tracking));
  trackingState.textContent = ignoredId ? trackingLabels[tracking.kind][1] : 'En cours';
  if (tracking) {
    const actionLabel = ignoredId ? 'Rétablir le suivi' : trackingLabels[tracking.kind][0];
    toggle.querySelector('span').textContent = actionLabel;
    toggle.title = actionLabel + ' · ' + tracking.title + (tracking.kind === 'series' ? ' · Toutes les saisons' : '');
    toggle.onclick = () => changeTracking(toggle, ignoredId ? { action: 'restore', id: ignoredId } :
      { action: 'ignore', entity, ...tracking });
  } else {
    toggle.onclick = null;
    toggle.querySelector('span').textContent = 'Ignorer · En attente';
    toggle.title = 'Le lecteur doit encore identifier le film ou la série.';
  }
  const mask = state.hideSpoilers && (preview.episode || preview.episodeTitle || platform === 'Crunchyroll');
  updateMediaArtwork(card, entity, mask ? undefined : artworkKey, now);
  const { icon, player, title, details, timeline, progress, timing } = card;
  const stateLabel = playbackStates[preview.state];
  if (icon.title !== (stateLabel ?? '')) {
    icon.className = `media-state media-state--${preview.state}`;
    icon.setAttribute('aria-label', stateLabel ?? '');
    icon.title = stateLabel ?? '';
  }
  icon.hidden = !stateLabel;
  const source = [label || entity, platform || preview.app].filter(Boolean).join(' · ');
  if (player.textContent !== source) player.textContent = source;
  const missingSeries = !preview.title && Boolean(preview.episodeTitle);
  const name = missingSeries ? 'Série à identifier' :
    mask && !preview.episode && !tracking ? 'Épisode en cours' : preview.title || 'Média en cours';
  if (title.textContent !== name) {
    title.textContent = name;
    progress.setAttribute('aria-label', `Progression de ${name}`);
  }
  const season = preview.episode?.season;
  const number = preview.episode?.number;
  const episode = [season !== undefined && `Saison ${season}`, number !== undefined && `Épisode ${number}`]
    .filter(Boolean).join(' · ');
  const episodeDetails = [episode, !mask && preview.episodeTitle].filter(Boolean).join(' — ') ||
    (missingSeries ? 'Numéro d’épisode indisponible' : '');
  if (details.textContent !== episodeDetails) details.textContent = episodeDetails;
  details.hidden = !episodeDetails;
  timeline.hidden = !preview.progress;
  if (!preview.progress) return;
  const { position, duration } = preview.progress;
  if (progress.max !== duration) progress.max = duration;
  const sampledAt = Number.isFinite(progressAgeMs) ? playbackReceivedAt - progressAgeMs : undefined;
  const clock = { position, sampledAt, maxAge: progressMaxAgeMs ?? Infinity,
    progress, timing, total: playbackTime(duration, duration >= 3600) };
  if (sampledAt === undefined) updatePlaybackClock(clock, now);
  else playbackClocks.push(clock);
}

const renderPlaybackVisibility = renderOnChange((playing) => {
  $('playback-empty').removeAttribute('aria-busy');
  $('playback-empty').hidden = playing;
  $('playback-empty-title').textContent = 'Aucune lecture en cours';
  $('now-playing-cards').hidden = !playing;
});

function renderNowPlaying(players) {
  const active = players.filter(({ preview }) => preview);
  renderPlaybackVisibility(Boolean(active.length));
  if (!active.length && !nowPlayingCards.size) return;
  const entities = new Set(active.map(({ entity }) => entity));
  for (const [entity, card] of nowPlayingCards) {
    if (entities.has(entity)) continue;
    card.node.remove();
    nowPlayingCards.delete(entity);
  }
  playbackClocks.length = 0;
  const now = performance.now();
  const list = $('now-playing-cards');
  active.forEach((player, index) => {
    let card = nowPlayingCards.get(player.entity);
    if (!card) {
      card = createMediaCard();
      nowPlayingCards.set(player.entity, card);
    }
    updateMediaCard(card, player, now);
    const current = list.children[index] ?? null;
    if (current !== card.node) list.insertBefore(card.node, current);
  });
  refreshPlaybackClocks();
}

function renderAutomation(privateMode) {
  const automatic = state.automatic;
  if (!automatic) return;
  const { players } = automatic;
  const readers = players.filter(({ audioOutput, status }) => !audioOutput && status !== 'audio-output')
    .sort((a, b) => (readerPriority.get(readerStatus(a)) ?? 4) - (readerPriority.get(readerStatus(b)) ?? 4));
  renderNowPlaying(privateMode ? [] : readers);
  $('now-playing').classList.toggle('private', privateMode);
  renderPairing(automatic.pairing);
  renderDeviceList(readers);
}

const signalDate = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short' });
function readerSignal(timestamp) {
  if (!timestamp) return 'Signal en attente';
  const date = new Date(timestamp);
  const day = date.toDateString() === new Date().toDateString() ? '' : signalDate.format(date) + ' ';
  return 'Signal ' + day + 'à ' + historyTime.format(date);
}

function renderDeviceList(devices) {
  const target = $('automatic-players');
  const pairable = state.automatic.pairing?.devices ?? [];
  const rows = devices.map((player) => ({
    entity: player.entity, name: player.label || player.entity, brand: player.brand, status: readerStatus(player),
    detail: playerDetails[player.status], unresolved: player.unresolved,
    lastSignal: readerSignal(player.lastSignalAt), lastOutcome: player.lastOutcome,
    canPair: player.status === 'pairing-required' && pairable.includes(player.entity),
  }));
  const signature = JSON.stringify(rows);
  if (target.dataset.visibleRows === signature) return;
  target.dataset.visibleRows = signature;
  target.hidden = !devices.length;
  $('reader-count').textContent = devices.length;
  $('automatic-status').hidden = devices.length > 0;
  $('automatic-status').textContent = 'Aucun lecteur détecté.';
  const expanded = new Set([...target.querySelectorAll('details[open]')].map((node) => node.closest('li').dataset.entity));
  const focus = document.activeElement;
  const focusedRow = target.contains(focus) && focus.closest('li')?.dataset.entity;
  target.replaceChildren(...rows.map(({ entity, name, brand, status, detail, unresolved, lastSignal, lastOutcome, canPair }) => {
    const row = element('li', '', 'device-row');
    row.dataset.entity = entity;
    row.dataset.state = status;
    row.dataset.active = String(Object.hasOwn(playbackStates, status));
    const icon = element('span', '', 'device-icon');
    if (brand) {
      const logo = element('img');
      const compact = ['apple', 'google', 'amazon', 'xiaomi'].includes(brand);
      if (compact) icon.classList.add('device-symbol');
      logo.alt = ['lg', 'tcl', 'nvidia'].includes(brand) ? brand.toUpperCase() : brand[0].toUpperCase() + brand.slice(1);
      logo.title = logo.alt;
      logo.addEventListener('load', () => icon.append(logo), { once: true });
      logo.src = '/logos/devices/' + encodeURIComponent(brand) + '.svg';
    }
    const pending = unresolved ? `${unresolved} visionnage${unresolved > 1 ? 's' : ''} en attente d’identification` : undefined;
    const outcome = lastOutcome?.outcome;
    const details = [detail, pending, ...readerOutcomeLines(lastOutcome)].filter(Boolean);
    const heading = element('strong', name, 'device-heading');
    heading.title = name;
    const [label, tone] = playerStates[status] ?? playerStates.waiting;
    const badge = element(canPair ? 'button' : 'span', label, 'device-status');
    badge.dataset.tone = tone;
    if (canPair) {
      badge.classList.add('device-pair');
      badge.type = 'button';
      badge.title = `Appairer ${name}`;
      badge.setAttribute('aria-label', `${label} — ${badge.title}`);
      badge.prepend($('device-pair-icon').content.firstElementChild.cloneNode(true));
      badge.addEventListener('click', () => void startPairing(entity, name));
    }
    row.append(icon, heading, badge);
    if (details.length) {
      const diagnostics = element('details', '', 'device-details');
      diagnostics.open = expanded.has(entity);
      const summary = element('summary', lastSignal);
      const hint = detail ? 'Infos manquantes' : pending ? 'Identification' :
        outcome === 'verifying' ? 'Vérification' : ['gap', 'unconfirmed', 'paused'].includes(outcome) ? 'Fin incertaine' : 'Dernière activité';
      summary.append(element('span', hint, 'device-hint'));
      diagnostics.append(summary, ...details.map((text) => element('p', text)));
      row.append(diagnostics);
    } else {
      row.append(element('p', lastSignal, 'device-details'));
    }
    return row;
  }));
  // Status polls can reorder the list while someone is inspecting a reader.
  if (focusedRow) {
    const row = [...target.children].find((item) => item.dataset.entity === focusedRow);
    row?.querySelector(focus.matches('summary') ? 'summary' : 'button')?.focus({ preventScroll: true });
  }
}

function readerOutcomeLines(result) {
  const label = readerOutcomes[result?.outcome];
  if (!label) return [];
  const episode = result.episode && `S${result.episode.season} E${result.episode.number}`;
  const media = [result.title, episode].filter(Boolean).join(' · ');
  const coverage = result.coverage && `${result.coverage.percent} % observés, seuil de ${result.coverage.minimum} %`;
  return [media, label + ' · ' + dateFormat.format(new Date(result.at)), coverage];
}

const pairingMessages = {
  queued: 'Connexion au collecteur…',
  starting: 'Demande de code à l’Apple TV…',
  waiting: 'Saisis le code à quatre chiffres affiché sur l’Apple TV.',
  finishing: 'Vérification du code…',
  paired: 'Appareil appairé. La collecte démarre automatiquement.',
  failed: 'L’appairage a échoué. Vérifie que l’Apple TV est disponible et que l’accès AirPlay est autorisé.',
  expired: 'La demande d’appairage a expiré.',
  cancelled: 'Appairage annulé.',
};

function pairingStatus(pairing) {
  const attempt = pairing?.attempt;
  return attempt && attempt.device === selectedPairing ? attempt.status : 'expired';
}

function renderPairing(pairing) {
  if (!$('pairing').open || pairingStarting) return;
  const status = pairingStatus(pairing);
  const form = $('pairing-form');
  const focusPin = form.hidden && status === 'waiting';
  form.hidden = status !== 'waiting';
  $('pairing-status').textContent = pairingMessages[status];
  if (focusPin) $('pairing-pin').focus();
}

async function startPairing(device, name) {
  if (pairingStarting) return;
  selectedPairing = device;
  pairingStarting = true;
  $('pairing-device').textContent = name;
  $('pairing-status').textContent = pairingMessages.queued;
  $('pairing-form').reset();
  $('pairing-form').hidden = true;
  $('pairing').showModal();
  try {
    const current = state.automatic.pairing?.attempt;
    if (current?.device !== device || !['queued', 'starting', 'waiting', 'finishing'].includes(current.status)) {
      state.automatic.pairing = await api('pairing', { action: 'start', device });
    }
    pairingStarting = false;
    renderPairing(state.automatic.pairing);
    if (!$('pairing').open) await cancelPairing();
  } catch (error) {
    pairingStarting = false;
    $('pairing-status').textContent = error.message;
  }
}

async function cancelPairing() {
  const status = pairingStatus(state?.automatic?.pairing);
  if (pairingStarting || !['queued', 'starting', 'waiting'].includes(status)) return;
  try {
    state.automatic.pairing = await api('pairing', { action: 'cancel', device: selectedPairing });
  } catch (error) {
    notice(error.message);
  }
}

$('pairing-close').addEventListener('click', () => $('pairing').close());
$('pairing').addEventListener('close', () => {
  $('pairing-form').reset();
  void cancelPairing();
});
$('pairing-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const pin = $('pairing-pin').value;
  void action(event.submitter, () => api('pairing', { action: 'pin', device: selectedPairing, pin }),
    (error) => { $('pairing-status').textContent = error; }, (pairing) => {
      $('pairing-form').reset();
      state.automatic.pairing = pairing;
      renderPairing(pairing);
    });
});

const refreshConnections = renderOnChange(renderConnections);
const refreshAlerts = renderOnChange(renderAlerts);

function update(data, forceHistoryRender = false) {
  if (data.automatic) {
    playbackReceivedAt = performance.now();
    playbackDisconnectedAt = Infinity;
    if ($('notice').textContent === serviceUnavailable) notice();
  }
  const next = dashboardState(data, state);
  const changed = !state || forceHistoryRender || (data.historyPage && JSON.stringify(state.historyPage) !== JSON.stringify(data.historyPage)) ||
    state.connected !== next.connected || state.privateUntil !== next.privateUntil ||
    JSON.stringify(state.deliverySchedule) !== JSON.stringify(next.deliverySchedule) ||
    JSON.stringify(state.automatic?.catalogDiagnostics) !== JSON.stringify(next.automatic?.catalogDiagnostics);
  if (state?.error && !next.error && $('settings-feedback').textContent === state.error) settingsError('');
  state = next;
  refreshConnections([state.connected, state.pending, state.simklClientConfigured, state.clientId, state.error,
    state.floppy, state.floppyUrl, state.floppyUrls, state.yamtrack, state.yamtrackUrl, state.yamtrackUrls,
    state.catalog, state.catalogPersonal, state.catalogShared]);
  renderIgnored();
  refreshAlerts([state.alerts, state.identificationAlerts, state.emailAlerts, state.automatic?.alertEmailAvailable]);
  const privateMode = renderDashboard(state);
  refreshActivity(privateMode, changed);
  renderAutomation(privateMode);
  if (changed) renderHistory();
  if (!data.automatic) void readStatus(true);
}

const readStatus = snapshotRefresh(async (obsolete) => {
  const query = new URLSearchParams({ history: 'all', page: historyPage });
  for (const [key, value] of filters) query.set(key, value);
  try {
    const data = await api(`status?${query}`);
    if (obsolete()) return;
    historyPage = data.historyPage.page;
    const loaded = historyLoading;
    historyLoading = false;
    update(data, loaded);
    mobileReady?.();
    mobileReady = undefined;
    if (loaded && focusHistory) {
      const heading = $('history-title');
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: 'start' });
    }
  } catch (error) {
    if (error.status === 401) return location.replace('/');
    if (obsolete()) return;
    playbackDisconnectedAt = Math.min(playbackDisconnectedAt, performance.now());
    refreshPlaybackClocks();
    if (!state) {
      $('playback-empty').removeAttribute('aria-busy');
      $('playback-empty-title').textContent = 'État de lecture indisponible';
      $('empty-title').textContent = 'Historique indisponible';
      $('automatic-status').textContent = 'État des lecteurs indisponible.';
    }
    if (historyLoading) {
      historyLoading = false;
      if (state) delete state.historyPage;
      renderHistory();
    }
    notice(serviceUnavailable);
  }
});

async function action(button, invoke, error, success = update) {
  button.disabled = true;
  try { success(await invoke()); } catch (failure) { error(failure.message); }
  finally { button.disabled = false; }
}

const showSettings = preferencesDialog('settings', (section) => {
  if (section === 'settings-users') void listAccounts();
  if (section === 'settings-connections' && state?.pending) $('simkl-connection').open = true;
});

for (const id of ['settings-open', 'manage-trackers']) {
  $(id).addEventListener('click', () => showSettings());
}
$('simkl-settings-open').addEventListener('click', () => {
  showSettings();
  $('simkl-connection').open = true;
  $('simkl-connection').querySelector('summary').focus();
});
for (const [id, delta] of [['history-previous', -1], ['history-next', 1]]) {
  $(id).addEventListener('click', ({ currentTarget }) => {
    if (currentTarget.getAttribute('aria-disabled') === 'false') navigateHistory(state.historyPage.page + delta);
  });
}
const settingsError = (message) => { $('settings-feedback').textContent = message; };

function connectionValues(id) {
  if (id === 'floppy') return { url: $('floppy-url').value, apiKey: $('floppy-key').value };
  if (id === 'yamtrack') return { url: $('yamtrack-url').value, token: $('yamtrack-token').value };
  if (id === 'catalog') return { token: $('catalog-token').value };
}

function connectionTest(id, success) {
  const service = id === 'catalog' ? 'tmdb' : id;
  const panel = $(id + '-connection');
  const button = $(id + '-test');
  const result = $(id + '-result');
  let revision = 0;
  function reset() {
    revision++;
    result.textContent = '';
    delete result.dataset.state;
  }
  panel.addEventListener('input', reset);
  panel.addEventListener('submit', reset);
  panel.querySelector('[id$="disconnect"]').addEventListener('click', reset);
  $('settings').addEventListener('close', reset);
  button.addEventListener('click', async () => {
    if (button.getAttribute('aria-busy') === 'true') return;
    reset();
    const attempt = revision;
    const values = connectionValues(id);
    const saved = id === 'catalog' ? state.catalogPersonal || state.catalogShared :
      state[id] && state[id + 'Url'] === values?.url;
    const draft = values && (!saved || values.apiKey || values.token) ? values : undefined;
    if (draft && !button.form.reportValidity()) return;
    if (id === 'catalog') catalogFeedback();
    else settingsError('');
    button.setAttribute('aria-busy', 'true');
    button.setAttribute('aria-disabled', 'true');
    button.textContent = 'Test en cours…';
    try {
      await api('connections/test', { service, config: draft });
      if (attempt !== revision) return;
      result.dataset.state = 'success';
      result.textContent = success;
      if (draft) result.textContent += id === 'floppy' ? ' Clé non enregistrée.' : ' Jeton non enregistré.';
    } catch (error) {
      if (attempt !== revision) return;
      result.dataset.state = 'error';
      result.textContent = error.status ? error.message : 'Le serveur Scroblrr est inaccessible.';
    } finally {
      button.removeAttribute('aria-busy');
      button.removeAttribute('aria-disabled');
      button.textContent = 'Tester la connexion';
      if (attempt === revision && panel.open && !panel.closest('[hidden]')) {
        result.scrollIntoView({ block: 'nearest' });
      }
    }
  });
  return reset;
}

const connectionTests = [
  connectionTest('simkl', 'Compte SIMKL accessible.'),
  connectionTest('floppy', 'Accès en lecture confirmé. Envoi non testé.'),
  connectionTest('yamtrack', 'Webhook Yamtrack accessible.'),
  connectionTest('catalog', 'Accès au catalogue TMDB confirmé.'),
];

$('connect').addEventListener('submit', (event) => {
  event.preventDefault();
  action(event.submitter, () => api('connect', { clientId: $('client-id').value }), settingsError);
});
$('disconnect').addEventListener('click', ({ currentTarget }) => action(currentTarget, () => api('disconnect', {}), settingsError));
$('floppy-config').addEventListener('submit', (event) => {
  event.preventDefault();
  action(event.submitter, () => api('floppy', connectionValues('floppy')), settingsError, (data) => {
    $('floppy-key').value = '';
    update(data);
    settingsError('Connexion Floppy enregistrée.');
  });
});
$('floppy-disconnect').addEventListener('click', ({ currentTarget }) =>
  action(currentTarget, () => api('floppy', { disconnect: true }), settingsError, update));
$('yamtrack-config').addEventListener('submit', (event) => {
  event.preventDefault();
  action(event.submitter, () => api('yamtrack', connectionValues('yamtrack')), settingsError, (data) => {
    $('yamtrack-token').value = '';
    update(data);
    settingsError('Connexion Yamtrack enregistrée.');
  });
});
$('yamtrack-disconnect').addEventListener('click', ({ currentTarget }) =>
  action(currentTarget, () => api('yamtrack', { disconnect: true }), settingsError, update));
const catalogFeedback = (message) => { $('catalog-feedback').textContent = message ?? ''; };
$('catalog-config').addEventListener('submit', (event) => {
  event.preventDefault();
  catalogFeedback();
  action(event.submitter, () => api('catalog', connectionValues('catalog')), catalogFeedback, (data) => {
    $('catalog-token').value = '';
    update(data);
    catalogFeedback('Jeton TMDB enregistré.');
  });
});
$('catalog-disconnect').addEventListener('click', ({ currentTarget }) => {
  catalogFeedback();
  action(currentTarget, () => api('catalog', { disconnect: true }), catalogFeedback, (data) => {
    $('catalog-token').value = '';
    update(data);
    if ($('settings').open && $('catalog-connection').open) $('catalog-token').focus();
    catalogFeedback('Jeton personnel retiré.');
  });
});
let mobileReady = initializeMobile(api);
void initializeIdentity(api).then((user) => {
  if (user) streamStatus(readStatus);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !$('dashboard').hidden) {
    refreshPlaybackClocks();
  }
});

function durationLabel(seconds) {
  if (!seconds) return '—';
  const minutes = Math.floor(seconds / 60);
  if (!minutes) return '< 1 min';
  return minutes >= 60 ? Math.floor(minutes / 60) + ' h ' + String(minutes % 60).padStart(2, '0') : minutes + ' min';
}

function renderRanking(id, entries, unit) {
  const rows = entries.map(({ name, count, seconds, periods, watchId }) => {
    const row = element('li');
    const bar = document.createElement('progress');
    bar.max = entries[0].count;
    bar.value = count;
    bar.setAttribute('aria-hidden', 'true');
    const metric = count + ' ' + unit + (count > 1 ? 's' : '') + (seconds ? ' · ' + durationLabel(seconds) : '');
    const label = watchId ? mediaLink({ id: watchId, title: name, posterAvailable: true }) : element('span', name);
    row.append(label, element('small', metric), bar);
    if (periods) {
      const slots = ['0–6 h', '6–12 h', '12–18 h', '18–24 h'];
      row.append(element('small', periods.map((value, i) => value && slots[i] + ' (' + value + ')')
        .filter(Boolean).join(' · '), 'platform-slots'));
    }
    return row;
  });
  $(id).replaceChildren(...(rows.length ? rows : [element('li', 'Aucune donnée', 'stats-note')]));
}

const monthLabel = new Intl.DateTimeFormat('fr-FR', { month: 'long', year: 'numeric' });
let activeMonth;
let statisticsRevision = 0;

let seriesRevision = 0;
async function showSeries(offset = 0) {
  const revision = ++seriesRevision;
  const list = $('series-progress');
  const more = $('more-series');
  if (!offset) list.replaceChildren();
  more.hidden = true;
  $('series-note').textContent = 'Vérification du catalogue…';
  try {
    const data = await api('statistics/series?offset=' + offset);
    if (revision !== seriesRevision) return;
    const descriptions = { complete: 'Terminée', running: 'En diffusion', unknown: 'Non vérifiée', unavailable: 'Indisponible' };
    for (const { title, watchId, count, total, status } of data.items) {
      const row = element('li');
      const detail = descriptions[status] ?? 'Commencée · ' + count + ' / ' + total + ' épisodes';
      const link = watchId ? mediaLink({ id: watchId, title, posterAvailable: true }, status === 'incomplete') : element('span', title);
      row.append(link, element('small', detail, status));
      list.append(row);
    }
    const completed = list.querySelectorAll('.complete').length;
    $('series-note').textContent = list.childElementCount ?
      completed + ' terminée' + (completed === 1 ? '' : 's') + ' sur ' + list.childElementCount + ' · TVmaze' : 'Aucune série à vérifier.';
    more.hidden = !data.more;
    more.onclick = () => showSeries(offset + data.items.length);
  } catch {
    if (revision === seriesRevision) $('series-note').textContent = 'Catalogue momentanément indisponible.';
  }
}

function renderMonth(days, monthly) {
  const index = new Map(days.map((day) => [day.day, day]));
  const grid = $('calendar');
  const start = (activeMonth.getDay() + 6) % 7;
  const year = activeMonth.getFullYear();
  const month = activeMonth.getMonth();
  const end = new Date(year, month + 1, 0).getDate();
  const peak = Math.max(1, ...days.map(({ count }) => count));
  const weeks = [];
  $('activity-month').textContent = monthLabel.format(activeMonth);
  const today = new Date();
  $('next-month').disabled = activeMonth >= new Date(today.getFullYear(), today.getMonth(), 1);
  $('previous-month').disabled = year === 1900 && month === 0;
  grid.replaceChildren(...['L', 'M', 'M', 'J', 'V', 'S', 'D'].map((day) => element('span', day)));
  for (let n = 0; n < start; n++) grid.append(element('span'));
  for (let n = 1; n <= end; n++) {
    const date = new Date(year, month, n);
    const key = dayKey.format(date);
    const data = index.get(key);
    const week = Math.floor((start + n - 1) / 7);
    weeks[week] = (weeks[week] ?? 0) + (data?.count ?? 0);
    const cell = element(data ? 'button' : 'span', String(n));
    if (data) {
      cell.type = 'button';
      cell.dataset.level = Math.ceil(3 * data.count / peak);
      cell.title = historyDay.format(date) + ' · ' + data.count + ' visionnage' + (data.count > 1 ? 's' : '');
      cell.setAttribute('aria-label', cell.title);
      cell.addEventListener('click', () => {
        $('stats-dialog').close();
        $('library-history').click();
        filterForm.reset();
        filterForm.elements.from.value = filterForm.elements.until.value = key;
        toggleFilters(true);
        applyFilters();
        $('history-title').focus();
      });
    }
    grid.append(cell);
  }
  const total = weeks.reduce((a, b) => a + b, 0);
  $('month-total').textContent = total + ' visionnage' + (total === 1 ? '' : 's');
  $('month-time').textContent = [monthly.measured ? 'Temps mesuré · ' + durationLabel(monthly.seconds) + ' (' + monthly.measured + '/' + total + ')' :
    'Aucune durée mesurée', monthly.previousMeasured && 'Mois précédent · ' + durationLabel(monthly.previousSeconds)].filter(Boolean).join(' · ');
  renderRanking('monthly-platforms', monthly.platforms, 'vue');
  $('week-chart').replaceChildren(...weeks.map((count, i) => {
    const a = Math.max(1, i * 7 - start + 1);
    const b = Math.min(end, (i + 1) * 7 - start);
    const row = element('li');
    const bar = element('progress');
    bar.max = Math.max(1, ...weeks);
    bar.value = count;
    bar.setAttribute('aria-hidden', 'true');
    row.append(element('span', a === b ? String(a) : a + '–' + b), bar, element('strong', String(count)));
    return row;
  }));
}

function renderTotals(id, data) {
  const values = [['Temps mesuré', durationLabel(data.seconds)], ['Visionnages', data.total],
    ['Épisodes', data.episodes], ['Films', data.movies]];
  $(id).replaceChildren(...values.map(([label, value]) => {
    const tile = element('p', label);
    tile.append(element('strong', String(value)));
    return tile;
  }));
}

let activeYear;
let yearTimer;
$('stats-dialog').addEventListener('close', () => {
  clearTimeout(yearTimer);
  statisticsRevision++;
  seriesRevision++;
});

function statisticsMode(annual) {
  clearTimeout(yearTimer);
  $('stats-month').setAttribute('aria-pressed', String(!annual));
  $('stats-year').setAttribute('aria-pressed', String(annual));
  $('year-content').hidden = !annual;
  if (annual) $('stats-content').hidden = true;
}

function renderChart(id, values, labels) {
  const peak = Math.max(1, ...values);
  $(id).replaceChildren(...values.map((value, index) => {
    const row = element('li');
    const label = labels[index];
    const title = label + ' · ' + value + ' visionnage' + (value === 1 ? '' : 's');
    row.title = title;
    const bar = element('progress');
    bar.setAttribute('aria-hidden', 'true');
    bar.max = peak;
    bar.value = value;
    const axis = element('span', id === 'year-hours' ? String(index) : label.charAt(0));
    axis.setAttribute('aria-hidden', 'true');
    const count = element('small', value ? String(value) : '');
    count.setAttribute('aria-hidden', 'true');
    row.append(element('span', title, 'visually-hidden'), count, bar, axis);
    return row;
  }));
}

const monthName = new Intl.DateTimeFormat('fr-FR', { month: 'long' });
const monthNames = Array.from({ length: 12 }, (_, i) => monthName.format(new Date(2000, i, 1)));
const hourNames = Array.from({ length: 24 }, (_, i) => i + ' h – ' + (i + 1) + ' h');
const renderAnnualActivity = renderOnChange((data) => {
  renderTotals('year-totals', data);
  $('year-coverage').textContent = data.measured ?
    'Temps observé pour ' + data.measured + ' visionnage' + (data.measured === 1 ? '' : 's') + ' sur ' + data.total +
    '. Hors pauses et passages sautés.' : 'Aucune durée mesurée pour ces visionnages.';
  renderChart('year-months', data.months, monthNames);
  renderChart('year-hours', data.hours, hourNames);
  renderRanking('year-series', data.series, 'épisode');
});
const renderAnnualGenres = renderOnChange((genres) => renderRanking('year-genres', genres, 'vue'));

async function showYear(year, refresh = 0) {
  activeYear = year;
  statisticsMode(true);
  const revision = ++statisticsRevision;
  $('activity-year').textContent = String(year);
  $('previous-year').disabled = year <= 1900;
  $('next-year').disabled = year >= new Date().getFullYear();
  if (!refresh) {
    $('year-data').hidden = true;
    $('stats-message').textContent = 'Chargement du bilan…';
  }
  try {
    const query = new URLSearchParams({ year, zone: dayKey.resolvedOptions().timeZone });
    const { genres, enriching, classified, ...data } = await api('statistics/year?' + query);
    if (revision !== statisticsRevision) return;
    $('stats-message').textContent = data.total ? '' : 'Aucun visionnage pour cette année.';
    if (!data.total) {
      $('year-data').hidden = true;
      return;
    }
    renderAnnualActivity(data);
    renderAnnualGenres(genres);
    const retry = enriching && refresh < 5;
    $('genre-coverage').textContent = classified + ' sur ' + data.total + ' avec genres connus.' +
      (retry ? ' Recherche en cours…' : enriching ? ' Bilan partiel.' : '');
    if (retry) yearTimer = setTimeout(() => {
      if ($('stats-dialog').open && revision === statisticsRevision) void showYear(year, refresh + 1);
    }, 6000);
    $('year-data').hidden = false;
  } catch {
    if (revision !== statisticsRevision) return;
    if (refresh) $('genre-coverage').textContent = 'Bilan partiel. Actualisation des genres interrompue.';
    else $('stats-message').textContent = 'Bilan momentanément indisponible.';
  }
}

$('stats-month').addEventListener('click', () => showStatistics());
$('stats-year').addEventListener('click', () => showYear(activeMonth.getFullYear()));
$('previous-year').addEventListener('click', () => showYear(activeYear - 1));
$('next-year').addEventListener('click', () => showYear(activeYear + 1));

async function showStatistics(delta = 0) {
  statisticsMode(false);
  if (!$('stats-dialog').open) {
    const now = new Date();
    activeMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    $('stats-dialog').showModal();
  }
  const revision = ++statisticsRevision;
  $('stats-message').textContent = 'Chargement…';
  if (!delta) $('stats-content').hidden = true;
  try {
    const { month, data } = await fetchMonth(api, activeMonth, delta);
    if (revision !== statisticsRevision) return;
    activeMonth = month;
    if (!data.total) $('stats-content').hidden = true;
    renderMonth(data.days, data.monthly);
    if (!delta && data.total) void showSeries();
    $('stats-message').textContent = data.total ? '' : 'Les statistiques apparaîtront après le premier visionnage terminé.';
    if (!data.total) return;
    renderTotals('stats-totals', data);
    $('stats-coverage').textContent = data.measured ?
      'Durée de lecture observée pour ' + data.measured + ' visionnage' + (data.measured > 1 ? 's' : '') + ' sur ' + data.total +
      '. Les pauses et les passages sautés sont exclus.' : 'Aucune durée mesurée pour ces visionnages.';
    renderRanking('stats-platforms', data.platforms, 'vue');
    renderRanking('stats-series', data.series, 'épisode');
    $('stats-content').hidden = false;
  } catch {
    if (revision === statisticsRevision) $('stats-message').textContent = 'Statistiques momentanément indisponibles.';
  }
}

function healthRow(name, status, detail, tone = 'idle') {
  const row = element('div', '', 'health-row');
  const label = element('strong', name);
  const badge = element('span', status, 'device-status');
  badge.dataset.tone = tone;
  row.append(label, badge);
  if (detail) row.append(element('p', detail, 'stats-note'));
  return row;
}

async function showHealth() {
  const dialog = $('health-dialog');
  if (!dialog.open) dialog.showModal();
  $('health-refresh').disabled = true;
  $('health-message').textContent = 'Vérification…';
  try {
    const data = await api('health');
    const readers = state?.automatic?.players.filter((p) => !p.audioOutput && p.status !== 'audio-output') ?? [];
    const content = $('health-content');
    content.replaceChildren(element('h3', 'Collecteurs'));
    if (data.backup) {
      const backup = backupStatus(data.backup);
      content.append(healthRow('Restauration de contrôle', backup.label, backup.detail, backup.tone));
    }
    if (data.lan) {
      const { state, lastSignalAt, restarts } = data.lan;
      const [status, tone] = { starting: ['Démarrage', 'waiting'], ok: ['Opérationnel', 'active'],
        stalled: ['Signal interrompu', 'offline'], error: ['Échange en erreur', 'offline'], restarting: ['Redémarrage', 'waiting'],
        'owner-required': ['Compte requis', 'waiting'] }[state] ?? ['État inconnu', 'idle'];
      const details = [lastSignalAt && 'Dernier signal le ' + retryDateFormat.format(lastSignalAt),
        restarts && restarts + ' redémarrage' + (restarts > 1 ? 's' : '')].filter(Boolean).join(' · ');
      content.append(healthRow('Détection réseau', status, details, tone));
    }
    if (!readers.length) content.append(element('p', 'Aucun lecteur détecté.', 'stats-note'));
    for (const player of readers) {
      const silent = data.interrupted.includes(player.entity);
      const [status, tone] = playerStates[readerStatus(player)] ?? playerStates.waiting;
      const signal = player.lastSignalAt ? 'Dernier signal le ' + retryDateFormat.format(new Date(player.lastSignalAt)) : '';
      const reason = playerDetails[player.status];
      content.append(healthRow(player.label || player.entity, silent ? 'Signal interrompu' : status,
        [signal, reason && reason + ' · Enregistrement impossible sans données complémentaires'].filter(Boolean).join(' · '),
        silent ? 'offline' : tone));
    }
    content.append(element('h3', 'Fins non confirmées · 24 h'));
    if (!data.missed.length) content.append(element('p', 'Aucune fin en attente ou écartée.', 'stats-note'));
    for (const item of data.missed) {
      const progress = Number.isFinite(item.position) && item.duration ?
        playbackTime(item.position, item.duration >= 3600) + ' / ' + playbackTime(item.duration, item.duration >= 3600) : '';
      const detail = [retryDateFormat.format(item.at), item.device, item.platform, progress,
        item.coverage ? item.coverage.percent + ' % observés, minimum ' + item.coverage.minimum + ' %' :
          item.observed && 'Temps observé · ' + durationLabel(item.observed),
        item.retryAt ? 'Nouvelle vérification des épisodes dès le ' + retryDateFormat.format(item.retryAt) :
          exitReasons[item.reason] ?? 'Signal de fin incomplet'];
      content.append(healthRow(watchLabel(item), item.retryAt ? 'En vérification' : 'Écartée',
        detail.filter(Boolean).join(' · '), item.retryAt ? 'waiting' : 'idle'));
    }
    content.append(element('h3', 'Catalogues'), element('p', 'Fins à vérifier · ' + data.reviewing +
      '   /   À identifier · ' + data.identifying + '   /   À enregistrer · ' + data.saving, 'stats-note'));
    for (const [id, name] of [['wikidata', 'Wikidata'], ['tvmaze', 'TVmaze']]) {
      const provider = data.providers[id];
      const [status, tone] = { ok: ['Réponse reçue', 'active'], limited: ['Quota atteint', 'waiting'],
        unavailable: ['Indisponible', 'offline'] }[provider?.state] ?? ['Non sollicité', 'idle'];
      content.append(healthRow(name, status, provider && 'Dernier appel le ' + retryDateFormat.format(provider.at), tone));
    }
    content.append(healthRow('TMDB', state?.catalogPersonal || state?.catalogShared ? 'Configuré' : 'Facultatif'));
    content.append(element('h3', 'Trackers'));
    for (const [key, name] of Object.entries(labels)) {
      const entries = data.deliveries.filter((item) => item.tracker === key);
      const total = (...statuses) => entries.reduce((n, item) => n + (statuses.includes(item.status) ? item.count : 0), 0);
      const failed = total('failed', 'uncertain');
      const pending = total('pending', 'dispatching', 'missing-id', 'awaiting-id');
      const connection = state?.deliverySchedule?.[key];
      const status = !connection?.connected ? 'Non connecté' : failed ? 'À vérifier' : pending ? 'En attente' : 'Connecté';
      const details = entries.length ? [total('sent', 'unchanged') + ' acceptés', pending + ' en attente', failed + ' à vérifier'] : [];
      if (connection?.retryAt) details.push('Reprise le ' + retryDateFormat.format(new Date(connection.retryAt)));
      content.append(healthRow(name, status, details.join(' · '), failed ? 'offline' : pending ? 'waiting' : connection?.connected ? 'active' : 'idle'));
    }
    content.append(element('h3', 'Services du serveur'));
    for (const [name, configured] of [['OpenID Connect', data.oidc], ['SMTP', data.smtp]]) {
      content.append(healthRow(name, configured ? 'Configuré' : 'Non configuré'));
    }
    $('health-message').textContent = 'Relevé à ' + historyTime.format(new Date()) + ' · Aucun envoi de test.';
  } catch {
    $('health-message').textContent = 'État indisponible. Réessaie dans un instant.';
  } finally { $('health-refresh').disabled = false; }
}

$('health-open').addEventListener('click', showHealth);
$('health-refresh').addEventListener('click', showHealth);

function renderAlerts() {
  const alerts = state.alerts ?? [];
  const count = alerts.filter((alert) => !alert.closedAt).length;
  const summary = count ? count + (count > 1 ? ' alertes actives' : ' alerte active') : 'Aucune alerte active';
  $('alerts-open').setAttribute('aria-label', 'Notifications · ' + summary);
  $('alert-count').hidden = !count;
  $('alert-count').textContent = String(count);
  $('alert-banner').hidden = !count;
  const banner = summary + ' · Consulte les notifications pour voir le détail.';
  if ($('alert-banner').textContent !== banner) $('alert-banner').textContent = banner;
  $('alerts-summary').textContent = summary;
  $('alerts-list').replaceChildren(...alerts.map((alert) => {
    const row = element('li');
    row.dataset.closed = String(Boolean(alert.closedAt));
    const label = alert.type === 'release' ?
      (alert.title ? watchLabel(alert) : 'Nouvel épisode diffusé') + ' · ' + dateFormat.format(alert.at) :
      alert.type === 'identification' ?
      (alert.count === 1 ? '1 identification bloquée' : alert.count + ' identifications bloquées') + ' depuis plus de 24 h' :
      alert.reader ? 'Signal interrompu · ' + alert.reader :
      labels[alert.tracker] + ' · ' + deliveryLabels[alert.status] + ' (' + alert.count + ')';
    row.append(element('strong', alert.type === 'release' ? 'Sortie' : alert.closedAt ? 'Résolue' : 'À vérifier'), element('p', label),
      element('small', dateFormat.format(new Date(alert.since)) +
        (alert.closedAt ? ' → ' + dateFormat.format(new Date(alert.closedAt)) : '')));
    return row;
  }));
  $('alert-identification').checked = Boolean(state.identificationAlerts);
  const available = state.automatic?.alertEmailAvailable;
  $('alert-email').checked = Boolean(state.emailAlerts);
  $('alert-email').disabled = !available && !state.emailAlerts;
  $('alert-help').textContent = available ? 'Un e-mail par heure au maximum, sans titre de lecture.' :
    'Un serveur SMTP et une adresse e-mail vérifiée sont nécessaires.';
}

$('stats-open').addEventListener('click', () => showStatistics());
$('previous-month').addEventListener('click', () => showStatistics(-1));
$('next-month').addEventListener('click', () => showStatistics(1));
for (const [id, field, feedback] of [['alert-email', 'enabled', 'alert-feedback'],
  ['alert-identification', 'identificationAlerts', 'identification-feedback']]) {
  const checkbox = $(id);
  checkbox.addEventListener('change', () => {
    void action(checkbox, () => api('notifications', { [field]: checkbox.checked }), (message) => {
      $(feedback).textContent = message;
    }, (data) => {
      $(feedback).textContent = '';
      update(data);
    }).then(() => {
      renderAlerts();
      if ($('alerts-dialog').open && document.activeElement === document.body) checkbox.focus();
    });
  });
}
