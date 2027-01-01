// The stagnation directive (cycle #0113): the guard verdict must reach the
// mutation builder as well, otherwise the planned INNOVATE intent is silently
// downgraded to the category of the selected gene.
var { isStagnationDirectiveActive } = require('./selector');
var { isGenericProcessStrategy } = require('./genericStrategy');

function clamp01(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function nowTsMs() {
  return Date.now();
}

function uniqStrings(list) {
  const out = [];
  const seen = new Set();
  for (const x of Array.isArray(list) ? list : []) {
    const s = String(x || '').trim();
    if (!s) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function hasErrorishSignal(signals) {
  const list = Array.isArray(signals) ? signals.map(s => String(s || '')) : [];
  if (list.includes('issue_already_resolved') || list.includes('openclaw_self_healed')) return false;
  if (list.includes('log_error')) return true;
  if (list.some(s => s.startsWith('errsig:') || s.startsWith('errsig_norm:'))) return true;
  return false;
}

// Opportunity signals that indicate a chance to innovate (not just fix).
var OPPORTUNITY_SIGNALS = [
  'user_feature_request',
  'user_improvement_suggestion',
  'perf_bottleneck',
  'capability_gap',
  'stable_success_plateau',
  'external_opportunity',
  'issue_already_resolved',
  'openclaw_self_healed',
  'empty_cycle_loop_detected',
];

function hasOpportunitySignal(signals) {
  var list = Array.isArray(signals) ? signals.map(function (s) { return String(s || ''); }) : [];
  for (var i = 0; i < OPPORTUNITY_SIGNALS.length; i++) {
    var name = OPPORTUNITY_SIGNALS[i];
    if (list.includes(name)) return true;
    if (list.some(function (s) { return s.startsWith(name + ':'); })) return true;
  }
  return false;
}

// [Cycle #0126] The only non-actionable signal marker in use. A cycle
// that observed nothing must not be dressed up as an innovation
// opportunity: a signal producer reports what it observed, nothing else.
var NO_ACTIONABLE_SIGNAL_MARKERS = ['no_actionable_signals'];

// [Cycle #0151] The "nothing actionable" verdict is MARKER-based, not
// every()-based.
//
// The production pipeline never produces a signal array whose ONLY element is
// the marker: extractSignals() (src/gep/signals.js) pushes
// 'no_actionable_signals' when the log scan observed nothing, and the Hub
// task-claim path (src/evolve.js) then unshifts 'external_task' onto the very
// same array. The real cycle shape is therefore
//
//     ['external_task','no_actionable_signals']
//
// and the old every()-based test called that shape ACTIONABLE. The honest
// guard below therefore never fired in production, and the cycle was planned
// as an invented 'innovate' work item (target 'behavior:protocol').
//
// Semantics: the cycle observed nothing actionable when the marker is PRESENT
// and no signal in the set is itself actionable -- an error-ish signal
// (log_error / errsig:*) or an opportunity signal (OPPORTUNITY_SIGNALS) still
// wins, so a real defect or a real opportunity keeps the cycle in
// repair/innovate.
function hasNoActionableSignal(signals) {
  var list = Array.isArray(signals) ? signals.map(function (s) { return String(s || ''); }) : [];
  if (list.length === 0) return false;
  var hasMarker = list.some(function (s) {
    return NO_ACTIONABLE_SIGNAL_MARKERS.some(function (marker) {
      return s === marker || s.indexOf(marker + ':') === 0;
    });
  });
  if (!hasMarker) return false;
  // A real defect anywhere in the set still wins.
  if (hasErrorishSignal(list)) return false;
  // A real opportunity anywhere in the set still wins.
  if (hasOpportunitySignal(list)) return false;
  return true;
}

function mutationCategoryFromContext({ signals, driftEnabled, stagnationDirective }) {
  if (hasErrorishSignal(signals)) return 'repair';
  if (driftEnabled) return 'innovate';
  // The stagnation directive forces an innovate cycle.
  if (stagnationDirective) return 'innovate';
  // Auto-innovate: opportunity signals present and no errors
  if (hasOpportunitySignal(signals)) return 'innovate';
  // [Cycle #0126] Nothing actionable was observed: the honest category
  // is "optimize". Falling through to the strategy preset here would
  // invent an INNOVATE work item out of the absence of evidence.
  if (hasNoActionableSignal(signals)) return 'optimize';
  // Consult strategy preset: if the configured strategy favors innovation,
  // default to innovate instead of optimize when there is nothing specific to do.
  try {
    var strategy = require('./strategy').resolveStrategy();
    if (strategy && typeof strategy.innovate === 'number' && strategy.innovate >= 0.5) return 'innovate';
  } catch (_) {}
  return 'optimize';
}

// [Cycle #0126] Honest placeholders for a cycle that observed nothing.
// "behavior:protocol" and "escape local optimum" describe a work item
// that was never observed, so a signal-less cycle must not carry them.
var NO_ACTIONABLE_TARGET = 'none:no_actionable_signals';
var NO_ACTIONABLE_EFFECT =
  'no actionable signal observed: no code change is justified by the evidence, so record an honest no-op';

function expectedEffectFromCategory(category) {
  const c = String(category || '');
  if (c === 'repair') return 'reduce runtime errors, increase stability, and lower failure rate';
  if (c === 'optimize') return 'improve success rate and reduce repeated operational cost';
  if (c === 'innovate') return 'explore new strategy combinations to escape local optimum';
  return 'improve robustness and success probability';
}

function targetFromGene(selectedGene) {
  if (selectedGene && selectedGene.id) return `gene:${String(selectedGene.id)}`;
  return 'behavior:protocol';
}

function isHighRiskPersonality(p) {
  // Conservative definition: low rigor or high risk_tolerance is treated as high-risk personality.
  const rigor = p && Number.isFinite(Number(p.rigor)) ? Number(p.rigor) : null;
  const riskTol = p && Number.isFinite(Number(p.risk_tolerance)) ? Number(p.risk_tolerance) : null;
  if (rigor != null && rigor < 0.5) return true;
  if (riskTol != null && riskTol > 0.6) return true;
  return false;
}

function isHighRiskMutationAllowed(personalityState) {
  const rigor = personalityState && Number.isFinite(Number(personalityState.rigor)) ? Number(personalityState.rigor) : 0;
  const riskTol =
    personalityState && Number.isFinite(Number(personalityState.risk_tolerance))
      ? Number(personalityState.risk_tolerance)
      : 1;
  return rigor >= 0.6 && riskTol <= 0.5;
}

var GENE_CATEGORIES = ['repair', 'optimize', 'innovate'];

function geneCategoryOf(selectedGene) {
  const c = selectedGene && typeof selectedGene.category === 'string' ? String(selectedGene.category) : '';
  return GENE_CATEGORIES.indexOf(c) >= 0 ? c : null;
}

// Resolve the planned mutation category against the category of the gene it targets.
// Precedence: hard error signals (repair) > targeted gene category > context category.
// Every deviation from the context category is recorded in category_override so the
// ledger can be audited instead of silently pairing a category with a foreign gene.
function resolveMutationCategory({ contextCategory, geneCategory, stagnationDirective }) {
  if (!geneCategory) return { category: contextCategory, override: null };
  if (contextCategory === geneCategory) return { category: contextCategory, override: null };
  if (contextCategory === 'repair') {
    return {
      category: 'repair',
      override: {
        context_category: contextCategory,
        gene_category: geneCategory,
        applied_category: 'repair',
        reason: 'error_signals_take_precedence',
      },
    };
  }
  // The stagnation directive wins over the gene category: the protocol
  // demanded INNOVATE, so the mutation stays innovate and the deviation is
  // recorded instead of being silently downgraded to the gene category.
  if (contextCategory === 'innovate' && stagnationDirective) {
    return {
      category: 'innovate',
      override: {
        context_category: contextCategory,
        gene_category: geneCategory,
        applied_category: 'innovate',
        reason: 'stagnation_directive_intent',
      },
    };
  }
  return {
    category: geneCategory,
    override: {
      context_category: contextCategory,
      gene_category: geneCategory,
      applied_category: geneCategory,
      reason: 'gene_category_alignment',
    },
  };
}

function buildMutation({
  signals,
  selectedGene,
  driftEnabled,
  personalityState,
  allowHighRisk = false,
  target,
  expected_effect,
  stagnationVerdict,
} = {}) {
  const ts = nowTsMs();
  const stagnationDirective = isStagnationDirectiveActive(stagnationVerdict);
  const contextCategory = mutationCategoryFromContext({ signals, driftEnabled: !!driftEnabled, stagnationDirective });
  const geneCategory = geneCategoryOf(selectedGene);
  const resolvedCategory = resolveMutationCategory({ contextCategory, geneCategory, stagnationDirective });
  const category = resolvedCategory.category;
  const triggerSignals = uniqStrings(signals);

  // [Cycle #0126] A cycle that observed nothing must not be planned as an
  // invented work item: the generic target/effect are placeholders, so
  // use explicit honest ones when no gene was selected either.
  const noActionableSignal = hasNoActionableSignal(signals) && !selectedGene;
  // [Cycle #0149] The MATCHED path can carry the very same hole cycle #0126
  // closed for the NO-GENE-MATCHED path: a selected gene whose strategy is the
  // generic process boilerplate names no defect and no target file, so it is
  // not a work item either. Such a cycle must be planned as an honest no-op
  // instead of recording the placeholder target gene:<boilerplate> together
  // with a generic "improve success rate" effect.
  const boilerplateGene = !!(selectedGene && selectedGene.id && isGenericProcessStrategy(selectedGene.strategy));
  const honestNoWorkItem = noActionableSignal || boilerplateGene;
  // [Cycle #0150] An honest no-op carries NO gene alignment. A mutation that
  // plans NO work item cannot be aligned against a gene it does not touch: the
  // category_override would be a phantom innovate->optimize pairing and the
  // "align:mutation_category_*" trigger a synthetic marker instead of an
  // observed signal.
  //
  // The predicate is deliberately NARROW, so the auditing of a real work item
  // stays intact:
  //   * no gene at all + the no-actionable-signal marker, or
  //   * a gene that CARRYIES the generic process boilerplate strategy (an
  //     explicit strategy array).
  // A gene that merely omits the strategy field keeps its alignment: the
  // ledger cannot tell whether such a gene names a work item, so its category
  // pairing stays auditable.
  const boilerplateStrategyGene = !!(
    selectedGene &&
    selectedGene.id &&
    Array.isArray(selectedGene.strategy) &&
    isGenericProcessStrategy(selectedGene.strategy)
  );
  const alignmentFreeNoOp = noActionableSignal || boilerplateStrategyGene;
  const base = {
    type: 'Mutation',
    id: `mut_${ts}`,
    category,
    trigger_signals: triggerSignals,
    target: String(target || (honestNoWorkItem ? NO_ACTIONABLE_TARGET : targetFromGene(selectedGene))),
    expected_effect: String(
      expected_effect || (honestNoWorkItem ? NO_ACTIONABLE_EFFECT : expectedEffectFromCategory(category))
    ),
    risk_level: 'low',
  };

  // Record the deliberate category alignment so the evolution ledger stays auditable.
  // [Cycle #0150] An honest no-op has NO target gene, so there is no category
  // pairing to audit and no synthetic alignment marker to record.
  if (resolvedCategory.override && !alignmentFreeNoOp) {
    base.category_override = resolvedCategory.override;
    base.trigger_signals = uniqStrings([
      ...(base.trigger_signals || []),
      'align:mutation_category_' + String(resolvedCategory.override.reason),
    ]);
  }

  // Default risk assignment: innovate is medium; others low.
  if (category === 'innovate') base.risk_level = 'medium';

  // Optional high-risk escalation (rare, and guarded by strict safety constraints).
  if (allowHighRisk && category === 'innovate') {
    base.risk_level = 'high';
  }

  // Safety constraints (hard):
  // - forbid innovate + high-risk personality (downgrade innovation to optimize)
  // - forbid high-risk mutation unless personality satisfies constraints
  const highRiskPersonality = isHighRiskPersonality(personalityState || null);
  let safetyDowngraded = false;
  if (base.category === 'innovate' && highRiskPersonality) {
    base.category = 'optimize';
    base.expected_effect = 'safety downgrade: optimize under high-risk personality (avoid innovate+high-risk combo)';
    base.risk_level = 'low';
    base.trigger_signals = uniqStrings([...(base.trigger_signals || []), 'safety:avoid_innovate_with_high_risk_personality']);
    safetyDowngraded = true;
  }

  // Final consistency check: the planned mutation category must agree with the
  // category of the gene it targets. Any residual deviation (safety downgrade)
  // is recorded explicitly, never silently paired.
  // [Cycle #0150] Skipped for an honest no-op: it targets no gene, and this
  // block can only re-add an alignment marker for a gene it does not touch.
  if (geneCategory && base.category !== geneCategory && !alignmentFreeNoOp) {
    const priorReason = base.category_override ? String(base.category_override.reason) : null;
    // The stagnation directive already explains the deviation; do not relabel it
    // as a plain gene-category alignment.
    const directiveKept = priorReason === 'stagnation_directive_intent' && !safetyDowngraded;
    base.category_override = {
      context_category: contextCategory,
      gene_category: geneCategory,
      applied_category: base.category,
      reason: priorReason
        ? priorReason + (safetyDowngraded ? '+safety_downgrade' : '')
        : 'safety_downgrade',
    };
    if (!directiveKept) {
      base.trigger_signals = uniqStrings([
        ...(base.trigger_signals || []),
        'align:mutation_category_' + (safetyDowngraded ? 'safety_downgrade' : 'gene_category_alignment'),
      ]);
    }
  }

  if (base.risk_level === 'high' && !isHighRiskMutationAllowed(personalityState || null)) {
    // Downgrade rather than emit illegal high-risk mutation.
    base.risk_level = 'medium';
    base.trigger_signals = uniqStrings([...(base.trigger_signals || []), 'safety:downgrade_high_risk']);
  }

  return base;
}

function isValidMutation(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.type !== 'Mutation') return false;
  if (!obj.id || typeof obj.id !== 'string') return false;
  if (!obj.category || !['repair', 'optimize', 'innovate'].includes(String(obj.category))) return false;
  if (!Array.isArray(obj.trigger_signals)) return false;
  if (!obj.target || typeof obj.target !== 'string') return false;
  if (!obj.expected_effect || typeof obj.expected_effect !== 'string') return false;
  if (!obj.risk_level || !['low', 'medium', 'high'].includes(String(obj.risk_level))) return false;
  return true;
}

function normalizeMutation(obj) {
  const m = obj && typeof obj === 'object' ? obj : {};
  const out = {
    type: 'Mutation',
    id: typeof m.id === 'string' ? m.id : `mut_${nowTsMs()}`,
    category: ['repair', 'optimize', 'innovate'].includes(String(m.category)) ? String(m.category) : 'optimize',
    trigger_signals: uniqStrings(m.trigger_signals),
    target: typeof m.target === 'string' ? m.target : 'behavior:protocol',
    expected_effect: typeof m.expected_effect === 'string' ? m.expected_effect : expectedEffectFromCategory(m.category),
    risk_level: ['low', 'medium', 'high'].includes(String(m.risk_level)) ? String(m.risk_level) : 'low',
  };
  if (m.category_override && typeof m.category_override === 'object') {
    out.category_override = m.category_override;
  }
  return out;
}

module.exports = {
  clamp01,
  buildMutation,
  isValidMutation,
  normalizeMutation,
  isHighRiskMutationAllowed,
  isHighRiskPersonality,
  hasOpportunitySignal,
  hasNoActionableSignal,
  geneCategoryOf,
  resolveMutationCategory,
  mutationCategoryFromContext,
  NO_ACTIONABLE_TARGET,
  NO_ACTIONABLE_EFFECT,
};

