/**
 * Cycle #0127 / #0149 -- is a matched gene's strategy a real work item?
 *
 * Every gene_auto_* gene carries the same 6-step PROCESS boilerplate
 * ("Extract structured signals from logs and user instructions", "Select an
 * existing Gene by signals match (no improvisation)", ...). That boilerplate
 * names no defect and no target file, so a cycle whose selector matched such
 * a gene still has no selected work item -- the same hole cycle #0126 closed
 * for the NO-GENE-MATCHED path, on the MATCHED path.
 *
 * Cycle #0127 taught the PROMPT about this detector. Cycle #0149 moved it
 * into its own module so that the PROMPT and the MUTATION BUILDER share ONE
 * verdict instead of two drifting copies: a boilerplate gene names no work
 * item, so a cycle that matched one must be planned as an honest no-op
 * instead of recording the placeholder target gene:<boilerplate> plus a
 * generic "improve success rate" effect.
 *
 * The detection logic is unchanged. It is proven by
 * test/hubMatchActionability.test.js and validation/validate-hub-match-actionability.js.
 */
const GENERIC_PROCESS_STRATEGY_STEPS = new Set([
  'extract structured signals from logs and user instructions',
  'select an existing gene by signals match (no improvisation)',
  'estimate blast radius (files, lines) before editing',
  'estimate blast radius (files, lines) before editing and record it',
  'apply smallest reversible patch',
  'validate using declared validation steps; rollback on failure',
  'solidify knowledge: append evolutionevent, update gene/capsule store',
]);

const GENERIC_PROCESS_STRATEGY_MARKERS = [
  'extract structured signals from logs',
  'select an existing gene by signals match',
  'estimate blast radius',
  'apply smallest reversible patch',
  'validate using declared validation steps',
  'solidify knowledge: append evolutionevent',
];

function normalizeStrategyStep(step) {
  return String(step === null || step === undefined ? '' : step)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.;,]+$/, '')
    .trim();
}

/**
 * True when the strategy names no real work item: no strategy at all, or the
 * canonical generic process boilerplate. A strategy that names a concrete
 * defect, target or step sequence is NOT boilerplate and stays untouched.
 */
function isGenericProcessStrategy(strategy) {
  if (!Array.isArray(strategy)) return true;
  const steps = strategy
    .map(function (step) {
      if (typeof step === 'string') return step;
      if (step && typeof step === 'object') return JSON.stringify(step);
      return '';
    })
    .filter(function (step) { return step.trim().length > 0; });
  if (steps.length === 0) return true;
  const normalized = steps.map(normalizeStrategyStep);
  if (normalized.every(function (step) { return GENERIC_PROCESS_STRATEGY_STEPS.has(step); })) return true;
  let markerHits = 0;
  for (const step of normalized) {
    if (GENERIC_PROCESS_STRATEGY_MARKERS.some(function (marker) { return step.includes(marker); })) markerHits += 1;
  }
  return markerHits >= Math.max(2, Math.ceil(normalized.length / 2));
}

module.exports = {
  GENERIC_PROCESS_STRATEGY_STEPS,
  GENERIC_PROCESS_STRATEGY_MARKERS,
  normalizeStrategyStep,
  isGenericProcessStrategy,
};
