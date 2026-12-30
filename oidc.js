import * as client from 'openid-client';
import { settingSecret, UserError } from './storage.js';

export async function openOidc(publicUrl) {
  const issuer = process.env.OIDC_ISSUER;
  const clientId = process.env.OIDC_CLIENT_ID;
  if (!issuer && !clientId) return undefined;
  if (!issuer || !clientId || !publicUrl) throw new Error('OIDC_ISSUER, OIDC_CLIENT_ID and STREAMRR_PUBLIC_URL must be configured together');
  const issuerUrl = new URL(issuer);
  if (issuerUrl.protocol !== 'https:' || issuerUrl.username || issuerUrl.password || issuerUrl.search || issuerUrl.hash) {
    throw new Error('OIDC_ISSUER must be an HTTPS issuer URL');
  }
  const redirect = new URL('/auth/oidc/callback', publicUrl);
  const secret = await settingSecret('OIDC_CLIENT_SECRET');
  const method = process.env.OIDC_TOKEN_AUTH_METHOD ?? (secret ? 'client_secret_basic' : 'none');
  if (!(secret ? ['client_secret_post', 'client_secret_basic'] : ['none']).includes(method)) {
    throw new Error('OIDC_TOKEN_AUTH_METHOD does not match the configured client secret');
  }
  const auth = method === 'client_secret_post' ? client.ClientSecretPost(secret) :
    method === 'client_secret_basic' ? client.ClientSecretBasic(secret) : client.None();
  const allowedSubjects = (process.env.OIDC_ALLOWED_SUBJECTS ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  let configuration;

  function config() {
    configuration ??= client.discovery(issuerUrl, clientId, secret, auth)
      .then((value) => { client.enableNonRepudiationChecks(value); return value; })
      .catch((error) => { configuration = undefined; throw error; });
    return configuration;
  }

  return {
    async start({ link = false } = {}) {
      const verifier = client.randomPKCECodeVerifier();
      const state = client.randomState();
      const nonce = client.randomNonce();
      const location = client.buildAuthorizationUrl(await config(), {
        redirect_uri: redirect.href, scope: 'openid profile email', state, nonce,
        ...(link && { prompt: 'login' }),
        code_challenge: await client.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
      });
      return { location, transaction: { verifier, state, nonce } };
    },
    async complete(url, { verifier, state, nonce }) {
      const token = await client.authorizationCodeGrant(await config(), url, {
        pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce, idTokenExpected: true,
      });
      const claims = token.claims();
      if (!claims?.sub || (allowedSubjects.length && !allowedSubjects.includes(claims.sub))) {
        throw new UserError(403, 'Ce compte OIDC ne peut pas accéder à Scroblrr.');
      }
      return claims;
    },
  };
}
