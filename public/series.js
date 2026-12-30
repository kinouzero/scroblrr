const $ = (id) => document.getElementById(id);
const fullDate = { weekday: 'long', month: 'long', day: 'numeric' };
const calendarDate = new Intl.DateTimeFormat('fr-FR', fullDate);
const calendarDay = new Intl.DateTimeFormat('fr-FR', { ...fullDate, timeZone: 'UTC' });
const calendarTime = new Intl.DateTimeFormat('fr-FR', { timeStyle: 'short' });

export function releaseLabel({ at, dateOnly }) {
  return { day: (dateOnly ? calendarDay : calendarDate).format(at), time: dateOnly ? '' : calendarTime.format(at) };
}

export function initializeSeries(api, update, { mediaLink, watchArtwork, episodeLabel, element }) {
  const views = ['history', 'continue', 'calendar'];
  const panel = $('series-feed');
  const status = $('feed-status');
  const results = $('feed-results');
  const retry = $('feed-retry');
  let view = 'history';
  let generation = 0;
  let pending;
  let timer;
  let signature;
  let hideSpoilers = false;
  let preferences;

  function draw(items, calendar) {
    const key = JSON.stringify([view, hideSpoilers, items]);
    if (signature === key) return;
    signature = key;
    const focus = document.activeElement?.closest('#feed-results li')?.dataset.episode;
    const content = document.createDocumentFragment();
    let list, group, restore;
    for (const item of items) {
      const { day, time } = releaseLabel(item);
      if (!list || calendar && group !== day) {
        group = day;
        if (calendar) content.append(element('h4', day));
        list = element('ul');
        content.append(list);
      }
      const row = element('li');
      row.dataset.episode = item.id + '/' + episodeLabel(item.episode);
      const copy = element('div', '', 'feed-copy');
      const button = mediaLink(item, true);
      if (row.dataset.episode === focus) restore = button;
      const label = element('p');
      label.append(element('span', episodeLabel(item.episode), 'feed-code'));
      if (!hideSpoilers && item.episodeTitle) label.append(' · ' + item.episodeTitle);
      copy.append(button, label);
      if (!hideSpoilers) row.append(watchArtwork(item));
      row.append(copy);
      if (calendar && time) {
        const stamp = element('time', time);
        stamp.dateTime = new Date(item.at).toISOString();
        row.append(stamp);
      }
      list.append(row);
    }
    results.replaceChildren(content);
    restore?.focus({ preventScroll: true });
  }

  async function load() {
    if (panel.hidden || document.hidden) return;
    const request = ++generation;
    clearTimeout(timer);
    retry.hidden = true;
    if (!results.childElementCount) status.textContent = 'Consultation des séries…';
    // Both tabs read the same snapshot. Only the most recently selected tab may render it.
    const snapshot = pending ??= Promise.resolve().then(() => api('series'));
    try {
      const data = await snapshot;
      if (request !== generation) return;
      const calendar = view === 'calendar';
      const items = calendar ? data.upcoming : data.continueWatching;
      draw(items, calendar);
      const notes = [];
      if (data.loading) notes.push('Mise à jour des épisodes…');
      else if (!items.length) notes.push(calendar ? 'Aucune diffusion annoncée.' : 'Aucun prochain épisode disponible.');
      if (data.limited) notes.push('Les 64 séries les plus récentes sont prises en compte.');
      if (data.incomplete && !data.limited) notes.push('Certaines données du catalogue sont indisponibles.');
      status.textContent = notes.join(' ');
      timer = setTimeout(load, data.loading ? 5000 : 300000);
    } catch (error) {
      if (request !== generation) return;
      status.textContent = error.message || 'Impossible de charger les séries.';
      retry.hidden = false;
    } finally {
      if (pending === snapshot) pending = undefined;
    }
  }

  function select(next) {
    generation++;
    clearTimeout(timer);
    signature = undefined;
    results.replaceChildren();
    view = next;
    $('library-title').textContent = view === 'history' ? 'Historique' : 'Mes séries';
    $('watch-count').hidden = view !== 'history';
    for (const name of views) $('library-' + name).setAttribute('aria-pressed', String(view === name));
    panel.hidden = view === 'history';
    $('history-panel').hidden = !panel.hidden;
    $('history-filters').hidden = !panel.hidden;
    $('feed-source').hidden = view !== 'calendar';
    $('feed-label').textContent = view === 'calendar' ? 'Calendrier des sorties' : 'À poursuivre';
    if (!panel.hidden) void load();
  }

  for (const name of views) $('library-' + name).addEventListener('click', () => {
    if (view !== name) select(name);
  });
  retry.addEventListener('click', load);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else if (!panel.hidden) void load();
  });

  const controls = [['alert-releases', 'releaseAlerts', 'release-feedback'], ['hide-spoilers', 'hideSpoilers', 'spoiler-feedback']];
  function syncControls() {
    for (const [id, field] of controls) {
      if (!$(id).disabled) $(id).checked = Boolean(preferences?.[field]);
    }
  }
  for (const [id, field, feedback] of controls) {
    const control = $(id);
    control.addEventListener('change', async () => {
      for (const [name] of controls) $(name).disabled = true;
      $(feedback).textContent = '';
      try {
        update(await api('notifications', { [field]: control.checked }));
      } catch (error) {
        $(feedback).textContent = error.message;
      } finally {
        for (const [name] of controls) $(name).disabled = false;
        syncControls();
      }
    });
  }

  return (state, privateMode) => {
    const hidden = privateMode || state.dashboard?.hidden?.includes('history');
    const changed = hideSpoilers !== Boolean(state.hideSpoilers) ||
      preferences?.localTotal !== state.localTotal || preferences?.historyPage?.total !== state.historyPage?.total ||
      JSON.stringify(preferences?.ignored) !== JSON.stringify(state.ignored);
    preferences = state;
    hideSpoilers = Boolean(state.hideSpoilers);
    syncControls();
    $('library-views').hidden = Boolean(hidden);
    if (hidden || changed) pending = undefined;
    if (view !== 'history' && (hidden || changed)) select(hidden ? 'history' : view);
  };
}
