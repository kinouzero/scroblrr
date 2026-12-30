const $ = (id) => document.getElementById(id);
let api;
let current;
let mailAvailable;
let oidcAvailable;
let accountListRevision = 0;
const passkeyDate = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium' });

async function submit(button, feedback, task) {
  button.disabled = true;
  feedback.textContent = '';
  try { await task(); }
  catch (error) { feedback.textContent = error.message; feedback.hidden = false; }
  finally { button.disabled = false; }
}

export function preferencesDialog(id, onSelect) {
  const dialog = $(id);
  const buttons = Array.from(dialog.querySelectorAll('.preferences-nav button'));
  const content = dialog.querySelector('.preferences-content');
  function select(button) {
    for (const candidate of buttons) {
      const active = candidate === button;
      candidate.setAttribute('aria-pressed', String(active));
      $(candidate.getAttribute('aria-controls')).hidden = !active;
    }
    content.scrollTop = 0;
    onSelect?.(button.getAttribute('aria-controls'));
  }
  for (const button of buttons) button.addEventListener('click', () => select(button));
  dialog.querySelector('.preferences-nav').addEventListener('keydown', (event) => {
    const visible = buttons.filter((button) => !button.hidden);
    const index = visible.indexOf(event.target);
    if (index < 0) return;
    const move = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!move) return;
    event.preventDefault();
    const next = visible[(index + move + visible.length) % visible.length];
    next.focus();
    select(next);
  });
  dialog.addEventListener('close', () => {
    for (const field of dialog.querySelectorAll('input[type="password"]')) field.value = '';
    for (const panel of dialog.querySelectorAll('details')) panel.open = false;
    for (const message of dialog.querySelectorAll('.feedback')) message.textContent = '';
  });
  return () => {
    select(buttons[0]);
    dialog.showModal();
    buttons[0].focus();
  };
}

function renderAvatar(url) {
  for (const badge of [$('account-avatar'), $('profile-avatar')]) {
    badge.textContent = Array.from(current.username)[0]?.toLocaleUpperCase('fr-FR') ?? '';
    if (!url) continue;
    const image = document.createElement('img');
    image.alt = '';
    image.hidden = true;
    image.addEventListener('load', () => { image.hidden = false; }, { once: true });
    image.addEventListener('error', () => image.remove(), { once: true });
    image.src = url;
    badge.append(image);
  }
}

function updateProfileFields() {
  const field = $('profile-email');
  const name = $('profile-username');
  const changed = !field.readOnly && (field.value.trim().toLowerCase() !== field.defaultValue ||
    name.value.trim().toLowerCase() !== name.defaultValue);
  $('profile-password-field').hidden = !changed;
  $('profile-password').required = changed;
  if (!changed) $('profile-password').value = '';
  $('profile-verify').hidden = changed || field.readOnly || !mailAvailable || !field.defaultValue || field.dataset.verified === 'true';
  $('profile-email-status').hidden = changed;
}

function renderProfile({ username, email, emailVerified, gravatar, avatar, oidcLinked }) {
  const local = current.provider === 'local';
  const name = $('profile-username');
  $('profile-username-field').hidden = !local;
  name.required = local;
  name.value = name.defaultValue = username;
  if (username !== current.username) {
    current.username = username;
    $('account-name').textContent = username;
    $('profile-name').textContent = username;
    if (current.admin && $('account-list').childElementCount) void listAccounts();
  }
  const field = $('profile-email');
  field.value = field.defaultValue = email;
  field.readOnly = !local;
  field.dataset.verified = String(emailVerified);
  $('profile-gravatar').checked = gravatar;
  $('profile-email-status').textContent = local ?
    emailVerified ? 'Adresse vérifiée' : !mailAvailable ? 'La récupération par e-mail est indisponible sur ce serveur.' :
      email ? 'Adresse non vérifiée' : 'Ajoute une adresse pour récupérer ton compte.' :
    email ? 'Adresse vérifiée par ton fournisseur OpenID Connect.' : 'Ton fournisseur OpenID Connect n’a transmis aucune adresse vérifiée.';
  updateProfileFields();
  $('account-oidc').hidden = !local || (!oidcAvailable && !oidcLinked);
  $('oidc-link-form').hidden = !oidcAvailable || oidcLinked;
  $('oidc-link-state').textContent = oidcLinked ? 'Compte lié' : 'Associer un fournisseur';
  $('account-oidc').querySelector('summary').setAttribute('aria-disabled', String(oidcLinked));
  if (oidcLinked) $('account-oidc').open = false;
  renderAvatar(avatar);
}

