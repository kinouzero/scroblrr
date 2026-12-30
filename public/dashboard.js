import { initializeSeries } from './series.js';

const $ = (id) => document.getElementById(id);
export const dateFormat = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
export const historyTime = new Intl.DateTimeFormat('fr-FR', { timeStyle: 'short' });
export const retryDateFormat = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'medium' });
export const dayKey = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short' });

// Mutation responses replace the account snapshot. Only the status endpoint adds these two views.
export function dashboardState(data, previous) {
  const { events, history, automatic = previous?.automatic, historyPage = previous?.historyPage, ...account } = data;
  return { ...account, automatic, historyPage };
}

// For small JSON snapshots, leave existing DOM nodes and keyboard focus intact on a repeated poll.
export function renderOnChange(render) {
  let previous;
  return (value) => {
    const signature = JSON.stringify(value);
    if (signature === previous) return;
    render(value);
    previous = signature;
  };
}

export async function fetchMonth(api, displayed, step) {
  const month = new Date(displayed.getFullYear(), displayed.getMonth() + step, 1);
  const query = new URLSearchParams({ month: dayKey.format(month).slice(0, 7), zone: dayKey.resolvedOptions().timeZone });
  return { month, data: await api('statistics?' + query) };
}

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const sections = { playing: 'En cours', history: 'Historique', readers: 'Lecteurs', sync: 'Synchronisation' };
const defaultLayout = { order: Object.keys(sections), hidden: [] };

// Keep pagination, the local day boundary and every original delivery separate.
export function groupWatches(items) {
  const groups = [];
  for (const item of items) {
    const group = groups.at(-1);
    const previous = group?.at(-1);
    if (item.episode && previous?.episode && item.platform === previous.platform &&
        item.title === previous.title && item.ids?.tmdb === previous.ids?.tmdb &&
        item.episode.season === previous.episode.season && item.episode.number + 1 === previous.episode.number &&
        new Date(item.watchedAt).toDateString() === new Date(previous.watchedAt).toDateString()) {
      group.push(item);
    } else groups.push([item]);
  }
  return groups;
}

export function watchArtwork(item) {
  const tile = element('span', '▶', 'watch-tile');
  tile.setAttribute('aria-hidden', 'true');
  if (item.platform) {
    const logo = element('img');
    logo.alt = '';
    logo.addEventListener('load', () => tile.replaceChildren(logo), { once: true });
    logo.src = '/logos/' + encodeURIComponent(item.platform);
  }
  const artwork = element('div', '', 'watch-artwork');
  artwork.append(tile);
  if (item.ids?.tmdb || item.posterAvailable) {
    const poster = element('img', '', 'watch-poster');
    poster.alt = '';
    poster.loading = 'lazy';
    poster.addEventListener('load', () => poster.classList.add('loaded'), { once: true });
    poster.src = '/api/poster?' + new URLSearchParams({ id: item.id });
    artwork.prepend(poster);
  }
  return artwork;
}

function arrangeSections({ order, hidden }) {
  const nodes = { playing: $('now-playing'), history: $('watch-history'), readers: $('devices'), sync: $('sync') };
  const visible = order.filter((key) => !hidden.includes(key));
  const grid = $('dashboard-layout');
  for (const key of order) nodes[key].hidden = hidden.includes(key);
  // Keep the keyboard order identical to the visual order, including on narrow screens.
  const blocks = [];
  for (const key of visible) {
    if (key === 'playing' || key === 'history') {
      blocks.push(nodes[key]);
      continue;
    }
    if (!blocks.at(-1)?.classList.contains('sidebar')) blocks.push(element('div', '', 'sidebar'));
    blocks.at(-1).append(nodes[key]);
  }
  const rows = [];
  for (let i = 0; i < blocks.length; i++) {
    const first = blocks[i];
    const second = blocks[i + 1];
    if (first === nodes.playing || !second || second === nodes.playing) {
      rows.push(first);
      continue;
    }
    const row = element('div', '', 'dashboard-pair');
    row.classList.toggle('readers-first', first !== nodes.history);
    row.append(first, second);
    rows.push(row);
    i++;
  }
  grid.replaceChildren(...rows, ...hidden.map((key) => nodes[key]));
}

