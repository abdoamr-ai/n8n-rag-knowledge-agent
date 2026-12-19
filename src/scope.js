// Search filtered by facts from the case.
//
// Only one office or one appointment path applies to a case, so searching every passage
// returns rules that are true somewhere else. The caller passes facts it has confirmed;
// exact rules (which office serves which country) are looked up as data, never searched,
// and the derived scope filters the passages. Untagged passages stay eligible for every
// filter, so general guidance is never hidden.

/** rules: { countries: { CODE: { office } } }. facts: { country, path }. */
export function scopeFromFacts(rules, facts = {}) {
  const country = facts.country ? String(facts.country).toUpperCase() : null;
  const office = country ? rules.countries?.[country]?.office ?? null : null;
  const warnings = [];
  if (country && !office) warnings.push(`No office rule for ${country}; searching all offices.`);
  return { office, path: facts.path ?? null, warnings };
}

/** passages: [{ key, tags: { office?, path? } }]. Keeps tagged matches and untagged passages. */
export function applyScope(passages, scope) {
  return passages.filter((p) => {
    const t = p.tags ?? {};
    if (scope.office && t.office && t.office !== scope.office) return false;
    if (scope.path && t.path && t.path !== scope.path) return false;
    return true;
  });
}