async function listProfile() {
  if (!current) return;
  $('profile-fields').disabled = true;
  try {
    renderProfile(await api('profile'));
    $('profile-fields').disabled = false;
  } catch (error) { $('profile-feedback').textContent = error.message; }
}

function openEmailLink() {
  const parameters = new URLSearchParams(location.hash.slice(1));
  const recovery = parameters.has('recovery');
  const token = parameters.get(recovery ? 'recovery' : 'verification');
  if (token === null) return false;
  history.replaceState(null, '', location.pathname);
  $('email-link').hidden = false;
  $('email-link-title').textContent = recovery ? 'Réinitialiser le mot de passe' : 'Confirmer l’adresse e-mail';
  $('email-link-submit').textContent = recovery ? 'Enregistrer le mot de passe' : 'Confirmer mon adresse';
  $('reset-password-fields').hidden = !recovery;
  $('reset-password').required = recovery;
  $('email-link-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void submit(event.submitter, $('email-link-feedback'), async () => {
      await api(recovery ? 'password/reset' : 'email/verify', { token, password: $('reset-password').value });
      $('email-link-form').reset();
      $('email-link-form').hidden = true;
      $('email-link-feedback').textContent = recovery ? 'Mot de passe réinitialisé. Tu peux te reconnecter.' : 'Adresse e-mail vérifiée.';
    });
  });
  return true;
}

function renderAccounts({ users }) {
  const items = users.map(({ username, admin, provider }) => {
    const row = document.createElement('li');
    row.className = 'user-row';
    const avatar = document.createElement('span');
    avatar.className = 'user-initial';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = Array.from(username)[0]?.toLocaleUpperCase('fr-FR') ?? '';
    const name = document.createElement('strong');
    name.className = 'user-name';
    name.textContent = username;
    const tags = document.createElement('div');
    tags.className = 'user-tags';
    const source = document.createElement('span');
    source.className = 'user-tag';
    source.textContent = provider === 'oidc' ? 'OpenID Connect' : 'Local';
    const role = document.createElement('span');
    role.className = admin ? 'user-tag user-tag-admin' : 'user-tag';
    role.textContent = admin ? 'Administrateur' : 'Utilisateur';
    tags.append(source, role);
    row.append(avatar, name, tags);
    return row;
  });
  $('account-list').replaceChildren(...items);
  $('account-list-status').textContent = items.length ? '' : 'Aucun compte.';
}

export async function listAccounts() {
  if (!current?.admin) return;
  const revision = ++accountListRevision;
  const status = $('account-list-status');
  status.textContent = $('account-list').childElementCount ? '' : 'Chargement des comptes…';
  try {
    const data = await api('users');
    if (revision === accountListRevision) renderAccounts(data);
  } catch (error) {
    if (revision === accountListRevision) status.textContent = error.message;
  }
}

function renderPasskeys({ credentials }) {
  const list = $('passkey-list');
  list.hidden = !credentials.length;
  $('passkey-state').textContent = credentials.length ? credentials.length + (credentials.length === 1 ? ' clé enregistrée' : ' clés enregistrées') : 'Ajouter une clé de connexion';
  list.replaceChildren(...credentials.map(({ id, name, createdAt }) => {
    const row = $('passkey-template').content.firstElementChild.cloneNode(true);
    row.querySelector('strong').textContent = name;
    const date = row.querySelector('time');
    date.dateTime = createdAt;
    date.textContent = `Ajoutée le ${passkeyDate.format(new Date(createdAt))}`;
    const remove = row.querySelector('button');
    remove.setAttribute('aria-label', `Supprimer la passkey ${name}`);
    remove.addEventListener('click', () => {
      if (!confirm(`Supprimer la passkey « ${name} » ?`)) return;
      void submit(remove, $('passkey-feedback'), async () => {
        renderPasskeys(await api('passkeys/remove', { id }));
        $('passkey-feedback').textContent = 'Passkey supprimée.';
      });
    });
    return row;
  }));
}