function initializeLayout(api, update) {
  const list = $('layout-options');
  const reset = $('layout-reset');
  const feedback = $('layout-feedback');
  let savedLayout;
  let saving = false;
  async function save(next, focus) {
    if (saving) return;
    saving = true;
    feedback.textContent = 'Enregistrement…';
    list.inert = true;
    reset.disabled = true;
    try {
      const result = await api('dashboard', next);
      update(result);
      feedback.textContent = 'Accueil enregistré.';
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      saving = false;
      list.inert = false;
      reset.disabled = false;
      savedLayout = undefined;
      renderOptions();
      if (focus) {
        const control = $(focus);
        if (control.disabled) control.closest('li').querySelector('button:not(:disabled)')?.focus();
        else control.focus();
      }
    }
  }

  let current = defaultLayout;
  function renderOptions(layout = current) {
    current = layout;
    const { order, hidden } = current;
    const signature = JSON.stringify(current);
    if (savedLayout === signature || saving) return;
    savedLayout = signature;
    arrangeSections(current);
    list.replaceChildren(...order.map((key, index) => {
      const row = element('li');
      const label = element('label', sections[key], 'inline-checkbox');
      const toggle = element('input');
      toggle.type = 'checkbox';
      toggle.id = 'show-' + key;
      toggle.checked = !hidden.includes(key);
      toggle.addEventListener('change', () => {
        if (!toggle.checked && hidden.length === order.length - 1) {
          toggle.checked = true;
          feedback.textContent = 'Garde au moins une section visible.';
          return;
        }
        const next = toggle.checked ? hidden.filter((item) => item !== key) : [...hidden, key];
        void save({ order, hidden: next }, toggle.id);
      });
      label.prepend(toggle);
      row.append(label);
      for (const direction of [-1, 1]) {
        const up = direction < 0;
        const button = element('button', up ? '↑' : '↓', 'icon-button');
        button.type = 'button';
        button.id = (up ? 'up-' : 'down-') + key;
        button.title = (up ? 'Monter ' : 'Descendre ') + sections[key];
        button.setAttribute('aria-label', button.title);
        const to = index + direction;
        button.disabled = !order[to];
        button.addEventListener('click', () => {
          const next = [...order];
          [next[index], next[to]] = [next[to], next[index]];
          void save({ order: next, hidden }, button.id);
        });
        row.append(button);
      }
      return row;
    }));
  }
  reset.addEventListener('click', () => save(defaultLayout, reset.id));
  return renderOptions;
}

function initializePrivacy(api, update, notice) {
  const dialog = $('private-dialog');
  const form = $('private-form');
  const open = $('private-open');
  const resume = $('private-resume');
  const submit = $('private-save');
  const stop = $('private-stop');
  const feedback = $('private-feedback');
  open.addEventListener('click', () => {
    feedback.textContent = '';
    form.reset();
    dialog.showModal();
  });
  async function setPrivacy(minutes) {
    feedback.textContent = '';
    stop.disabled = resume.disabled = submit.disabled = true;
    try {
      update(await api('private', { minutes }));
      dialog.close();
      if (!minutes) open.focus();
    } catch (error) {
      if (dialog.open) feedback.textContent = error.message;
      else notice(error.message);
    } finally { stop.disabled = resume.disabled = submit.disabled = false; }
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void setPrivacy(Number(form.elements.minutes.value));
  });
  for (const button of [resume, stop]) button.addEventListener('click', () => setPrivacy(0));
  const render = renderOnChange((until) => {
    const active = Boolean(until);
    const label = active ? 'Mode privé jusqu’à ' + historyTime.format(new Date(until)) : 'Mode privé';
    open.dataset.active = String(active);
    open.title = label;
    open.setAttribute('aria-label', label);
    $('private-banner').hidden = resume.hidden = !active;
    if ($('private-until').textContent !== label) $('private-until').textContent = label;
    submit.textContent = active ? 'Changer la durée' : 'Activer le mode privé';
  });
  return (until) => {
    const active = until > Date.now();
    render(active ? until : 0);
    return active;
  };
}

export const exitReasons = {
  next_after_cleared_credits: 'Épisode suivant lancé après la disparition du titre',
  episode_exit_after_held_credits: 'Arrêt après une pause prolongée au générique',
  cleared_after_credits_resume: 'Sortie après une reprise pendant le générique',
  stopped_after_credits_skip: 'Arrêt après avance dans le générique',
  paused: 'Lecture quittée après une pause',
  continuity_window_elapsed: 'Signal interrompu trop longtemps',
  insufficient_credits_coverage: 'Durée observée insuffisante',
  different_media_without_end: 'Changement de titre sans fin détectée',
  next_episode_without_credits_evidence: 'Épisode suivant lancé avant le générique',
  terminal_without_end_evidence: 'Arrêt avant une fin vérifiable',
};

