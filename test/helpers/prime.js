import assert from 'node:assert/strict';

export function primePage(body) {
  const data = JSON.stringify({ init: { preparations: { body } } });
  return new Response(`<script id="dv-web-page-hydration-data">${data}</script>`);
}

export function channelSearch(url, id = '11111111-2222-3333-4444-555555555555') {
  assert.equal(url.origin, 'https://www.primevideo.com');
  assert.equal(url.searchParams.get('phrase'), 'Crunchyroll');
  return primePage({ containers: [{ entities: [
    { title: 'Crunchyroll', link: { url: '/-/fr/channel/' + id + '?ref_=tracking' } },
  ] }] });
}
