/**
 * Groq-backed analyzer for resume vs. job description.
 * Mirrors the Python groq_ai.py service.
 */

const Groq = require('groq-sdk');
const { BIAS_TAXONOMY_VERSION, TAXONOMY_PROMPT_BLOCK } = require('./biasTaxonomy');

const MODEL = 'llama-3.3-70b-versatile';

// ── PII redaction ─────────────────────────────────────────────────────────────
const PII_PATTERNS = [
  [/\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g, '[EMAIL]'],
  [/\b(\+?\d[\d\s\-.()\u200b]{7,14}\d)\b/g, '[PHONE]'],
  [/linkedin\.com\/in\/[\w\-]+/gi, '[LINKEDIN]'],
  [/github\.com\/[\w\-]+/gi, '[GITHUB]'],
  [/\b(19[5-9]\d|200[0-5])\b/g, '[BIRTH_YEAR]'],
  [/\b\d{1,5}\s+\w+\s+(Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr)\b/gi, '[ADDRESS]'],
];

function redactPii(text) {
  for (const [pattern, placeholder] of PII_PATTERNS) {
    text = text.replace(pattern, placeholder);
  }
  return text;
}

// ── JSON extraction ──────────────────────────────────────────────────────────
function parseAiJson(raw) {
  // try direct parse
  try { return JSON.parse(raw.trim()); } catch (_) {}

  // strip code fences
  const stripped = raw
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  try { return JSON.parse(stripped); } catch (_) {}

  // find first { ... }
  const start = raw.indexOf('{');
  const end   = raw.lastIndexOf('}');
  if (start !== -1 && end !== -1) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch (_) {}
  }

  throw new Error('Could not parse JSON from AI response');
}

// ── Groq call ─────────────────────────────────────────────────────────────────
async function callGroqJson(systemPrompt, userPrompt, maxRetries = 3) {
  if (!process.env.GROQ_API_KEY) {
    throw new Error('GROQ_API_KEY is not set in environment');
  }
  const client = new Groq({ apiKey: process.env.GROQ_API_KEY });

  let lastErr;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const chat = await client.chat.completions.create({
        model: MODEL,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user',   content: userPrompt   },
        ],
        temperature: 0.2,
        max_tokens: 4096,
      });
      const content = chat.choices[0]?.message?.content;
      if (!content) throw new Error('Empty response from AI provider');
      return parseAiJson(content);
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
  }
  throw new Error(`AI analysis failed after ${maxRetries} attempts: ${lastErr?.message}`);
}

// ── Public API ────────────────────────────────────────────────────────────────
function normalizeRewriteTone(tone) {
  const t = String(tone || '').trim().toLowerCase();
  if (t === 'conservative' || t === 'inclusive') return t;
  return 'neutral';
}

function buildFeedbackHintBlock(feedbackHints) {
  if (!Array.isArray(feedbackHints) || !feedbackHints.length) return '';
  const lines = feedbackHints
    .filter((x) => x && typeof x === 'object')
    .slice(0, 20)
    .map((x, i) => {
      const cat = String(x.category || 'Unknown').slice(0, 80);
      const src = String(x.source || 'unknown').slice(0, 32);
      const ev  = String(x.evidence || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      return `${i + 1}. [${src}] ${cat}: "${ev}"`;
    })
    .filter(Boolean);
  if (!lines.length) return '';
  return `\nHistorical false-positive feedback from this user (avoid repeating these weak patterns unless evidence is explicit and strong):\n${lines.join('\n')}\n`;
}

// ── Public API ────────────────────────────────────────────────────────────────
async function analyzeResumeVsJd(resumeText, jdText, options = {}) {
  const {
    anonymizeResume = true,
    rewriteTone = 'neutral',
    feedbackHints = [],
  } = options || {};

  const tone = normalizeRewriteTone(rewriteTone);
  const resumeForModel = anonymizeResume ? redactPii(resumeText) : resumeText;
  const feedbackHintBlock = buildFeedbackHintBlock(feedbackHints);

  const systemPrompt = `You are an expert hiring-fairness auditor and recruiter assistant.
Compare the RESUME to the JOB DESCRIPTION. Flag biased or exclusionary language and patterns in EITHER document.
Also estimate how well the resume matches the JD (skills and requirements), and list important JD keywords absent from the resume.

Use ONLY these bias categories (taxonomy v${BIAS_TAXONOMY_VERSION}):
${TAXONOMY_PROMPT_BLOCK}

Rules:
- evidence MUST be an exact quote copied from the resume or job description text (short phrase or sentence).
- source must be "resume", "job_description", or "both".
- severity must be exactly "high", "medium", or "low" (lowercase).
- rewrite style tone must follow this setting: "${tone}".
  - conservative: minimal edits preserving original wording as much as possible.
  - neutral: balanced professional rewrite.
  - inclusive: actively inclusive and welcoming rewrite.
- fairness_score: integer 0-100 where HIGHER means fairer / less problematic overall for hiring equity.
- match_score: integer 0-100 where HIGHER means stronger resume fit to the stated JD requirements.
- Be conservative: if unsure, lower confidence and severity.
${feedbackHintBlock}

Return ONLY valid JSON with this EXACT structure:
{
  "taxonomy_version": "${BIAS_TAXONOMY_VERSION}",
  "fairness_score": <int 0-100>,
  "match_score": <int 0-100>,
  "executive_summary": "<2-4 sentences>",
  "findings": [
    {
      "category": "<one taxonomy category>",
      "source": "<resume|job_description|both>",
      "evidence": "<exact quote>",
      "confidence": <float 0-1>,
      "severity": "<high|medium|low>",
      "suggested_rewrite": "<specific inclusive replacement or guideline>",
      "rationale": "<one sentence why this matters for fair hiring>"
    }
  ],
  "required_skills_or_keywords": ["<important JD term>", "..."],
  "matched_skills_or_keywords": ["<term present in both JD and resume>", "..."],
  "partial_skills_or_keywords": ["<term partially covered by resume>", "..."],
  "missing_skills_or_keywords": ["<JD term missing from resume>", "..."],
  "inclusive_jd_summary": "<optional short inclusive rewrite summary of the JD role; or null if not applicable>"
}`;

  const userPrompt = `JOB DESCRIPTION:\n---\n${jdText}\n---\n\nRESUME:\n---\n${resumeForModel}\n---\n\nAnalyze for bias/fairness and resume-JD fit. Use rewrite tone "${tone}". Respond with JSON only.`;

  return callGroqJson(systemPrompt, userPrompt);
}

module.exports = { analyzeResumeVsJd, MODEL };
