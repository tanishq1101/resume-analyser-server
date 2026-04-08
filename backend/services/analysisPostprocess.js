/**
 * Post-processing: normalize raw LLM JSON into a validated analysis report.
 * Mirrors the Python analysis_postprocess.py service.
 */

const { BIAS_TAXONOMY, BIAS_TAXONOMY_SET } = require('./biasTaxonomy');

const SCHEMA_VERSION = '1.1.0';

const SEVERITY_WEIGHT = {
  high: 1,
  medium: 0.65,
  low: 0.35,
};

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'has', 'your', 'will', 'you',
  'our', 'are', 'not', 'but', 'all', 'can', 'any', 'job', 'role', 'team', 'work', 'years',
  'year', 'must', 'should', 'required', 'preferred', 'experience', 'skills', 'skill',
  'ability', 'candidate', 'about', 'their', 'they', 'what', 'when', 'where', 'who', 'why',
  'how', 'into', 'also', 'per', 'etc', 'than', 'then', 'them', 'such', 'using', 'use',
]);

// ── helpers ──────────────────────────────────────────────────────────────────

function clampIntScore(value, fallback = 50) {
  const v = Math.round(parseFloat(value));
  if (isNaN(v)) return fallback;
  return Math.max(0, Math.min(100, v));
}

function clamp01(value, fallback = 0.5) {
  const v = parseFloat(value);
  if (isNaN(v)) return fallback;
  return Math.max(0, Math.min(1, v));
}

function normalizeRewriteTone(tone) {
  const t = String(tone || '').trim().toLowerCase();
  if (t === 'conservative' || t === 'inclusive') return t;
  return 'neutral';
}

function normalizeWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function normalizeEvidenceForKey(text) {
  return normalizeWhitespace(String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ''));
}

function simpleHash(text) {
  let hash = 0;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) - hash) + s.charCodeAt(i);
    hash |= 0;
  }
  return `f_${Math.abs(hash)}`;
}

function dedupeStringArray(items, maxItems = 100) {
  const seen = new Set();
  const out = [];
  for (const raw of items || []) {
    if (typeof raw !== 'string') continue;
    const val = normalizeWhitespace(raw).slice(0, 200);
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
    if (out.length >= maxItems) break;
  }
  return out;
}

function nearestTaxonomyCategory(raw) {
  const s = (raw || '').trim();
  if (BIAS_TAXONOMY_SET.has(s)) return s;
  const sLower = s.toLowerCase();
  for (const cat of BIAS_TAXONOMY) {
    if (cat.toLowerCase() === sLower) return cat;
  }
  // simple similarity fallback
  let best = BIAS_TAXONOMY[0];
  let bestRatio = 0;
  for (const cat of BIAS_TAXONOMY) {
    const ratio = stringSimilarity(sLower, cat.toLowerCase());
    if (ratio > bestRatio) { bestRatio = ratio; best = cat; }
  }
  if (bestRatio < 0.35) return sLower.includes('culture') ? 'Cultural fit language' : best;
  return best;
}