export const catalogStates = {
  identifying: 'Identification en cours',
  'title-only': 'Titre et durée reçus sans indication de film ou d’épisode',
  queued: 'Identification en attente', metadata: 'Métadonnées insuffisantes pour identifier le contenu',
  'no-match': 'Aucune correspondance dans le catalogue', unavailable: 'Catalogue indisponible',
  incomplete: 'Catalogue incomplet',
  'rate-limited': 'Limite de requêtes du catalogue atteinte', 'save-failed': 'Identification à enregistrer',
  expired: 'Délai de recherche expiré',
};

const waitingStates = { identifying: 'Identification en cours', saving: 'Enregistrement en cours',
  review: 'Vérification de la fin', unconfirmed: 'Fin non confirmée' };

export function waitingDetails(item) {
  const retry = item.retryAt && 'Nouvel essai le ' + retryDateFormat.format(new Date(item.retryAt));
  return [item.platform, waitingStates[item.state], catalogStates[item.reason], retry].filter(Boolean).join(' · ');
}

function renderWaiting(waiting) {
  const box = $('waiting');
  const count = waiting?.count ?? 0;
  box.hidden = !count;
  if (!count) {
    $('waiting-list').replaceChildren();
    return;
  }
  const summary = count === 1 ? '1 lecture en attente' : count + ' lectures en attente';
  $('waiting-summary').textContent = summary;
  $('waiting-blocked').hidden = !waiting.blocked;
  $('waiting-blocked').textContent = waiting.blocked + ' depuis plus de 24 h';
  $('waiting-list').replaceChildren(...waiting.items.map((item) => {
    const row = element('li');
    row.append(element('strong', watchLabel(item)),
      element('time', dateFormat.format(new Date(item.at))),
      element('small', waitingDetails(item)));
    return row;
  }));
  if (waiting.items.length < count) {
    $('waiting-list').append(element('li', 'Seules les ' + waiting.items.length + ' lectures les plus récentes sont affichées.', 'stats-note'));
  }
}

let hideSpoilers = false;

export function initializeDashboard(api, update, notice, mediaLink) {
  const renderLayout = initializeLayout(api, update);
  const renderPrivacy = initializePrivacy(api, update, notice);
  const refreshWaiting = renderOnChange(renderWaiting);
  const renderSeries = initializeSeries(api, update, { mediaLink, watchArtwork, episodeLabel, element });
  return (state) => {
    renderLayout(state.dashboard);
    const active = renderPrivacy(state.privateUntil);
    if (hideSpoilers !== Boolean(state.hideSpoilers) && $('media-dialog').open) $('media-dialog').close();
    hideSpoilers = Boolean(state.hideSpoilers);
    renderSeries(state, active);
    const waiting = active ? null : state.automatic?.waiting;
    refreshWaiting(hideSpoilers && waiting?.items ? { ...waiting, items: waiting.items.map((row) =>
      row.platform === 'Crunchyroll' && !row.episode ? { ...row, title: 'Épisode Crunchyroll' } : row) } : waiting ?? null);
    return active;
  };
}

export function episodeLabel(episode) {
  return `S${episode.season} E${episode.number}`;
}

export function watchLabel(item) {
  return (item.title || 'Titre inconnu') + (item.episode ? ' · ' + episodeLabel(item.episode) : '');
}

export function remainingEpisodes(seasons) {
  return seasons.flatMap(({ season, episodes }) => episodes
    .filter((entry) => !entry.watched && entry.available)
    .map((entry) => ({ ...entry, season })));
}