async function listPasskeys() {
  if ($('account-passkeys').hidden) return;
  try { renderPasskeys(await api('passkeys')); }
  catch (error) { $('passkey-feedback').textContent = error.message; }
}

async function browserPasskey(kind, options) {
  try {
    const registration = kind === 'create';
    const publicKey = registration ? PublicKeyCredential.parseCreationOptionsFromJSON(options) :
      PublicKeyCredential.parseRequestOptionsFromJSON(options);
    const result = await navigator.credentials[kind]({ publicKey });
    if (result) return result.toJSON();
  } catch (error) {
    if (error.name !== 'NotAllowedError') throw new Error('Impossible d’utiliser une passkey sur cet appareil.');
  }
  throw new Error('La demande de passkey a été annulée ou a expiré.');
}

export async function initializeIdentity(invoke) {
  api = invoke;
  if (openEmailLink()) return undefined;
  try {
    const { user, avatar, mail, setup, oidc, passkeys } = await api('me');
    mailAvailable = mail;
    oidcAvailable = oidc;
    const linkResult = new URLSearchParams(location.search).get('oidc-link');
    let linkMessage;
    if (linkResult === 'linked') linkMessage = 'Ton compte local est lié à OpenID Connect.';
    if (linkResult === 'conflict') linkMessage = 'Cette identité OpenID Connect est déjà utilisée par un compte.';
    if (linkResult === 'failed') linkMessage = 'La liaison OpenID Connect a échoué. Reconnecte-toi au compte local et réessaie.';
    if (linkMessage) history.replaceState(null, '', '/');
    const passkeysAvailable = passkeys && window.isSecureContext &&
      typeof window.PublicKeyCredential?.parseCreationOptionsFromJSON === 'function' &&
      typeof window.PublicKeyCredential?.parseRequestOptionsFromJSON === 'function' &&
      typeof window.PublicKeyCredential?.prototype.toJSON === 'function';
    current = user;
    if (user) {
      $('account-actions').hidden = false;
      $('dashboard').hidden = false;
      if (linkMessage) {
        $('notice').textContent = linkMessage;
        $('notice').hidden = false;
      }
      $('account-name').textContent = user.username;
      renderAvatar(avatar);
      $('users-nav').hidden = !user.admin;
      $('profile-name').textContent = user.username;
      $('profile-role').textContent = [user.admin ? 'Administrateur' : 'Utilisateur',
        user.provider === 'local' ? 'Compte local' : 'OpenID Connect'].join(' · ');
      if (user.provider !== 'local') $('security-help').textContent = 'Ton fournisseur OpenID Connect gère tes moyens de connexion.';
      $('passkey-unavailable').hidden = user.provider !== 'local' || passkeysAvailable;
      $('account-password').hidden = user.provider !== 'local';
      $('account-passkeys').hidden = user.provider !== 'local' || !passkeysAvailable;
      const showAccount = preferencesDialog('account');
      $('profile-username').addEventListener('input', updateProfileFields);
      $('profile-email').addEventListener('input', updateProfileFields);
      $('account-oidc').querySelector('summary').addEventListener('click', (event) => {
        if ($('oidc-link-form').hidden) event.preventDefault();
      });
      $('account-open').addEventListener('click', () => {
        showAccount();
        void listProfile();
        void listPasskeys();
      });
      $('profile-form').addEventListener('submit', (event) => {
        event.preventDefault();
        void submit(event.submitter, $('profile-feedback'), async () => {
          const password = $('profile-password');
          const value = password.value;
          password.value = '';
          const username = user.provider === 'local' ? $('profile-username').value : undefined;
          renderProfile(await api('profile', { username, email: $('profile-email').value,
            gravatar: $('profile-gravatar').checked, password: value }));
          $('profile-feedback').textContent = 'Profil enregistré.';
        });
      });
      $('profile-verify').addEventListener('click', ({ currentTarget }) => submit(currentTarget, $('profile-feedback'), async () => {
        await api('email/request-verification', {});
        $('profile-feedback').textContent = 'Vérifie ta boîte de réception.';
      }));
      $('oidc-link-form').addEventListener('submit', (event) => {
        event.preventDefault();
        void submit(event.submitter, $('oidc-link-feedback'), async () => {
          const password = $('oidc-link-password');
          const value = password.value;
          password.value = '';
          const { url } = await api('oidc/link', { password: value });
          location.assign(url);
        });
      });
      $('passkey-form').addEventListener('submit', (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        void submit(event.submitter, $('passkey-feedback'), async () => {
          const password = $('passkey-password');
          const options = await api('passkeys/register/options', { name: $('passkey-name').value, password: password.value });
          password.value = '';
          const credential = await browserPasskey('create', options);
          renderPasskeys(await api('passkeys/register/verify', credential));
          form.reset();
          $('passkey-feedback').textContent = 'Passkey ajoutée.';
        });
      });
      $('logout').addEventListener('click', ({ currentTarget }) => submit(currentTarget, $('notice'), async () => {
        await api('logout', {});
        location.replace('/');
      }));
      $('password-form').addEventListener('submit', (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        void submit(event.submitter, $('password-feedback'), async () => {
          await api('password', { currentPassword: $('previous-password').value, password: $('next-password').value });
          form.reset();
          $('password-feedback').textContent = 'Mot de passe modifié.';
        });
      });
      if (user.admin) {
        const form = $('account-create');
        const add = $('account-add');
        function showCreation(open) {
          form.hidden = !open;
          add.setAttribute('aria-expanded', String(open));
          add.textContent = form.hidden ? 'Ajouter' : 'Annuler';
          add.setAttribute('aria-label', form.hidden ? 'Ajouter un utilisateur' : 'Annuler la création');
          $('account-feedback').textContent = '';
          if (form.hidden) form.reset();
          else $('new-username').focus();
        }
        add.addEventListener('click', () => showCreation(form.hidden));
        $('settings').addEventListener('close', () => showCreation(false));
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          void submit(event.submitter, $('account-feedback'), async () => {
            const data = await api('users', { username: $('new-username').value, password: $('new-password').value });
            accountListRevision += 1;
            renderAccounts(data);
            showCreation(false);
            if ($('settings').open && !$('settings-users').hidden) {
              add.focus();
              $('account-feedback').textContent = 'Compte local créé.';
            }
          });
        });
      }
      return user;
    }
    $('sign-in').hidden = false;
    if (linkMessage) $('login-feedback').textContent = linkMessage;
    $('forgot-password').hidden = !mailAvailable || setup;
    $('forgot-form').addEventListener('submit', (event) => {
      event.preventDefault();
      void submit(event.submitter, $('forgot-feedback'), async () => {
        await api('password/forgot', { username: $('forgot-username').value });
        $('forgot-feedback').textContent = 'Si ce compte peut être récupéré, tu recevras un lien par e-mail.';
      });
    });
    $('passkey-login').hidden = !passkeysAvailable || setup;
    $('passkey-login').addEventListener('click', ({ currentTarget }) => submit(currentTarget, $('login-feedback'), async () => {
      const options = await api('passkeys/sign-in/options', {});
      const credential = await browserPasskey('get', options);
      await api('passkeys/sign-in/verify', credential);
      location.replace('/');
    }));
    $('oidc-login').hidden = !oidc;
    if (setup) {
      $('auth-title').textContent = 'Créer le premier compte';
      $('auth-description').textContent = 'Ce compte pourra créer d’autres comptes locaux.';
      $('login-password').minLength = 12;
      $('login-password').autocomplete = 'new-password';
      $('login-button').textContent = 'Créer le compte';
    }
    if (new URLSearchParams(location.search).get('auth') === 'oidc') {
      $('login-feedback').textContent = 'La connexion OpenID Connect a échoué.';
      history.replaceState(null, '', '/');
    }
    $('login-form').addEventListener('submit', (event) => {
      event.preventDefault();
      void submit(event.submitter, $('login-feedback'), async () => {
        await api(setup ? 'setup' : 'login', { username: $('login-username').value, password: $('login-password').value });
        location.replace('/');
      });
    });
  } catch {
    $('connection-error').hidden = false;
  }
  return undefined;
}
