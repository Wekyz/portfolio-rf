/**
 * Tests de /api/redeploy - déclenchement manuel du workflow de mise en ligne
 * (bouton /admin/redeploy.html).
 *
 * L'endpoint était public et non authentifié : n'importe qui pouvait relancer
 * un build de production. Les cas d'authentification ci-dessous verrouillent
 * le correctif, y compris le comportement « fermé par défaut » quand le
 * secret n'est pas configuré.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import handler, { buildRequest, DEPLOY_WORKFLOW } from '../api/redeploy.js';

const SECRET = 'phrase-secrete-de-test-assez-longue-32+';
const GH_TOKEN = 'github_pat_test';

function mockRes() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

/**
 * Requête POST authentifiée, sauf indication contraire. Chaque requête vient
 * d'une adresse différente : le limiteur en mémoire (3 par 10 min, verrou
 * après 5 échecs par heure) est toujours actif.
 */
let derniereIp = 0;
const post = (token = SECRET) => ({
  method: 'POST',
  headers: {
    'x-forwarded-for': `198.51.100.${++derniereIp}`,
    ...(token === null ? {} : { 'x-redeploy-token': token }),
  },
});

/** Exécute le handler avec un environnement et un fetch maîtrisés. */
async function run(req, { secret = SECRET, token = GH_TOKEN, fetchImpl } = {}) {
  const res = mockRes();
  const originalFetch = global.fetch;
  const calls = [];
  if (secret) process.env.REDEPLOY_TOKEN = secret;
  else delete process.env.REDEPLOY_TOKEN;
  if (token) process.env.GITHUB_DEPLOY_TOKEN = token;
  else delete process.env.GITHUB_DEPLOY_TOKEN;
  global.fetch = fetchImpl || (async (url, init) => { calls.push({ url, method: init?.method }); return { ok: true }; });
  try {
    await handler(req, res);
  } finally {
    global.fetch = originalFetch;
    delete process.env.REDEPLOY_TOKEN;
    delete process.env.GITHUB_DEPLOY_TOKEN;
  }
  return { res, calls };
}

test('refuse les méthodes autres que POST', async () => {
  const { res } = await run({ method: 'GET', headers: { 'x-forwarded-for': '198.51.100.250' } });
  assert.equal(res.statusCode, 405);
});

test('sans phrase secrète : refuse et ne déclenche rien', async () => {
  const { res, calls } = await run(post(null));
  assert.equal(res.statusCode, 401);
  assert.equal(calls.length, 0, 'aucun build ne doit être déclenché');
});

test('avec une mauvaise phrase secrète : refuse et ne déclenche rien', async () => {
  const { res, calls } = await run(post('mauvaise-phrase'));
  assert.equal(res.statusCode, 401);
  assert.equal(calls.length, 0);
});

test('une phrase secrète de même préfixe est rejetée', async () => {
  // Garde-fou contre une comparaison qui s'arrêterait au premier écart.
  const { res } = await run(post(SECRET.slice(0, -1)));
  assert.equal(res.statusCode, 401);
});

test('REDEPLOY_TOKEN non configuré : fermé par défaut, aucun appel', async () => {
  const { res, calls } = await run(post(), { secret: null });
  assert.equal(res.statusCode, 503, 'doit refuser plutôt que laisser passer');
  assert.equal(calls.length, 0);
});

test('GITHUB_DEPLOY_TOKEN non configuré : répond 500', async () => {
  const { res } = await run(post(), { token: null });
  assert.equal(res.statusCode, 500);
});

test('l’API GitHub répond en erreur : répond 502', async () => {
  const { res } = await run(post(), { fetchImpl: async () => ({ ok: false, status: 500 }) });
  assert.equal(res.statusCode, 502);
});

test('l’API GitHub injoignable : répond 502', async () => {
  const { res } = await run(post(), { fetchImpl: async () => { throw new Error('réseau'); } });
  assert.equal(res.statusCode, 502);
});

test('phrase secrète valide : déclenche le build et répond 200', async () => {
  const { res, calls } = await run(post());
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(calls, [{ url: DEPLOY_WORKFLOW, method: 'POST' }]);
});

test('une phrase secrète de moins de 32 caractères laisse l’administration fermée', async () => {
  // Même avec la bonne valeur : trop courte, elle se devinerait par essais.
  const court = 'phrase-trop-courte';
  const { res, calls } = await run(post(court), { secret: court });
  assert.equal(res.statusCode, 503);
  assert.equal(calls.length, 0);
});

test('lance le workflow de mise en ligne sur main, avec le jeton', () => {
  const r = buildRequest({ GITHUB_DEPLOY_TOKEN: 'ghp_x' });
  assert.equal(r.url, DEPLOY_WORKFLOW);
  assert.equal(r.init.headers.Authorization, 'Bearer ghp_x');
  assert.deepEqual(JSON.parse(r.init.body), { ref: 'main' });
  // L'ancien Deploy Hook de Vercel n'est plus suivi.
  assert.equal(buildRequest({ DEPLOY_HOOK_URL: 'https://api.vercel.com/x' }), null);
});
