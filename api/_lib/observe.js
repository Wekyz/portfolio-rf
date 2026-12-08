/**
 * Observation des fonctions serverless.
 *
 * Rien n'était instrumenté au-delà des compteurs de pages vues. Si Resend
 * tombe, si RESEND_API_KEY expire, si le quota gratuit est atteint ou si une
 * variable d'environnement disparaît, la fonction répond 502, le visiteur voit
 * « Erreur - réessayez » pendant quatre secondes, et personne n'apprend jamais
 * que l'envoi a échoué. Un producteur qui écrit une fois sans réponse n'écrit
 * pas deux fois.
 *
 * Trois niveaux, sans dépendance nouvelle :
 *
 *  1. `console.error` préfixé `[rf-error]`, donc filtrable dans les journaux
 *     du site (console « Exécution » du Manager Infomaniak).
 *  2. Compteurs et derniers incidents dans le magasin en mémoire du serveur
 *     (store.js), lisibles depuis /api/status. Ils repartent de zéro à
 *     chaque redémarrage du site.
 *  3. Une alerte immédiate si ALERT_WEBHOOK_URL est définie (voir
 *     `sendAlert`) : sans elle, un envoi en échec n'était visible que si
 *     quelqu'un pensait à ouvrir /admin/redeploy.html.
 *
 * ── Données personnelles ───────────────────────────────────────────────
 * `stashFailedMessage` ne conserve un message QUE si son envoi a échoué -
 * c'est-à-dire exactement quand le canal normal l'a perdu. Un envoi réussi
 * n'est pas dupliqué ici : il est déjà chez Resend et dans la boîte. Il reste
 * dans la mémoire du serveur, effacé au redémarrage du site et au plus tard
 * au bout de 90 jours, et la politique de confidentialité le mentionne.
 */
import { incrWithTtl } from './limiter.js';
import { store } from './store.js';

const MOIS = () => new Date().toISOString().slice(0, 7);
/** Assez pour voir une panne en cours, trop peu pour constituer un journal. */
const MAX_INCIDENTS = 20;
const MAX_MESSAGES = 50;
const TTL_MESSAGES = 90 * 24 * 3600;

/**
 * Consigne un incident. Volontairement silencieux en cas d'échec : un
 * dispositif d'observation ne doit jamais faire échouer la requête qu'il
 * observe.
 *
 * @param {string} kind  motif court et stable, ex. 'resend-http' ou 'resend-network'
 * @param {string} [detail]  complément non sensible (code HTTP, message d'erreur)
 */
export function reportError(kind, detail = '') {
  // Toujours dans les journaux, qui survivent à un redémarrage.
  console.error(`[rf-error] ${kind}${detail ? ` : ${detail}` : ''}`);
  const at = new Date().toISOString();
  const tasks = [
    sendAlert(kind, detail),
    incrWithTtl(`errors:${MOIS()}:${kind}`),
    store.lpush('errors:last', JSON.stringify({ at, kind, detail: String(detail).slice(0, 200) })),
    store.ltrim('errors:last', 0, MAX_INCIDENTS - 1),
  ];
  // Promesse renvoyée pour que l'appelant puisse l'attendre avant de
  // répondre, et savoir l'alerte partie. Elle ne rejette jamais.
  return Promise.all(tasks).then(
    () => undefined,
    () => undefined
  );
}

/** Une alerte par motif toutes les 10 minutes : une panne Resend ne doit pas
 *  envoyer cinquante notifications. */
const ALERT_COOLDOWN = 600;

/**
 * Alerte immédiate vers un webhook, si ALERT_WEBHOOK_URL est définie.
 *
 * Trois formats, reconnus à l'adresse : Discord (`{ content }`), Slack
 * (`{ text }`), et sinon du texte brut, le format de ntfy.sh (gratuit, une
 * application mobile suffit : s'abonner au sujet choisi dans l'URL). Aucune
 * donnée personnelle dans l'alerte : le motif, le détail technique, et où
 * lire la suite. Les messages en échec restent dans /admin/redeploy.html.
 *
 * Un échec de l'alerte elle-même est ignoré (trois secondes d'attente au plus) :
 * elle ne doit jamais aggraver l'incident qu'elle signale.
 *
 * @param {string} kind
 * @param {string} detail
 * @param {{ url?: string, fetchImpl?: typeof fetch }} [deps] injectables pour les tests
 */
