/**
 * AI Bias Analyzer routes — resume vs. JD workflow.
 * Mirrors the Python ai.py route file.
 *
 *  POST  /ai/analyze        — run analysis, persist to DB
 *  POST  /ai/feedback       — capture reviewer feedback (false positives/helpful)
 *  GET   /ai/history        — list past analysis runs
 *  GET   /ai/runs/:runId    — retrieve a stored report by ID
 *  GET   /ai/runs/:runId/compare — compare run vs baseline/previous run
 */

const express      = require('express');
const authenticate = require('../middleware/auth');
const optionalAuthenticate = require('../middleware/optionalAuth');
const pool         = require('../db/pool');
const { analyzeResumeVsJd, MODEL } = require('../services/groqAi');
const { rawDictToReport }          = require('../services/analysisPostprocess');

const router   = express.Router();
const RUN_TYPE = 'resume_jd_analysis';

const MAX_RESUME_CHARS = 50_000;
const MAX_JD_CHARS     = 20_000;
let feedbackTableEnsured = false;

// ── input validation ─────────────────────────────────────────────────────────
function validateInputs(resume, jd, res) {
  resume = (resume || '').trim();
  jd     = (jd     || '').trim();
  if (!resume) { res.status(400).json({ detail: 'Resume text cannot be empty' }); return false; }
  if (!jd)     { res.status(400).json({ detail: 'Job description text cannot be empty' }); return false; }
  if (resume.length > MAX_RESUME_CHARS) {
    res.status(413).json({ detail: `Resume exceeds maximum length of ${MAX_RESUME_CHARS} characters` });
    return false;
  }
  if (jd.length > MAX_JD_CHARS) {
    res.status(413).json({ detail: `Job description exceeds maximum length of ${MAX_JD_CHARS} characters` });
    return false;
  }
  return true;
}

function normalizeRewriteTone(tone) {
  const t = String(tone || '').trim().toLowerCase();
  if (t === 'conservative' || t === 'inclusive') return t;
  return 'neutral';
}

function normalizeEvidenceKey(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}

function findingFingerprint(category, source, evidence) {
  return `${String(category || '').trim()}|${String(source || '').trim()}|${normalizeEvidenceKey(evidence).slice(0, 220)}`;
}

function parseStoredReport(row) {
  if (!row || !row.report_json) return null;
  if (typeof row.report_json === 'string') {
    try {
      return JSON.parse(row.report_json);
    } catch (_err) {
      return null;
    }
  }
  if (typeof row.report_json === 'object') return row.report_json;
  return null;
}

