import { isIP } from 'node:net';
import nodemailer from 'nodemailer';
import { settingSecret } from './storage.js';

const loopback = (host) => ['127.0.0.1', '::1', 'localhost'].includes(host);

function urlOptions(setting) {
  let url;
  try { url = new URL(setting); } catch { throw new Error('Invalid STREAMRR_SMTP_URL'); }
  if (!['smtp:', 'smtps:'].includes(url.protocol) || !url.hostname || (url.pathname !== '/' && url.pathname) ||
      url.search || url.hash) throw new Error('Invalid SMTP configuration');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const secure = url.protocol === 'smtps:';
  return {
    host, port: url.port ? Number(url.port) : secure ? 465 : 587, secure, requireTLS: !secure && !loopback(host),
    auth: url.username ? { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) } : undefined,
  };
}

async function environmentOptions() {
  const host = process.env.STREAMRR_SMTP_HOST?.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const port = process.env.STREAMRR_SMTP_PORT?.trim();
  const tls = process.env.STREAMRR_SMTP_TLS?.trim().toLowerCase();
  const user = process.env.STREAMRR_SMTP_USER;
  const pass = await settingSecret('STREAMRR_SMTP_PASSWORD');
  if (!host && !port && !tls && !user && !pass) return undefined;
  if (!host || (!isIP(host) && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?$/.test(host))) {
    throw new Error('Invalid STREAMRR_SMTP_HOST');
  }
  if (port && (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    throw new Error('Invalid STREAMRR_SMTP_PORT');
  }
  if (tls && (!['starttls', 'implicit', 'plain'].includes(tls) || (tls === 'plain' && !loopback(host)))) {
    throw new Error('Invalid STREAMRR_SMTP_TLS. Plain SMTP requires a loopback host');
  }
  if (Boolean(user) !== Boolean(pass)) {
    throw new Error('Configure STREAMRR_SMTP_USER and STREAMRR_SMTP_PASSWORD together');
  }
  const secure = tls === 'implicit';
  return {
    host, port: port ? Number(port) : secure ? 465 : tls === 'plain' ? 25 : 587,
    secure, requireTLS: !secure && tls !== 'plain', ignoreTLS: tls === 'plain',
    auth: user ? { user, pass } : undefined,
  };
}

export async function openMail(publicUrl) {
  const setting = await settingSecret('STREAMRR_SMTP_URL');
  const options = setting ? urlOptions(setting) : await environmentOptions();
  const from = process.env.STREAMRR_MAIL_FROM?.trim();
  if (!options && !from) return undefined;
  if (!options || !from || !publicUrl) {
    throw new Error('Configure an SMTP server, STREAMRR_MAIL_FROM, and STREAMRR_PUBLIC_URL together');
  }
  if (/[\r\n]/.test(from)) throw new Error('Invalid STREAMRR_MAIL_FROM');
  const transport = nodemailer.createTransport({
    ...options,
    connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 12000,
    disableFileAccess: true, disableUrlAccess: true,
  });

  async function sendLink(kind, { email, code }) {
    const verification = kind === 'verification';
    const link = new URL('/account/email', publicUrl);
    link.hash = new URLSearchParams({ [kind]: code }).toString();
    const subject = verification ? 'Confirme ton adresse e-mail Scroblrr' : 'Réinitialise ton mot de passe Scroblrr';
    const expiration = verification ? '24 heures' : '30 minutes';
    await transport.sendMail({ from, to: email, subject,
      text: subject + '\n\n' + link.href + '\n\nCe lien est valable ' + expiration +
        '. Si tu n’es pas à l’origine de cette demande, ignore ce message.\n' });
  }
  async function sendAlert(email) {
    await transport.sendMail({ from, to: email, subject: 'Scroblrr · Nouvelle notification',
      text: 'Consulte les notifications de ton compte Scroblrr pour voir le détail.\n\n' +
        new URL('/', publicUrl).href });
  }
  return { sendLink, sendAlert };
}
