/**
 * Limitation de débit et compteurs d'abus, partagés par les fonctions de api/.
 *
 * Tout tient en mémoire dans le processus Node du site (voir store.js) :
 * plus d'Upstash, donc plus de variables à configurer ni de service tiers, et
 * le limiteur est toujours actif. Il repart à zéro à chaque redémarrage du
 * site dans le Manager, ce qui ne gêne pas une fenêtre de quelques minutes.
 */
import { store } from './store.js';

/** `'10 m'`, `'1 h'`, `'30 s'` en millisecondes. */
export function parseWindow(window) {
  const match = /^(\d+)\s*(s|m|h)$/.exec(String(window).trim());
  if (!match) throw new Error(`Fenêtre de limitation illisible : ${window}`);
  const unit = { s: 1000, m: 60_000, h: 3_600_000 }[match[2]];
  return Number(match[1]) * unit;
}

/** Ménage des identifiants sans requête récente. */
const SWEEP_MS = 5 * 60 * 1000;

/**
 * Fenêtre glissante exacte : on garde l'horodatage de chaque requête
 * acceptée, au plus `max` par identifiant, et on oublie ceux sortis de la
 * fenêtre. Même comportement que `Ratelimit.slidingWindow` d'Upstash, à
 * l'approximation près que celui-ci interpolait entre deux fenêtres fixes.
 *
 * @param {string} prefix  nom du limiteur, pour les messages
 * @param {number} max     requêtes autorisées
 * @param {`${number} ${string}`} window  fenêtre glissante, ex. '10 m'
 * @param {{ now?: () => number, sweep?: boolean }} [opts] injectables pour les tests
 */
export function createLimiter(prefix, max, window, { now = () => Date.now(), sweep = true } = {}) {
  const windowMs = parseWindow(window);
  /** @type {Map<string, number[]>} */
  const hits = new Map();

  const recent = (id) => {
    const since = now() - windowMs;
    const list = (hits.get(id) || []).filter((t) => t > since);
    if (list.length) hits.set(id, list);
    else hits.delete(id);
    return list;
  };

  if (sweep) {
    setInterval(() => {
      for (const id of hits.keys()) recent(id);
    }, SWEEP_MS).unref();
  }

  return {
    prefix,
    /** Consomme une requête si le crédit le permet. */
    async limit(id) {
      const list = recent(id);
      if (list.length >= max) return { success: false, remaining: 0 };
      list.push(now());
      hits.set(id, list);
      return { success: true, remaining: max - list.length };
    },
    /** Crédit restant, sans rien consommer. */
    async getRemaining(id) {
      return { remaining: Math.max(0, max - recent(id).length) };
    },
  };
}

/**
 * Adresse IP du client, premier élément de X-Forwarded-For posé par le
 * frontal Infomaniak. Si ce frontal ajoute l'adresse à un en-tête déjà
 * fourni au lieu de le remplacer, ce premier élément peut être forgé : un
 * robot contournerait alors le limiteur, sans pouvoir bloquer personne
 * d'autre que l'adresse qu'il usurpe. Prendre le dernier élément serait
 * pire si plusieurs relais s'ajoutent : tous les visiteurs partageraient la
 * même adresse et le même crédit.
 */
export function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
}

/**
 * Compteur mensuel par motif de rejet. Sans lui, les soumissions écartées ne
 * laissaient aucune trace : impossible de savoir si le dispositif antispam
 * est surdimensionné ou déjà dépassé - et donc s'il faut ajouter un captcha.
 *
 * Volontairement silencieux en cas d'échec : un compteur d'observation ne
 * doit jamais faire échouer la requête qu'il observe.
 */
export function countRejection(reason) {
  const month = new Date().toISOString().slice(0, 7); // AAAA-MM
  incrWithTtl(`abuse:${month}:${reason}`);
}

/** Durée de vie des compteurs mensuels : 400 jours (en pratique, jusqu'au
 *  prochain redémarrage). */
const COUNTER_TTL = 400 * 24 * 3600;

/** INCR puis EXPIRE, silencieux en cas d'échec (voir countRejection). */
export function incrWithTtl(key) {
  return Promise.all([store.incr(key), store.expire(key, COUNTER_TTL)]).catch(() => {});
}
