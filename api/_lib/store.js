/**
 * Magasin clé-valeur en mémoire, à la place d'Upstash Redis.
 *
 * Depuis le passage chez Infomaniak (octobre 2026), les fonctions de api/
 * tournent dans un seul processus Node qui reste démarré (server/index.mjs),
 * et non plus dans des fonctions serverless sans mémoire partagée. Une Map
 * suffit donc pour la limitation de débit, les jetons à usage unique, les
 * compteurs et les incidents, sans service externe ni transfert de données
 * hors du serveur.
 *
 * Contrepartie : tout est effacé au redémarrage du site dans le Manager.
 * Pour un limiteur et des compteurs d'observation, c'est sans conséquence.
 *
 * L'interface reprend le sous-ensemble de Redis déjà utilisé (get, set avec
 * nx et ex, del, incr, expire, lpush, ltrim, lrange), en asynchrone, pour que
 * le code appelant n'ait pas changé de forme.
 */

/** Ménage des clés expirées, en plus de l'expiration constatée à la lecture. */
const SWEEP_MS = 5 * 60 * 1000;

export function createStore({ now = () => Date.now(), sweep = true } = {}) {
  /** @type {Map<string, { value: any, expiresAt: number | null }>} */
  const data = new Map();
  const startedAt = new Date(now()).toISOString();

  const live = (key) => {
    const entry = data.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && entry.expiresAt <= now()) {
      data.delete(key);
      return undefined;
    }
    return entry;
  };

  const purge = () => {
    for (const key of data.keys()) live(key);
  };

  if (sweep) setInterval(purge, SWEEP_MS).unref();

  return {
    /** Date de démarrage : les compteurs ne remontent pas plus loin. */
    startedAt,
    /** Nombre de clés vivantes, pour les tests. */
    size() {
      purge();
      return data.size;
    },
    async get(key) {
      return live(key)?.value ?? null;
    },
    /**
     * @param {{ nx?: boolean, ex?: number }} [opts] ex en secondes
     * @returns {Promise<'OK' | null>} null si nx et la clé existe déjà
     */
    async set(key, value, opts = {}) {
      if (opts.nx && live(key)) return null;
      data.set(key, { value, expiresAt: opts.ex ? now() + opts.ex * 1000 : null });
      return 'OK';
    },
    async del(key) {
      return data.delete(key) ? 1 : 0;
    },
    async incr(key) {
      const entry = live(key);
      const value = Number(entry?.value ?? 0) + 1;
      data.set(key, { value, expiresAt: entry?.expiresAt ?? null });
      return value;
    },
    /** @param {number} seconds */
    async expire(key, seconds) {
      const entry = live(key);
      if (!entry) return 0;
      entry.expiresAt = now() + seconds * 1000;
      return 1;
    },
    async lpush(key, ...values) {
      const entry = live(key);
      const list = Array.isArray(entry?.value) ? entry.value : [];
      list.unshift(...values.reverse());
      data.set(key, { value: list, expiresAt: entry?.expiresAt ?? null });
      return list.length;
    },
    /** Garde les éléments de start à stop inclus, comme LTRIM. */
    async ltrim(key, start, stop) {
      const entry = live(key);
      if (entry && Array.isArray(entry.value)) entry.value = entry.value.slice(start, stop + 1);
      return 'OK';
    },
    async lrange(key, start, stop) {
      const list = live(key)?.value;
      return Array.isArray(list) ? list.slice(start, stop + 1) : [];
    },
  };
}

/** Instance partagée par toutes les fonctions de api/. */
export const store = createStore();
