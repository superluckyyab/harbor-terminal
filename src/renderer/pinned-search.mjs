export const PINNED_SEARCH_LIMIT = 8;
export const PINNED_SEARCH_PALETTE = Object.freeze([
  Object.freeze({ color: '#ffce51', background: '#966500' }),
  Object.freeze({ color: '#ff856b', background: '#8a3522' }),
  Object.freeze({ color: '#7ee081', background: '#23682b' }),
  Object.freeze({ color: '#c49cff', background: '#57328f' }),
  Object.freeze({ color: '#ff8ec7', background: '#85295a' }),
  Object.freeze({ color: '#7eb2ff', background: '#244d8f' }),
  Object.freeze({ color: '#c7e856', background: '#5b6e14' }),
  Object.freeze({ color: '#ff6b81', background: '#801e2f' }),
]);

export function normalizePinnedSearchTerm(value, maxLength = 256) {
  if (typeof value !== 'string') return null;
  const term = value.trim();
  if (!term || term.length > maxLength || /[\x00-\x1f\x7f-\x9f]/.test(term)) return null;
  return term;
}

export function searchDecorationsForSwatch(swatch, baseDecorations = {}) {
  if (!swatch) return { ...baseDecorations };
  return {
    ...baseDecorations,
    matchBackground: swatch.background,
    matchBorder: swatch.color,
    matchOverviewRuler: swatch.color,
  };
}

export function createPinnedSearches({
  createAddon,
  onChange = () => {},
  maxTerms = PINNED_SEARCH_LIMIT,
  palette = PINNED_SEARCH_PALETTE,
} = {}) {
  if (typeof createAddon !== 'function') throw new Error('A passive search addon factory is required');
  const limit = Math.min(PINNED_SEARCH_LIMIT, Math.max(1, Math.floor(maxTerms)));
  const swatches = palette.slice(0, PINNED_SEARCH_LIMIT).map((entry) => (
    typeof entry === 'string'
      ? { color: entry, background: '#966500' }
      : { color: entry.color, background: entry.background }
  ));
  const terms = [];
  const addons = new Map();
  let target = null;
  let active = false;
  let activeQuery = '';
  let activeRegex = false;

  // Matching is case-insensitive, so "Foo" and "foo" are the same search.
  const find = (value) => terms.find((term) => term.value.toLowerCase() === value.toLowerCase());

  function disposeAddon(value) {
    const addon = addons.get(value);
    if (!addon) return;
    addons.delete(value);
    try { addon.dispose(); } catch { /* terminal may be gone */ }
  }

  function sync() {
    const activeTerm = active && !activeRegex
      ? find(activeQuery) : null;
    for (const value of [...addons.keys()]) {
      if (!active || !target || value === activeTerm?.value
          || !terms.some((term) => term.value === value)) {
        disposeAddon(value);
      }
    }
    if (active && target) {
      for (const term of terms) {
        if (term === activeTerm || addons.has(term.value)) continue;
        let addon;
        const reportCount = (count) => {
          if (addons.get(term.value) !== addon) return;
          addon.count = Number.isFinite(count) && count > 0 ? count : 0;
          onChange();
        };
        try {
          addon = createAddon(target, { ...term }, reportCount);
          if (!addon || typeof addon.dispose !== 'function') continue;
          addon.count = 0;
          addons.set(term.value, addon);
          addon.find?.();
        } catch { /* a disposed terminal cannot retain a pinned search */ }
      }
    }
    onChange();
  }

  function add(value) {
    const clean = normalizePinnedSearchTerm(value);
    if (!clean) return { ok: false, error: 'Enter a single-line search term (up to 256 characters).' };
    const existing = find(clean);
    if (existing) return { ok: true, added: false, term: { ...existing } };
    if (terms.length >= limit) {
      return { ok: false, error: `At most ${limit} search terms can be pinned.` };
    }
    const used = new Set(terms.map((term) => term.color));
    const swatch = swatches.find((candidate) => !used.has(candidate.color));
    if (!swatch) return { ok: false, error: 'No search colors are available.' };
    const term = { value: clean, color: swatch.color, background: swatch.background };
    terms.push(term);
    sync();
    return { ok: true, added: true, term: { ...term } };
  }

  function remove(value) {
    const index = terms.indexOf(find(value));
    if (index < 0) return false;
    terms.splice(index, 1);
    sync();
    return true;
  }

  return {
    add,
    remove,
    has(value) {
      const clean = normalizePinnedSearchTerm(value);
      return Boolean(clean && find(clean));
    },
    activate(nextTarget = target) {
      if (target !== nextTarget) for (const value of [...addons.keys()]) disposeAddon(value);
      active = true;
      target = nextTarget || null;
      sync();
    },
    deactivate() {
      active = false;
      target = null;
      sync();
    },
    setActiveQuery(query, regex = false) {
      const nextQuery = typeof query === 'string' ? query : '';
      const nextRegex = regex === true;
      if (activeQuery === nextQuery && activeRegex === nextRegex) return;
      activeQuery = nextQuery;
      activeRegex = nextRegex;
      sync();
    },
    swatchFor(query, regex = false) {
      if (regex) return null;
      const found = find(query);
      return found ? { color: found.color, background: found.background } : null;
    },
    get terms() { return terms.map((term) => ({ ...term })); },
    get addons() { return [...addons.values()]; },
    get hasHits() { return [...addons.values()].some((addon) => addon.count > 0); },
  };
}
