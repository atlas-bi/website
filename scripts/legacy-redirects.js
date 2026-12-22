/**
 * Permanent redirects for renamed documentation paths.
 *
 * The Atlas Library docs moved from /docs/bi_library/ to /docs/bi-library/
 * (Dec 2021) and later to /docs/library/. Old links, such as the one in the
 * Solr-Search-ETL readme, still point at /docs/bi_library/ and got a 404.
 */
const LEGACY_PREFIXES = [
  { from: '/docs/bi_library', to: '/docs/library' },
  { from: '/docs/bi-library', to: '/docs/library' },
];

function legacyRedirectTarget(url) {
  const raw = url || '/';
  const qIndex = raw.search(/[?#]/);
  const pathOnly = qIndex === -1 ? raw : raw.slice(0, qIndex);
  const suffix = qIndex === -1 ? '' : raw.slice(qIndex);
  const lower = pathOnly.toLowerCase();
  for (const { from, to } of LEGACY_PREFIXES) {
    // Old subpages do not map one-to-one onto current pages, so every old
    // path under the prefix goes to the current docs home.
    if (lower === from || lower.startsWith(from + '/')) {
      return to + '/' + suffix;
    }
  }
  return null;
}

function createLegacyRedirectMiddleware() {
  return function legacyRedirectMiddleware(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (typeof next === 'function') return next();
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    const target = legacyRedirectTarget(req.url);
    if (!target) {
      if (typeof next === 'function') return next();
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    res.statusCode = 301;
    res.setHeader('Location', target);
    res.end();
  };
}

module.exports = {
  createLegacyRedirectMiddleware,
  legacyRedirectTarget,
};