async function ensureFeedbackTable() {
  if (feedbackTableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS analysis_feedback (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NULL,
      run_id BIGINT NULL,
      finding_id TEXT NULL,
      finding_fingerprint TEXT NOT NULL,
      finding_category TEXT NULL,
      source_document TEXT NULL,
      evidence TEXT NULL,
      feedback_type TEXT NOT NULL DEFAULT 'false_positive',
      note TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  feedbackTableEnsured = true;
}

async function fetchFeedbackHints(userId) {
  if (!userId) return [];
  try {
    await ensureFeedbackTable();
    const { rows } = await pool.query(
      `SELECT finding_category AS category,
              source_document AS source,
              evidence
       FROM analysis_feedback
       WHERE user_id = $1
         AND feedback_type = 'false_positive'
       ORDER BY created_at DESC
       LIMIT 20`,
      [userId],
    );
    return rows || [];
  } catch (_err) {
    // Feedback hints are additive; never block analysis if unavailable.
    return [];
  }
}

function getCategoryCounts(report) {
  const out = new Map();
  const findings = Array.isArray(report?.findings) ? report.findings : [];
  for (const f of findings) {
    const cat = String(f.category || 'Uncategorized');
    out.set(cat, (out.get(cat) || 0) + 1);
  }
  return out;
}

function toKeywordSet(items) {
  const set = new Set();
  for (const it of Array.isArray(items) ? items : []) {
    if (typeof it !== 'string') continue;
    const key = it.trim().toLowerCase();
    if (key) set.add(key);
  }
  return set;
}

function findingSummary(f) {
  return {
    finding_id: f.finding_id || null,
    category: f.category,
    source: f.source,
    severity: f.severity,
    confidence: f.confidence,
    evidence: String(f.evidence || '').slice(0, 220),
  };
}

function buildRunComparison(targetRunId, targetReport, baselineRunId, baselineReport) {
  if (!baselineReport) {
    return {
      run_id: targetRunId,
      baseline_run_id: null,
      has_baseline: false,
      deltas: null,
      category_delta: [],
      new_findings: [],
      resolved_findings: [],
      keyword_delta: null,
      summary: 'No baseline run available for comparison yet.',
    };
  }

  const targetFindings = Array.isArray(targetReport.findings) ? targetReport.findings : [];
  const baselineFindings = Array.isArray(baselineReport.findings) ? baselineReport.findings : [];

  const targetKeys = new Map(targetFindings.map((f) => [findingFingerprint(f.category, f.source, f.evidence), f]));
  const baseKeys = new Map(baselineFindings.map((f) => [findingFingerprint(f.category, f.source, f.evidence), f]));

  const newFindings = [];
  for (const [k, f] of targetKeys.entries()) {
    if (!baseKeys.has(k)) newFindings.push(findingSummary(f));
  }
  const resolvedFindings = [];
  for (const [k, f] of baseKeys.entries()) {
    if (!targetKeys.has(k)) resolvedFindings.push(findingSummary(f));
  }

  const targetCats = getCategoryCounts(targetReport);
  const baseCats = getCategoryCounts(baselineReport);
  const allCats = new Set([...targetCats.keys(), ...baseCats.keys()]);
  const categoryDelta = [...allCats].map((cat) => {
    const before = baseCats.get(cat) || 0;
    const after = targetCats.get(cat) || 0;
    return { category: cat, before, after, delta: after - before };
  }).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.category.localeCompare(b.category));

  const targetCoverage = targetReport?.keyword_coverage || {};
  const baselineCoverage = baselineReport?.keyword_coverage || {};
  const targetMatched = toKeywordSet(targetCoverage.matched || targetReport?.matched_skills_or_keywords || []);
  const baseMatched = toKeywordSet(baselineCoverage.matched || baselineReport?.matched_skills_or_keywords || []);
  const targetMissing = toKeywordSet(targetCoverage.missing || targetReport?.missing_skills_or_keywords || []);
  const baseMissing = toKeywordSet(baselineCoverage.missing || baselineReport?.missing_skills_or_keywords || []);

  const newlyMatched = [...targetMatched].filter((k) => !baseMatched.has(k));
  const newlyMissing = [...targetMissing].filter((k) => !baseMissing.has(k));
  const noLongerMissing = [...baseMissing].filter((k) => !targetMissing.has(k));

  const fairnessDelta = (targetReport?.fairness_score ?? 0) - (baselineReport?.fairness_score ?? 0);
  const matchDelta = (targetReport?.match_score ?? 0) - (baselineReport?.match_score ?? 0);
  const findingsDelta = targetFindings.length - baselineFindings.length;

  const summaryParts = [];
  summaryParts.push(`Fairness ${fairnessDelta >= 0 ? 'improved' : 'decreased'} by ${Math.abs(fairnessDelta)} point(s).`);
  summaryParts.push(`Match ${matchDelta >= 0 ? 'improved' : 'decreased'} by ${Math.abs(matchDelta)} point(s).`);
  if (findingsDelta <= 0) {
    summaryParts.push(`${Math.abs(findingsDelta)} fewer finding(s) than baseline.`);
  } else {
    summaryParts.push(`${findingsDelta} more finding(s) than baseline.`);
  }

  return {
    run_id: targetRunId,
    baseline_run_id: baselineRunId,
    has_baseline: true,
    deltas: {
      fairness_score: fairnessDelta,
      match_score: matchDelta,
      findings_count: findingsDelta,
      high_severity_count: targetFindings.filter((f) => f.severity === 'high').length - baselineFindings.filter((f) => f.severity === 'high').length,
      medium_severity_count: targetFindings.filter((f) => f.severity === 'medium').length - baselineFindings.filter((f) => f.severity === 'medium').length,
      low_severity_count: targetFindings.filter((f) => f.severity === 'low').length - baselineFindings.filter((f) => f.severity === 'low').length,
    },
    category_delta: categoryDelta,
    new_findings: newFindings.slice(0, 25),
    resolved_findings: resolvedFindings.slice(0, 25),
    keyword_delta: {
      matched_delta: targetMatched.size - baseMatched.size,
      missing_delta: targetMissing.size - baseMissing.size,
      coverage_pct_delta: (targetCoverage.coverage_pct || 0) - (baselineCoverage.coverage_pct || 0),
      newly_matched: newlyMatched.slice(0, 25),
      newly_missing: newlyMissing.slice(0, 25),
      no_longer_missing: noLongerMissing.slice(0, 25),
    },
    summary: summaryParts.join(' '),
  };
}

// ── persist helper ────────────────────────────────────────────────────────────
async function persistAnalysis(userId, report, redacted) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: [run] } = await client.query(
      `INSERT INTO analysis_runs
         (user_id, run_type, taxonomy_version, overall_score, match_score, risk_level, executive_summary, pii_redacted, report_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        userId,
        RUN_TYPE,
        report.taxonomy_version,
        report.fairness_score,
        report.match_score,
        report.risk_level,
        report.executive_summary,
        redacted,
        report,
      ],
    );

    for (const f of report.findings) {
      await client.query(
        `INSERT INTO findings
           (run_id, category, source_document, match_text, suggestion, rationale, impact, confidence_score)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          run.id,
          f.category,
          f.source,
          f.evidence,
          f.suggested_rewrite,
          f.rationale,
          f.severity ? f.severity.charAt(0).toUpperCase() + f.severity.slice(1) : 'Medium',
          f.confidence,
        ],
      );
    }

    await client.query('COMMIT');
    return { runId: run.id, warning: null };
  } catch (err) {
    await client.query('ROLLBACK');
    return { runId: null, warning: `Analysis completed but could not be saved: ${err.message}` };
  } finally {
    client.release();
  }
}