export async function sendAlert(kind, detail = '', deps = {}) {
  const url = deps.url ?? process.env.ALERT_WEBHOOK_URL;
  if (!url) return false;
  const first = await store.set(`alert:${kind}`, 1, { nx: true, ex: ALERT_COOLDOWN }).catch(() => 'OK');
  if (first === null) return false;
  const text = `Portfolio Roxane Foare : incident "${kind}"${detail ? ` (${String(detail).slice(0, 200)})` : ''}. Détails et messages en attente : https://roxane-foare.com/admin/redeploy.html`;
  const host = (() => {
    try {
      return new URL(url).hostname;
    } catch {
      return '';
    }
  })();
  const json = host.endsWith('discord.com') ? { content: text } : host.endsWith('slack.com') ? { text } : null;
  const doFetch = deps.fetchImpl ?? fetch;
  try {
    await doFetch(url, {
      method: 'POST',
      headers: json ? { 'Content-Type': 'application/json' } : { 'Content-Type': 'text/plain; charset=utf-8', Title: 'Portfolio : incident' },
      body: json ? JSON.stringify(json) : text,
      signal: AbortSignal.timeout(3000),
    });
    return true;
  } catch {
    return false;
  }
}

/** Compteur mensuel des envois acceptés, pour donner une base de comparaison. */
export function countSent() {
  incrWithTtl(`sent:${MOIS()}`);
}

/**
 * Met de côté un message dont l'envoi a échoué, pour qu'il ne soit pas
 * simplement perdu. Le visiteur, lui, voit une erreur et peut réessayer.
 */
export function stashFailedMessage({ firstName, lastName, email, message }) {
  const entry = JSON.stringify({
    at: new Date().toISOString(),
    name: `${firstName} ${lastName}`.trim().slice(0, 120),
    email: String(email).slice(0, 254),
    message: String(message || '').slice(0, 2000),
  });
  Promise.all([
    store.lpush('messages:failed', entry),
    store.ltrim('messages:failed', 0, MAX_MESSAGES - 1),
    store.expire('messages:failed', TTL_MESSAGES),
  ]).catch(() => {});
}

/** Analyse en JSON les entrées d'une liste, en ignorant les illisibles. */
const parseList = (rows) =>
  (rows || [])
    .map((r) => {
      try {
        return typeof r === 'string' ? JSON.parse(r) : r;
      } catch {
        return null;
      }
    })
    .filter(Boolean);

/**
 * État consolidé, servi par /api/status. Une seule lecture de tous les
 * compteurs du mois courant plutôt qu'un balayage : les clés sont connues,
 * c'est `countRejection` et `reportError` qui les écrivent.
 */
export async function readStatus() {
  const mois = MOIS();
  const motifs = [
    'rate-limit',
    'honeypot',
    'too-long',
    'invalid-fields',
    'too-fast',
    'bad-token',
    'token-reused',
    'suspect',
    'captcha-missing',
    'captcha-invalid',
    'captcha-unreachable',
    'redeploy-bad-token',
    'redeploy-bad-token-locked',
    'redeploy-rate-limit',
    'status-bad-token',
    'status-bad-token-locked',
    'bad-origin',
  ];

  const [sent, rejets, incidents, echecs] = await Promise.all([
    store.get(`sent:${mois}`),
    Promise.all(motifs.map((m) => store.get(`abuse:${mois}:${m}`))),
    store.lrange('errors:last', 0, MAX_INCIDENTS - 1),
    store.lrange('messages:failed', 0, MAX_MESSAGES - 1),
  ]);

  const rejections = {};
  motifs.forEach((m, i) => {
    const n = Number(rejets[i] || 0);
    if (n > 0) rejections[m] = n;
  });

  return {
    // Les compteurs ne remontent pas avant le dernier redémarrage du site :
    // la page d'administration l'affiche, pour qu'un zéro ne rassure pas à tort.
    since: store.startedAt,
    month: mois,
    sent: Number(sent || 0),
    rejections,
    errors: parseList(incidents),
    failedMessages: parseList(echecs),
  };
}
