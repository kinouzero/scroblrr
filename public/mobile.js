const $ = (id) => document.getElementById(id);
const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone;
const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function installation() {
  const button = $('install-app');
  const help = $('install-help');
  const done = () => {
    button.hidden = true;
    help.textContent = 'Scroblrr est installé sur cet appareil.';
  };
  if (installed()) return done();
  help.textContent = !window.isSecureContext ? 'Une adresse HTTPS est nécessaire pour installer Scroblrr.' :
    appleMobile ? 'Dans Safari, ouvre Partager puis Sur l’écran d’accueil.' :
      'Utilise la commande d’installation ou d’ajout à l’écran d’accueil du navigateur, si elle est disponible.';
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    button.hidden = false;
    help.textContent = 'Ouvre Scroblrr directement depuis ton écran d’accueil.';
    button.onclick = async () => {
      button.hidden = true;
      try {
        await event.prompt();
        if ((await event.userChoice).outcome === 'accepted') done();
        else help.textContent = 'Installation annulée. Tu peux réessayer depuis le menu du navigateur.';
      } catch { help.textContent = 'Installation indisponible sur cet appareil.'; }
    };
  });
  window.addEventListener('appinstalled', done);
}

function decodeKey(text) {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

export function initializeMobile(api) {
  installation();
  const button = $('push-toggle');
  const note = $('push-help');
  const dialog = $('alerts-dialog');
  const open = () => {
    if (!dialog.open) dialog.showModal();
    if (loggedIn) void refresh();
  };
  let loggedIn = false;
  $('alerts-open').addEventListener('click', open);
  if (!window.isSecureContext || !('serviceWorker' in navigator)) {
    note.textContent = 'Les notifications nécessitent HTTPS ou une adresse locale compatible.';
    return;
  }
  const registration = navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready)
    .catch(() => undefined);
  function show() {
    if (!loggedIn) return;
    open();
    if (location.hash === '#notifications') history.replaceState(null, '', location.pathname + location.search);
  }
  window.addEventListener('hashchange', () => { if (location.hash === '#notifications') show(); });
  navigator.serviceWorker.addEventListener('message', ({ data }) => { if (data === 'notifications') show(); });
  let busy = false;
  async function refresh() {
    if (busy) return;
    busy = true;
    button.hidden = true;
    note.textContent = 'Vérification de cet appareil…';
    try {
      const worker = await registration;
      if (appleMobile && !installed()) {
        note.textContent = 'Ajoute Scroblrr à l’écran d’accueil depuis Safari, puis ouvre l’application installée.';
        return;
      }
      if (!worker?.pushManager || !('Notification' in window)) {
        note.textContent = 'Notifications indisponibles dans ce navigateur.';
        return;
      }
      const manager = worker.pushManager;
      const current = await manager.getSubscription();
      const { publicKey, subscribed } = await api('push', { action: 'status', endpoint: current?.endpoint });
      if (!subscribed && Notification.permission === 'denied') {
        note.textContent = 'Autorise les notifications dans les réglages de ton navigateur.';
        return;
      }
      note.textContent = subscribed ? 'Les nouvelles alertes sont activées sur cet appareil.' :
        'Reçois les alertes de lecteur ou de synchronisation, même quand Scroblrr est fermé.';
      button.textContent = subscribed ? 'Désactiver sur cet appareil' : 'Activer sur cet appareil';
      button.hidden = false;
      button.onclick = async () => {
        if (busy) return;
        busy = button.disabled = true;
        try {
          if (subscribed) {
            await api('push', { action: 'unsubscribe', endpoint: current.endpoint, publicKey });
            await current.unsubscribe();
          } else {
            if (await Notification.requestPermission() !== 'granted') {
              note.textContent = 'Notifications non autorisées sur cet appareil.';
              return;
            }
            if (current) await current.unsubscribe();
            const subscription = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeKey(publicKey) });
            try { await api('push', { action: 'subscribe', subscription, publicKey }); }
            catch (error) { await subscription.unsubscribe(); throw error; }
          }
          busy = false;
          await refresh();
        } catch (error) {
          note.textContent = error.status ? error.message : 'Impossible de modifier les notifications. Réessaie dans un instant.';
        } finally { busy = button.disabled = false; }
      };
    } catch { note.textContent = 'Impossible de vérifier l’abonnement de cet appareil.'; }
    finally { busy = false; }
  }
  return () => {
    loggedIn = true;
    if (location.hash === '#notifications') show();
  };
}
