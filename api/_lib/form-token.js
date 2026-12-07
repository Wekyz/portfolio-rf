/**
 * Jeton horodaté et signé pour le formulaire de contact.
 *
 * Le délai anti-bot de 3 secondes n'existait que dans app.js : un script qui
 * poste directement sur l'API ne le voyait jamais. Seul le honeypot était
 * vérifié côté serveur, et il se contourne en lisant le HTML.
 *
 * Le jeton est délivré par /api/form-token, transmis avec le formulaire et
 * vérifié ici. L'horodatage vient du serveur et est signé : un client ne peut
 * ni l'antidater ni le forger.
 *
 * Clé de signature : FORM_SECRET si elle est définie, sinon une dérivation de
 * RESEND_API_KEY. Ce repli est volontaire - sans RESEND_API_KEY le formulaire
 * ne peut de toute façon rien envoyer (contact.js répond 500), donc la
 * vérification est active exactement quand le formulaire l'est. Définir
 * FORM_SECRET reste préférable : une clé de signature et une clé d'API ne
 * devraient pas partager la même origine.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { store as sharedStore } from './store.js';

const MIN_AGE_MS = 3_000;
const MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 h : au-delà, l'onglet a dormi

function signingKey() {
  const raw = process.env.FORM_SECRET || process.env.RESEND_API_KEY;
  return raw ? createHmac('sha256', 'rf-form-token').update(raw).digest() : null;
}

/**
 * `<horodatage>-<nonce>.<signature>` ou null si aucune clé n'est disponible.
 *
 * Le nonce distingue deux jetons émis dans la même milliseconde : sans lui,
 * ils seraient identiques, et le verrou d'usage unique refuserait l'envoi du
 * second visiteur.
 */
export function issueToken(now = Date.now()) {
  const key = signingKey();
  if (!key) return null;
  const payload = `${now}-${randomBytes(9).toString('base64url')}`;
  return `${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
}

/**
 * @returns {'ok'|'missing'|'invalid'|'too-fast'|'expired'|'disabled'}
 * `disabled` quand aucune clé n'est configurée : l'appelant laisse alors
 * passer plutôt que de bloquer un formulaire par ailleurs fonctionnel.
 */
export function verifyToken(token, now = Date.now()) {
  const key = signingKey();
  if (!key) return 'disabled';
  if (!token || typeof token !== 'string') return 'missing';

  const dot = token.indexOf('.');
  if (dot < 1) return 'invalid';
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  // Nonce facultatif : les jetons sans nonce, émis avant décembre 2026,
  // restent valables le temps de leur durée de vie.
  const match = /^(\d{1,15})(?:-[A-Za-z0-9_-]{1,32})?$/.exec(payload);
  if (!match) return 'invalid';
  const ts = match[1];

  const expected = createHmac('sha256', key).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return 'invalid';

  const age = now - Number(ts);
  if (age < MIN_AGE_MS) return 'too-fast';
  if (age > MAX_AGE_MS) return 'expired';
  return 'ok';
}

/**
 * Usage unique (ANT-02). Un jeton restait valable deux heures pour autant
 * d'envois qu'on voulait : seul Turnstile, lui-même à usage unique, empêchait
 * un robot de répéter un envoi avec un seul jeton. Si le captcha est un jour
 * désactivé, ce verrou tient seul.
 *
 * La signature est marquée « consommée » (SET NX, durée de vie égale à celle
 * du jeton) au moment où l'envoi est accepté, dans le magasin en mémoire
 * (store.js). Un redémarrage du site oublie les jetons consommés : un jeton
 * déjà utilisé redevient valable pour le temps qui lui reste, au plus 2 h.
 *
 * @returns {Promise<boolean>} false si le jeton a déjà servi
 */
export async function consumeToken(token, store = sharedStore) {
  if (typeof token !== 'string') return true;
  const sig = token.slice(token.indexOf('.') + 1);
  try {
    const first = await store.set(`formtoken:${sig}`, 1, { nx: true, ex: MAX_AGE_MS / 1000 });
    return first !== null;
  } catch {
    return true;
  }
}

/** Rend un jeton réutilisable quand l'envoi a échoué : le visiteur réessaie. */
export async function releaseToken(token, store = sharedStore) {
  if (typeof token !== 'string') return;
  await store.del(`formtoken:${token.slice(token.indexOf('.') + 1)}`).catch(() => {});
}
