require('dotenv').config();

const express = require('express');
const cors    = require('cors');

const authRoutes   = require('./routes/auth');
const userRoutes   = require('./routes/user');
const aiRoutes     = require('./routes/ai');
const resumeRoutes = require('./routes/resume');
const healthRoutes = require('./routes/health');

const app  = express();
const PORT = process.env.PORT || 8000;

// ── CORS ────────────────────────────────────────────────────────────────────
const allowedOrigins = new Set([
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]);

if (process.env.CORS_ORIGINS) {
  process.env.CORS_ORIGINS
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
    .forEach((origin) => allowedOrigins.add(origin));
}

const isResumeAnalyserVercelOrigin = (origin) => {
  return /^https:\/\/resume-analyser-client(?:-[a-z0-9-]+)?\.vercel\.app$/.test(origin);
};

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.has(origin)) return callback(null, true);
    if (isResumeAnalyserVercelOrigin(origin)) return callback(null, true);
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// ── Body parsing ─────────────────────────────────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ── Routes ───────────────────────────────────────────────────────────────────
app.use('/api/v1',         healthRoutes);
app.use('/api/v1/auth',    authRoutes);
app.use('/api/v1/users',   userRoutes);
app.use('/api/v1/ai',      aiRoutes);
app.use('/api/v1/resume',  resumeRoutes);

// ── Root ─────────────────────────────────────────────────────────────────────
app.get('/', (_req, res) => {
  res.json({ message: 'FairHire AI Bias Analyzer API', docs: '/api/v1/health' });
});

// ── 404 handler ───────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ detail: 'Not found' });
});

// ── Global error handler ─────────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error('[ERROR]', err);
  const status  = err.statusCode || err.status || 500;
  const message = err.message || 'Internal server error';
  res.status(status).json({ detail: message });
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✅  FairHire AI backend running on http://localhost:${PORT}`);
});