function renderSeasons(data, preferMissing) {
  const panel = element('section', '', 'season-panel');
  const remaining = remainingEpisodes(data.seasons);
  const title = element('div', '', 'progress-heading');
  const diffusion = { running: 'En diffusion', ended: 'Diffusion terminée' };
  const total = data.completeCatalog && data.totalCount ? ' / ' + data.totalCount : '';
  const count = data.watchedCount + total + (data.watchedCount === 1 ? ' épisode vu' : ' épisodes vus');
  title.append(element('h3', count), element('small', diffusion[data.status]));
  panel.append(title);
  if (total) {
    const progress = element('progress');
    progress.max = data.totalCount;
    progress.value = data.watchedCount;
    progress.setAttribute('aria-label', 'Progression de la série');
    panel.append(progress);
  } else panel.append(element('p', 'Catalogue incomplet. Seuls les épisodes connus sont affichés.', 'stats-note'));
  if (!data.seasons.length) return panel;
  const controls = element('div', '', 'episode-controls');
  const select = element('select');
  select.setAttribute('aria-label', 'Saison à afficher');
  for (const { season, episodes } of data.seasons) {
    const seen = episodes.filter((entry) => entry.watched).length;
    const available = episodes.filter((entry) => entry.available).length;
    const label = season === 0 ? 'Hors-série' : 'Saison ' + season;
    select.add(new Option(label + (data.completeCatalog && available ? ' · ' + seen + '/' + available : ''), season));
  }
  const current = data.seasons.find((item) => item.season === data.episode?.season) ?? data.seasons[0];
  select.value = String(current.season);
  const toggle = element('button', 'À voir (' + remaining.length + ')', 'subtle');
  toggle.type = 'button';
  toggle.hidden = !remaining.length;
  toggle.setAttribute('aria-label', 'À voir sur toutes les saisons (' + remaining.length + ')');
  controls.append(select, toggle);
  const list = element('ol', '', 'episode-list');
  function render(missing) {
    toggle.setAttribute('aria-pressed', String(missing));
    select.disabled = missing;
    const season = data.seasons[select.selectedIndex];
    list.replaceChildren(...(missing ? remaining : season.episodes).map((entry) => {
      const row = element('li');
      const code = missing ? episodeLabel(entry) : 'E' + entry.number;
      const seen = entry.watched;
      const label = seen ? 'Vu' : entry.available ? 'À voir' : 'À venir';
      const badge = element('small', label);
      badge.dataset.status = seen ? 'watched' : entry.available ? 'missing' : 'upcoming';
      const title = hideSpoilers && !seen ? 'Épisode ' + entry.number : entry.title || 'Épisode ' + entry.number;
      row.append(element('span', code, 'episode-number'), element('span', title), badge);
      return row;
    }));
  }
  toggle.addEventListener('click', () => render(toggle.getAttribute('aria-pressed') !== 'true'));
  select.addEventListener('change', () => render(false));
  render(Boolean(preferMissing && remaining.length));
  panel.append(controls, list);
  return panel;
}

export function initializeMedia(api, trackerLabels, deliveryStatus) {
  const dialog = $('media-dialog');
  const detail = $('media-detail');
  const message = $('media-message');
  let revision = 0;
  dialog.addEventListener('close', () => {
    revision++;
    detail.replaceChildren();
  });
  async function showMedia(item, preferMissing) {
    const current = ++revision;
    message.textContent = 'Chargement de la fiche…';
    detail.replaceChildren();
    dialog.showModal();
    dialog.scrollTop = 0;
    try {
      const data = await api('media?' + new URLSearchParams({ id: item.id }));
      if (current !== revision || !dialog.open) return;
      const hero = element('div', '', 'detail-hero');
      const info = element('div', '', 'detail-copy');
      const sub = [data.platform, data.episode && episodeLabel(data.episode), item.year].filter(Boolean).join(' · ');
      info.append(element('small', sub), element('h3', data.title));
      if (data.genres?.length) info.append(element('p', data.genres.join(' · '), 'detail-genres'));
      if (!hideSpoilers || !data.episode) hero.append(watchArtwork({ ...item, platform: data.platform }));
      hero.append(info);
      detail.append(hero);
      if (!hideSpoilers || !data.episode) detail.append(element('p', data.synopsis || 'Synopsis indisponible.', 'detail-synopsis'));
      const deliveries = element('div', '', 'detail-deliveries');
      for (const [tracker, status] of Object.entries(data.targets ?? {})) {
        const description = status === 'sent' ? 'envoyé' :
          deliveryStatus(tracker, status, item.deliveryIssues?.[tracker], item.simklLookup) ?? 'état inconnu';
        deliveries.append(element('span', trackerLabels[tracker] + ' · ' + description, status === 'sent' ? 'delivery-sent' : ''));
      }
      if (deliveries.childElementCount) detail.append(deliveries);
      if (data.episode || data.seasons?.length) detail.append(renderSeasons(data, preferMissing));
      message.textContent = '';
    } catch (error) {
      if (current === revision) message.textContent = error.message || 'Fiche indisponible.';
    }
  }
  return (item, preferMissing = false) => {
    const button = element('button', item.title, 'media-link');
    button.type = 'button';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', 'media-dialog');
    button.setAttribute('aria-label', 'Ouvrir la fiche de ' + item.title);
    button.addEventListener('click', () => showMedia(item, preferMissing));
    return button;
  };
}
