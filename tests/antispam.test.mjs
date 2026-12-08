/**
 * Anti-spam (ANT-02, ANT-03) : jeton à usage unique et indices de contenu.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { suspicionReasons } from '../api/_lib/spam.js';
import { consumeToken, releaseToken } from '../api/_lib/form-token.js';
import { createStore } from '../api/_lib/store.js';
import { createLimiter, parseWindow } from '../api/_lib/limiter.js';

const champs = (extra = {}) => ({
  firstName: 'Marie',
  lastName: 'Dupont',
  email: 'marie@studio.com',
  message: 'Bonjour, un documentaire de 52 minutes à monter en novembre.',
  ...extra,
});

test('un message ordinaire n’est pas suspect', () => {
  assert.deepEqual(suspicionReasons(champs()), []);
  // Un lien ou deux vers un film à voir, c'est normal.
  assert.deepEqual(
    suspicionReasons(champs({ message: 'Le teaser : https://vimeo.com/1 et le site https://exemple.fr' })),
    []
  );
});

test('les indices de spam sont reconnus, chacun avec son motif', () => {
  assert.deepEqual(
    suspicionReasons(champs({ message: 'https://a.io https://b.io https://c.io' })),
    ['liens']
  );
  assert.deepEqual(suspicionReasons(champs({ message: 'Привет, отличный сайт' })), ['cyrillique']);
  assert.deepEqual(suspicionReasons(champs({ message: '你好，合作' })), ['cjk']);
  assert.deepEqual(suspicionReasons(champs({ firstName: 'Robert', lastName: 'robert' })), ['prenom-egal-nom']);
  assert.deepEqual(
    suspicionReasons(champs({ message: 'We can boost your SEO with quality backlinks.' })),
    ['mots-cles']
  );
});

test('les mots-clés ne se déclenchent pas au milieu d’un mot', () => {
  // « seo » dans « Seoul », « loan » dans « Sloane » : pas de faux positif.
  assert.deepEqual(suspicionReasons(champs({ message: 'Tournage à Seoul puis Sloane Square.' })), []);
});

/** Magasin isolé par test, sans minuterie de ménage. */
const magasin = (now) => createStore({ sweep: false, now });

test('un jeton ne sert qu’une fois', async () => {
  const store = magasin();
  assert.equal(await consumeToken('1700000000000.signature', store), true);
  assert.equal(await consumeToken('1700000000000.signature', store), false, 'second envoi refusé');
  assert.equal(await consumeToken('1700000000001.autre', store), true, 'un autre jeton passe');
});

test('un jeton rendu après un échec d’envoi resservira', async () => {
  const store = magasin();
  await consumeToken('1.sig', store);
  await releaseToken('1.sig', store);
  assert.equal(await consumeToken('1.sig', store), true);
});

test('un jeton consommé redevient libre une fois sa durée de vie passée', async () => {
  let t = 0;
  const store = magasin(() => t);
  await consumeToken('1.sig', store);
  t += 2 * 60 * 60 * 1000 + 1;
  assert.equal(await consumeToken('1.sig', store), true);
  assert.equal(store.size(), 1, 'l’ancienne clé a été remplacée, pas accumulée');
});

test('le limiteur refuse au-delà du crédit, puis libère quand la fenêtre glisse', async () => {
  let t = 0;
  const limiteur = createLimiter('test', 5, '10 m', { now: () => t, sweep: false });
  for (let i = 0; i < 5; i++) {
    assert.equal((await limiteur.limit('1.2.3.4')).success, true, `envoi ${i + 1}`);
    t += 60_000;
  }
  assert.equal((await limiteur.limit('1.2.3.4')).success, false, 'sixième envoi en 5 min refusé');
  assert.equal((await limiteur.limit('5.6.7.8')).success, true, 'une autre adresse a son propre crédit');
  // Le premier envoi date de t = 0 : il sort de la fenêtre à 10 min.
  t = 10 * 60_000 + 1;
  assert.equal((await limiteur.getRemaining('1.2.3.4')).remaining, 1);
  assert.equal((await limiteur.limit('1.2.3.4')).success, true);
});

test('getRemaining ne consomme rien', async () => {
  const limiteur = createLimiter('test', 2, '1 h', { now: () => 0, sweep: false });
  await limiteur.getRemaining('ip');
  await limiteur.getRemaining('ip');
  assert.equal((await limiteur.getRemaining('ip')).remaining, 2);
});

test('les fenêtres se lisent en secondes, minutes et heures', () => {
  assert.equal(parseWindow('30 s'), 30_000);
  assert.equal(parseWindow('10 m'), 600_000);
  assert.equal(parseWindow('1 h'), 3_600_000);
  assert.throws(() => parseWindow('10 min'));
});

test('le magasin garde l’ordre et la longueur des listes comme Redis', async () => {
  const store = magasin();
  await store.lpush('l', 'a');
  await store.lpush('l', 'b', 'c');
  assert.deepEqual(await store.lrange('l', 0, 9), ['c', 'b', 'a']);
  await store.ltrim('l', 0, 1);
  assert.deepEqual(await store.lrange('l', 0, 9), ['c', 'b']);
  assert.equal(await store.incr('n'), 1);
  assert.equal(await store.incr('n'), 2);
});