// Dice-coefficient similarity (lightweight substitute for SequenceMatcher)
function stringSimilarity(a, b) {
  if (!a.length || !b.length) return 0;
  const aBigrams = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    aBigrams.set(bg, (aBigrams.get(bg) || 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    if (aBigrams.has(bg) && aBigrams.get(bg) > 0) {
      aBigrams.set(bg, aBigrams.get(bg) - 1);
      intersection++;
    }
  }
  return (2 * intersection) / (a.length + b.length - 2);
}

function normalizeSeverity(impact) {
  if (typeof impact !== 'string') return 'medium';
  const low = impact.trim().toLowerCase();
  if (['high', 'medium', 'low'].includes(low)) return low;
  if (['h', 'critical'].includes(low)) return 'high';
  if (['m', 'med', 'moderate'].includes(low)) return 'medium';
  if (['l', 'minimal'].includes(low)) return 'low';
  return 'medium';
}

function normalizeSource(src) {
  if (typeof src !== 'string') return 'job_description';
  const low = src.trim().toLowerCase();
  if (['resume', 'cv', 'candidate'].includes(low)) return 'resume';
  if (['job_description', 'jd', 'job', 'posting', 'job description'].includes(low)) return 'job_description';
  if (['both', 'either', 'combined'].includes(low)) return 'both';
  return 'job_description';
}

function riskFromFairness(f) {
  if (f >= 75) return 'low';
  if (f >= 50) return 'medium';
  return 'high';
}

function priorityLevelFromScore(score) {
  if (score >= 85) return 'critical';
  if (score >= 70) return 'high';
  if (score >= 50) return 'medium';
  return 'low';
}

function impactEstimateFromPriority(priority) {
  if (priority === 'critical') return 'High impact: likely to materially improve fairness outcomes.';
  if (priority === 'high') return 'Strong impact: meaningful improvement expected.';
  if (priority === 'medium') return 'Moderate impact: useful incremental improvement.';
  return 'Low impact: polish-level refinement.';
}

function computePriorityScore(finding) {
  const sev = SEVERITY_WEIGHT[finding.severity] || SEVERITY_WEIGHT.medium;
  const sourceBoost = finding.source === 'both' ? 5 : 0;
  const duplicateBoost = Math.min(5, (finding.duplicate_count || 1) - 1);
  return clampIntScore((sev * 70) + (finding.confidence * 25) + sourceBoost + duplicateBoost, 50);
}

function buildLocation(text, evidence) {
  if (!text || !evidence) return null;
  const hay = String(text);
  const needle = normalizeWhitespace(String(evidence));
  if (!needle) return null;

  const hayLower = hay.toLowerCase();
  let idx = hayLower.indexOf(needle.toLowerCase());
  let matchText = needle;

  if (idx === -1) {
    const words = needle.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
    for (let k = Math.min(6, words.length); k >= 2; k--) {
      for (let i = 0; i <= words.length - k; i++) {
        const phrase = words.slice(i, i + k).join(' ');
        const pIdx = hayLower.indexOf(phrase);
        if (pIdx !== -1) {
          idx = pIdx;
          matchText = phrase;
          break;
        }
      }
      if (idx !== -1) break;
    }
  }

  if (idx === -1) {
    const words = needle.toLowerCase().split(/\s+/).filter((w) => w.length > 4).sort((a, b) => b.length - a.length);
    for (const w of words) {
      const pIdx = hayLower.indexOf(w);
      if (pIdx !== -1) {
        idx = pIdx;
        matchText = w;
        break;
      }
    }
  }

  if (idx === -1) return null;

  const end = Math.min(hay.length, idx + matchText.length);
  const before = hay.slice(0, idx);
  const line = before.split('\n').length;
  const lastBreak = before.lastIndexOf('\n');
  const column = idx - (lastBreak === -1 ? -1 : lastBreak);

  const snippetStart = Math.max(0, idx - 80);
  const snippetEnd = Math.min(hay.length, end + 80);
  const snippet = normalizeWhitespace(hay.slice(snippetStart, snippetEnd));

  return { start: idx, end, line, column, snippet };
}

function buildEvidenceLocation(source, evidence, resumeText, jdText) {
  const resumeLoc = (source === 'resume' || source === 'both') ? buildLocation(resumeText, evidence) : null;
  const jdLoc = (source === 'job_description' || source === 'both') ? buildLocation(jdText, evidence) : null;
  return {
    resume: resumeLoc || undefined,
    job_description: jdLoc || undefined,
  };
}

function extractKeywordCandidates(text) {
  const counts = new Map();
  const matches = String(text || '').match(/[A-Za-z][A-Za-z0-9+.#/-]{1,}/g) || [];
  for (const m of matches) {
    const low = m.toLowerCase();
    if (low.length < 3 || STOP_WORDS.has(low)) continue;
    counts.set(low, (counts.get(low) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, 80)
    .map(([k]) => k);
}

function buildKeywordCoverage(safeRaw, resumeLower, jdLower) {
  const missing = dedupeStringArray(
    safeRaw.missing_skills_or_keywords || safeRaw.missing_keywords || [],
    120,
  );
  const required = dedupeStringArray(
    safeRaw.required_skills_or_keywords || safeRaw.required_keywords || [],
    120,
  );
  const matched = dedupeStringArray(
    safeRaw.matched_skills_or_keywords || safeRaw.matched_keywords || [],
    120,
  );
  const partial = dedupeStringArray(
    safeRaw.partial_skills_or_keywords || safeRaw.partial_keywords || [],
    120,
  );

  let req = required;
  let mat = matched;
  let miss = missing;
  let part = partial;

  if (!req.length) {
    req = dedupeStringArray([...missing, ...matched, ...partial], 120);
  }
  if (!req.length) {
    req = extractKeywordCandidates(jdLower).slice(0, 60);
  }

  if (!mat.length) {
    mat = req.filter((t) => resumeLower.includes(String(t).toLowerCase())).slice(0, 100);
  }

  if (!miss.length) {
    miss = req.filter((t) => !resumeLower.includes(String(t).toLowerCase())).slice(0, 100);
  }

  if (!part.length) {
    part = [];
    for (const term of req.slice(0, 100)) {
      if (mat.includes(term) || miss.includes(term)) continue;
      const words = String(term).toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      if (words.length >= 2 && words.some((w) => resumeLower.includes(w)) && jdLower.includes(term.toLowerCase())) {
        part.push(term);
      }
    }
  }

  req = dedupeStringArray([...req, ...mat, ...miss, ...part], 120);
  mat = dedupeStringArray(mat.filter((t) => req.some((r) => r.toLowerCase() === t.toLowerCase())), 120);
  miss = dedupeStringArray(miss.filter((t) => req.some((r) => r.toLowerCase() === t.toLowerCase())), 120);
  part = dedupeStringArray(part.filter((t) => req.some((r) => r.toLowerCase() === t.toLowerCase())), 120);

  const coverage = req.length ? clampIntScore((mat.length / req.length) * 100, 0) : 0;
  return {
    required: req,
    matched: mat,
    missing: miss,
    partial: part,
    coverage_pct: coverage,
  };
}

function deterministicMatchAdjustment(resumeLower, jdLower, coverage, modelMatch) {
  const base = clampIntScore(modelMatch, 50);

  let missingPenalty = 0;
  for (const term of coverage.missing.slice(0, 50)) {
    const t = term.trim().toLowerCase();
    if (t.length < 2) continue;
    if (jdLower.includes(t) && !resumeLower.includes(t)) missingPenalty += 2;
  }

  let partialPenalty = 0;
  for (const term of coverage.partial.slice(0, 30)) {
    const t = term.trim().toLowerCase();
    if (t.length < 2) continue;
    if (jdLower.includes(t) && !resumeLower.includes(t)) partialPenalty += 1;
  }

  const matchedBonus = Math.min(8, Math.round(coverage.matched.length / 6));
  const penalty = Math.min(40, missingPenalty + partialPenalty);
  const score = Math.max(0, Math.min(100, base - penalty + matchedBonus));

  return {
    score,
    base,
    penalties: {
      missing_terms_penalty: missingPenalty,
      partial_terms_penalty: partialPenalty,
      total_penalty_applied: penalty,
    },
    bonuses: {
      matched_terms_bonus: matchedBonus,
    },
  };
}

function buildCategoryBreakdown(findings) {
  const byCategory = new Map(BIAS_TAXONOMY.map((cat) => [cat, {
    category: cat,
    findings_count: 0,
    severity_distribution: { high: 0, medium: 0, low: 0 },
    avg_confidence: 0,
    risk_score: 0,
  }]));

  for (const f of findings) {
    const row = byCategory.get(f.category) || {
      category: f.category,
      findings_count: 0,
      severity_distribution: { high: 0, medium: 0, low: 0 },
      avg_confidence: 0,
      risk_score: 0,
    };
    row.findings_count += 1;
    row.severity_distribution[f.severity] += 1;
    row.avg_confidence += f.confidence;
    byCategory.set(f.category, row);
  }

  const rows = [...byCategory.values()].map((row) => {
    if (!row.findings_count) return row;
    const avgConfidence = row.avg_confidence / row.findings_count;
    const severityRaw =
      (row.severity_distribution.high * 1.0) +
      (row.severity_distribution.medium * 0.6) +
      (row.severity_distribution.low * 0.3);
    const severityNormalized = severityRaw / row.findings_count;
    const risk = clampIntScore(severityNormalized * avgConfidence * 100, 0);
    return {
      ...row,
      avg_confidence: Number(avgConfidence.toFixed(3)),
      risk_score: risk,
    };
  });

  return rows.sort((a, b) => b.risk_score - a.risk_score || a.category.localeCompare(b.category));
}

function buildScoringExplanation({
  fairness,
  rawFindingsCount,
  findings,
  keywordCoverage,
  matchDetails,
}) {
  const high = findings.filter((f) => f.severity === 'high').length;
  const medium = findings.filter((f) => f.severity === 'medium').length;
  const low = findings.filter((f) => f.severity === 'low').length;
  const avgConfidence = findings.length
    ? (findings.reduce((a, f) => a + f.confidence, 0) / findings.length)
    : 0.5;
  const dedupeSavings = Math.max(0, rawFindingsCount - findings.length);

  const drivers = [
    {
      metric: 'fairness',
      label: 'High-severity findings',
      effect: -(high * 8),
      detail: `${high} high-severity issue(s)`,
    },
    {
      metric: 'fairness',
      label: 'Medium/low-severity findings',
      effect: -((medium * 4) + (low * 1)),
      detail: `${medium} medium, ${low} low`,
    },
    {
      metric: 'fairness',
      label: 'Evidence confidence strength',
      effect: -Math.round(avgConfidence * 6),
      detail: `Average confidence ${(avgConfidence * 100).toFixed(0)}%`,
    },
    {
      metric: 'fairness',
      label: 'Deduped overlaps',
      effect: Math.min(6, dedupeSavings),
      detail: `${dedupeSavings} duplicate finding(s) merged`,
    },
    {
      metric: 'match',
      label: 'Missing keyword gap',
      effect: -matchDetails.penalties.total_penalty_applied,
      detail: `${keywordCoverage.missing.length} missing keyword(s)`,
    },
    {
      metric: 'match',
      label: 'Matched keyword coverage',
      effect: matchDetails.bonuses.matched_terms_bonus,
      detail: `${keywordCoverage.matched.length} matched keyword(s)`,
    },
  ];

  const topDrivers = [...drivers].sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect)).slice(0, 5);

  return {
    fairness_formula: 'model_fairness - severity_penalties - confidence_penalty + dedupe_credit',
    match_formula: 'model_match - missing/partial_keyword_penalties + matched_keyword_bonus',
    fairness_model_score: fairness,
    match_model_score: matchDetails.base,
    drivers,
    top_drivers: topDrivers,
  };
}

function buildEvidenceMap(findings) {
  const map = { resume: [], job_description: [] };
  for (const f of findings) {
    if (f.evidence_location?.resume) {
      map.resume.push({
        finding_id: f.finding_id,
        category: f.category,
        severity: f.severity,
        confidence: f.confidence,
        evidence: f.evidence,
        ...f.evidence_location.resume,
      });
    }
    if (f.evidence_location?.job_description) {
      map.job_description.push({
        finding_id: f.finding_id,
        category: f.category,
        severity: f.severity,
        confidence: f.confidence,
        evidence: f.evidence,
        ...f.evidence_location.job_description,
      });
    }
  }

  map.resume.sort((a, b) => a.line - b.line || a.column - b.column);
  map.job_description.sort((a, b) => a.line - b.line || a.column - b.column);

  return map;
}

function dedupeAndAnnotateFindings(rawFindings, resumeText, jdText) {
  const groups = new Map();
  const rawCount = rawFindings.length;

  for (const item of rawFindings) {
    if (typeof item !== 'object' || item === null) continue;

    const category = nearestTaxonomyCategory(String(item.category || ''));
    const evidence = normalizeWhitespace(String(item.evidence || item.match || '')).slice(0, 2000);
    if (!evidence) continue;

    const confidence = clamp01(item.confidence ?? item.confidence_score, 0.5);
    const severity = normalizeSeverity(item.severity || item.impact);
    const source = normalizeSource(item.source || item.source_document);
    let rewrite = normalizeWhitespace(String(item.suggested_rewrite || item.suggestion || item.recommendation || '')).slice(0, 4000);
    let rationale = normalizeWhitespace(String(item.rationale || item.explanation || '')).slice(0, 4000);
    if (!rationale) rationale = rewrite || 'Review phrasing for inclusive, job-relevant criteria.';
    if (!rewrite) rewrite = 'Replace with neutral, skills-focused language.';

    const evidenceKey = normalizeEvidenceForKey(evidence).slice(0, 140);
    const groupKey = `${source}|${category}|${evidenceKey}`;
    const existing = groups.get(groupKey);

    const baseFinding = {
      category,
      source,
      evidence,
      confidence,
      severity,
      suggested_rewrite: rewrite,
      rationale,
      duplicate_count: 1,
      group_key: groupKey,
    };

    if (!existing) {
      groups.set(groupKey, baseFinding);
      continue;
    }

    existing.duplicate_count += 1;
    const prevScore = (SEVERITY_WEIGHT[existing.severity] || 0.65) + existing.confidence;
    const nextScore = (SEVERITY_WEIGHT[severity] || 0.65) + confidence;
    if (nextScore > prevScore) {
      existing.evidence = baseFinding.evidence;
      existing.confidence = baseFinding.confidence;
      existing.severity = baseFinding.severity;
      existing.suggested_rewrite = baseFinding.suggested_rewrite;
      existing.rationale = baseFinding.rationale;
    }
  }

  const deduped = [...groups.values()].map((f) => {
    const findingId = simpleHash(`${f.group_key}|${f.evidence}`);
    const evidenceLocation = buildEvidenceLocation(f.source, f.evidence, resumeText, jdText);
    const priorityScore = computePriorityScore(f);
    const priorityLevel = priorityLevelFromScore(priorityScore);
    return {
      finding_id: findingId,
      ...f,
      priority_score: priorityScore,
      priority_level: priorityLevel,
      impact_estimate: impactEstimateFromPriority(priorityLevel),
      evidence_location: evidenceLocation,
    };
  });

  deduped.sort((a, b) => {
    const sevDelta = (SEVERITY_WEIGHT[b.severity] || 0) - (SEVERITY_WEIGHT[a.severity] || 0);
    if (sevDelta !== 0) return sevDelta;
    return b.confidence - a.confidence;
  });

  const groupedFindings = deduped.map((f) => ({
    group_key: f.group_key,
    category: f.category,
    source: f.source,
    summary: f.evidence.slice(0, 140),
    finding_ids: [f.finding_id],
    count: f.duplicate_count,
  }));

  return { findings: deduped, groupedFindings, rawCount };
}

function buildPrioritizedActions(findings) {
  const actions = [...findings]
    .sort((a, b) => b.priority_score - a.priority_score || b.confidence - a.confidence)
    .slice(0, 20)
    .map((f, idx) => ({
      rank: idx + 1,
      finding_id: f.finding_id,
      category: f.category,
      source: f.source,
      priority: f.priority_level,
      priority_score: f.priority_score,
      impact_estimate: f.impact_estimate,
      action: f.suggested_rewrite,
      rationale: f.rationale,
      confidence: f.confidence,
    }));
  return actions;
}

// ── Main export ───────────────────────────────────────────────────────────────

function rawDictToReport(raw, {
  modelName,
  piiRedacted,
  resumeText,
  jobDescriptionText,
  rewriteTone = 'neutral',
}) {
  const safeRaw = raw && typeof raw === 'object' ? raw : {};

  const taxVer = String(safeRaw.taxonomy_version || '').trim() || '1.0.0';
  const fairness = clampIntScore(safeRaw.fairness_score, 50);
  let matchScore = clampIntScore(safeRaw.match_score, 50);

  const rawFindingsKey = ['findings', 'bias_findings', 'biasFindings'].find((k) => Array.isArray(safeRaw[k]));
  const rawFindings = rawFindingsKey ? safeRaw[rawFindingsKey] : [];

  const resumeLower = String(resumeText || '').toLowerCase();
  const jdLower = String(jobDescriptionText || '').toLowerCase();

  const keywordCoverage = buildKeywordCoverage(safeRaw, resumeLower, jdLower);
  const matchDetails = deterministicMatchAdjustment(resumeLower, jdLower, keywordCoverage, matchScore);
  matchScore = matchDetails.score;

  const deduped = dedupeAndAnnotateFindings(rawFindings, resumeText, jobDescriptionText);
  const findings = deduped.findings;
  const groupedFindings = deduped.groupedFindings;

  const categoryBreakdown = buildCategoryBreakdown(findings);
  const prioritizedActions = buildPrioritizedActions(findings);
  const scoringExplanation = buildScoringExplanation({
    fairness,
    rawFindingsCount: deduped.rawCount,
    findings,
    keywordCoverage,
    matchDetails,
  });
  const evidenceMap = buildEvidenceMap(findings);

  const incRaw = safeRaw.inclusive_jd_summary;
  const inclusive = typeof incRaw === 'string' && incRaw.trim() ? incRaw.trim().slice(0, 8000) : null;

  let summary = String(safeRaw.executive_summary || safeRaw.summary || '').trim();
  if (!summary) {
    summary = `Fairness score ${fairness}/100 with ${findings.length} flagged pattern(s). Match score ${matchScore}/100.`;
  }

  return {
    schema_version: SCHEMA_VERSION,
    taxonomy_version: taxVer,
    fairness_score: fairness,
    match_score: matchScore,
    risk_level: riskFromFairness(fairness),
    executive_summary: summary.slice(0, 8000),
    findings,
    grouped_findings: groupedFindings,
    category_breakdown: categoryBreakdown,
    required_skills_or_keywords: keywordCoverage.required,
    matched_skills_or_keywords: keywordCoverage.matched,
    missing_skills_or_keywords: keywordCoverage.missing,
    partial_skills_or_keywords: keywordCoverage.partial,
    keyword_coverage: keywordCoverage,
    scoring_explanation: scoringExplanation,
    prioritized_actions: prioritizedActions,
    evidence_map: evidenceMap,
    inclusive_jd_summary: inclusive,
    metadata: {
      pii_redacted: piiRedacted,
      model: modelName,
      rewrite_tone: normalizeRewriteTone(rewriteTone),
    },
  };
}

module.exports = { rawDictToReport, SCHEMA_VERSION };