// ── POST /ai/analyze ─────────────────────────────────────────────────────────
router.post('/analyze', optionalAuthenticate, async (req, res, next) => {
  try {
    const {
      resume_text,
      job_description_text,
      redact_pii = true,
      rewrite_tone = 'neutral',
    } = req.body;

    if (!validateInputs(resume_text, job_description_text, res)) return;

    const normalizedTone = normalizeRewriteTone(rewrite_tone);
    const feedbackHints = await fetchFeedbackHints(req.user?.id || null);

    let raw;
    try {
      raw = await analyzeResumeVsJd(resume_text, job_description_text, {
        anonymizeResume: redact_pii,
        rewriteTone: normalizedTone,
        feedbackHints,
      });
    } catch (err) {
      if (err.message.startsWith('AI analysis failed')) {
        return res.status(422).json({ detail: err.message });
      }
      return res.status(502).json({ detail: `AI provider error: ${err.message}` });
    }

    const report = rawDictToReport(raw, {
      modelName:          MODEL,
      piiRedacted:        redact_pii,
      resumeText:         resume_text,
      jobDescriptionText: job_description_text,
      rewriteTone:        normalizedTone,
    });

    let runId = null;
    let warning = null;
    if (req.user?.id) {
      const persisted = await persistAnalysis(req.user.id, report, redact_pii);
      runId = persisted.runId;
      warning = persisted.warning;
    }

    return res.json({
      status:              'success',
      report,
      run_id:              runId,
      persisted:           runId !== null,
      persistence_warning: warning,
    });
  } catch (err) {
    next(err);
  }
});

// ── POST /ai/feedback ────────────────────────────────────────────────────────
router.post('/feedback', authenticate, async (req, res, next) => {
  try {
    const {
      run_id = null,
      finding_id = null,
      category = '',
      source = '',
      evidence = '',
      note = '',
      feedback_type = 'false_positive',
    } = req.body || {};

    const normalizedType = String(feedback_type || '').trim().toLowerCase();
    if (!['false_positive', 'helpful'].includes(normalizedType)) {
      return res.status(400).json({ detail: 'feedback_type must be false_positive or helpful' });
    }

    const categoryText = String(category || '').trim().slice(0, 120);
    const sourceText = String(source || '').trim().slice(0, 40);
    const evidenceText = String(evidence || '').trim().slice(0, 2000);
    if (!evidenceText) return res.status(400).json({ detail: 'evidence is required' });

    const parsedRunId = run_id == null ? null : parseInt(run_id, 10);
    if (run_id != null && isNaN(parsedRunId)) {
      return res.status(400).json({ detail: 'run_id must be numeric when provided' });
    }

    await ensureFeedbackTable();
    const fingerprint = findingFingerprint(categoryText, sourceText, evidenceText);

    await pool.query(
      `INSERT INTO analysis_feedback
         (user_id, run_id, finding_id, finding_fingerprint, finding_category, source_document, evidence, feedback_type, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        req.user.id,
        parsedRunId,
        finding_id ? String(finding_id).slice(0, 64) : null,
        fingerprint,
        categoryText || null,
        sourceText || null,
        evidenceText,
        normalizedType,
        note ? String(note).slice(0, 2000) : null,
      ],
    );

    return res.json({ status: 'success' });
  } catch (err) {
    next(err);
  }
});

// ── GET /ai/history ───────────────────────────────────────────────────────────
router.get('/history', authenticate, async (req, res, next) => {
  try {
    let limit = parseInt(req.query.limit || '50', 10);
    limit = Math.max(1, Math.min(100, limit));

    const { rows } = await pool.query(
      `SELECT ar.id, ar.run_type, ar.overall_score, ar.match_score, ar.risk_level,
              ar.executive_summary, ar.taxonomy_version, ar.created_at,
              COUNT(f.id)::int AS findings_count
       FROM   analysis_runs ar
       LEFT   JOIN findings f ON f.run_id = ar.id
       WHERE  ar.user_id  = $1
         AND  ar.run_type = $2
       GROUP  BY ar.id
       ORDER  BY ar.created_at DESC
       LIMIT  $3`,
      [req.user.id, RUN_TYPE, limit],
    );

    const runs = rows.map((r) => ({
      id:                r.id,
      run_type:          r.run_type,
      fairness_score:    r.overall_score,
      match_score:       r.match_score,
      risk_level:        r.risk_level,
      executive_summary: (r.executive_summary || '').slice(0, 500) || null,
      taxonomy_version:  r.taxonomy_version,
      created_at:        r.created_at ? r.created_at.toISOString() : '',
      findings_count:    r.findings_count,
    }));

    return res.json({ runs });
  } catch (err) {
    next(err);
  }
});

// ── GET /ai/runs/:runId ──────────────────────────────────────────────────────
router.get('/runs/:runId', authenticate, async (req, res, next) => {
  try {
    const runId = parseInt(req.params.runId, 10);
    if (isNaN(runId)) return res.status(400).json({ detail: 'Invalid run ID' });

    const { rows } = await pool.query(
      'SELECT report_json FROM analysis_runs WHERE id = $1 AND user_id = $2',
      [runId, req.user.id],
    );
    const row = rows[0];
    if (!row || !row.report_json) {
      return res.status(404).json({ detail: 'Analysis run not found' });
    }

    const data = parseStoredReport(row);
    if (!data) return res.status(500).json({ detail: 'Stored report is invalid: unsupported format' });

    return res.json(data);
  } catch (err) {
    next(err);
  }
});

// ── GET /ai/runs/:runId/compare ──────────────────────────────────────────────
router.get('/runs/:runId/compare', authenticate, async (req, res, next) => {
  try {
    const runId = parseInt(req.params.runId, 10);
    if (isNaN(runId)) return res.status(400).json({ detail: 'Invalid run ID' });

    const baselineRunId = req.query.baseline_run_id != null
      ? parseInt(String(req.query.baseline_run_id), 10)
      : null;
    if (req.query.baseline_run_id != null && isNaN(baselineRunId)) {
      return res.status(400).json({ detail: 'Invalid baseline_run_id' });
    }

    const { rows: targetRows } = await pool.query(
      `SELECT id, created_at, report_json
       FROM analysis_runs
       WHERE id = $1 AND user_id = $2`,
      [runId, req.user.id],
    );
    const targetRow = targetRows[0];
    if (!targetRow) return res.status(404).json({ detail: 'Analysis run not found' });
    const targetReport = parseStoredReport(targetRow);
    if (!targetReport) return res.status(500).json({ detail: 'Target report is invalid' });

    let baselineRow = null;
    if (baselineRunId != null) {
      const { rows } = await pool.query(
        `SELECT id, created_at, report_json
         FROM analysis_runs
         WHERE id = $1 AND user_id = $2`,
        [baselineRunId, req.user.id],
      );
      baselineRow = rows[0] || null;
    } else {
      const { rows } = await pool.query(
        `SELECT id, created_at, report_json
         FROM analysis_runs
         WHERE user_id = $1
           AND run_type = $2
           AND created_at < $3
         ORDER BY created_at DESC
         LIMIT 1`,
        [req.user.id, RUN_TYPE, targetRow.created_at],
      );
      baselineRow = rows[0] || null;
    }

    const baselineReport = baselineRow ? parseStoredReport(baselineRow) : null;
    const comparison = buildRunComparison(
      targetRow.id,
      targetReport,
      baselineRow ? baselineRow.id : null,
      baselineReport,
    );

    return res.json(comparison);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
