const express  = require('express');
const bcrypt   = require('bcryptjs');
const jwt      = require('jsonwebtoken');
const https    = require('https');
const pool     = require('../db/pool');

const router = express.Router();

const SECRET_KEY              = process.env.SECRET_KEY             || 'super-secret';
const ALGORITHM               = 'HS256';
const ACCESS_EXPIRE_MIN       = parseInt(process.env.ACCESS_TOKEN_EXPIRE_MINUTES  || '30', 10);
const REFRESH_EXPIRE_DAYS     = parseInt(process.env.REFRESH_TOKEN_EXPIRE_DAYS   || '7',  10);
const GOOGLE_CLIENT_ID        = process.env.GOOGLE_CLIENT_ID;

// ── helpers ──────────────────────────────────────────────────────────────────

function createAccessToken(userId) {
  return jwt.sign({ sub: String(userId) }, SECRET_KEY, {
    algorithm: ALGORITHM,
    expiresIn: `${ACCESS_EXPIRE_MIN}m`,
  });
}

function createRefreshToken(userId) {
  return jwt.sign({ sub: String(userId) }, SECRET_KEY, {
    algorithm: ALGORITHM,
    expiresIn: `${REFRESH_EXPIRE_DAYS}d`,
  });
}

// ── POST /auth/signup ─────────────────────────────────────────────────────────
router.post('/signup', async (req, res, next) => {
  try {
    const { email, password, name, role, company } = req.body;
    if (!email || !password || !name) {
      return res.status(400).json({ detail: 'email, password, and name are required' });
    }

    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows.length) {
      return res.status(400).json({ detail: 'Email already registered' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (email, name, hashed_password, role, company)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, email, name, role, company`,
      [email, name, hashedPassword, role || 'candidate', company || null],
    );
    const user = rows[0];

    const accessToken  = createAccessToken(user.id);
    const refreshToken = createRefreshToken(user.id);
    const hashedRefresh = await bcrypt.hash(refreshToken, 10);
    await pool.query('UPDATE users SET refresh_token = $1 WHERE id = $2', [hashedRefresh, user.id]);

    return res.status(201).json({ access_token: accessToken, refresh_token: refreshToken, token_type: 'bearer' });
  } catch (err) {
    next(err);
  }
});

// ── POST /auth/login ──────────────────────────────────────────────────────────
router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ detail: 'email and password are required' });
    }

    const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    const user = rows[0];
    if (!user) {
      return res.status(401).json({ detail: 'Invalid email or password' });
    }

    const valid = await bcrypt.compare(password, user.hashed_password);
    if (!valid) {
      return res.status(401).json({ detail: 'Invalid email or password' });
    }

    const accessToken  = createAccessToken(user.id);
    const refreshToken = createRefreshToken(user.id);
    const hashedRefresh = await bcrypt.hash(refreshToken, 10);
    await pool.query('UPDATE users SET refresh_token = $1 WHERE id = $2', [hashedRefresh, user.id]);

    return res.json({ access_token: accessToken, refresh_token: refreshToken, token_type: 'bearer' });
  } catch (err) {
    next(err);
  }
});

// ── POST /auth/logout ─────────────────────────────────────────────────────────
const authenticate = require('../middleware/auth');

router.post('/logout', authenticate, async (req, res, next) => {
  try {
    await pool.query('UPDATE users SET refresh_token = NULL WHERE id = $1', [req.user.id]);
    return res.json({ message: 'Logged out successfully' });
  } catch (err) {
    next(err);
  }
});

// ── POST /auth/google  (ID-token flow) ───────────────────────────────────────
router.post('/google', async (req, res, next) => {
  try {
    const { credential } = req.body;
    if (!credential) {
      return res.status(400).json({ detail: 'credential is required' });
    }

    // Verify with Google's tokeninfo endpoint
    const infoUrl = `https://oauth2.googleapis.com/tokeninfo?id_token=${credential}`;
    const idinfo  = await new Promise((resolve, reject) => {
      https.get(infoUrl, (r) => {
        let data = '';
        r.on('data', (c) => (data += c));
        r.on('end', () => {
          if (r.statusCode !== 200) return reject(new Error('Invalid Google token'));
          try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        });
      }).on('error', reject);
    });

    if (GOOGLE_CLIENT_ID && idinfo.aud !== GOOGLE_CLIENT_ID) {
      return res.status(401).json({ detail: 'Invalid Google token audience' });
    }

    const email = idinfo.email;
    const name  = idinfo.name || email;
    if (!email) return res.status(401).json({ detail: 'Could not retrieve email from Google' });

    let { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    let user = rows[0];
    if (!user) {
      const inserted = await pool.query(
        `INSERT INTO users (email, name, hashed_password, role)
         VALUES ($1, $2, 'GOOGLE_AUTH', 'candidate') RETURNING *`,
        [email, name],
      );
      user = inserted.rows[0];
    }

    const accessToken  = createAccessToken(user.id);
    const refreshToken = createRefreshToken(user.id);
    const hashedRefresh = await bcrypt.hash(refreshToken, 10);
    await pool.query('UPDATE users SET refresh_token = $1 WHERE id = $2', [hashedRefresh, user.id]);

    return res.json({ access_token: accessToken, refresh_token: refreshToken, token_type: 'bearer' });
  } catch (err) {
    if (err.message === 'Invalid Google token') {
      return res.status(401).json({ detail: 'Invalid Google token' });
    }
    next(err);
  }
});

// ── POST /auth/google-token  (access-token flow from useGoogleLogin) ─────────
router.post('/google-token', async (req, res, next) => {
  try {
    const { access_token: googleAccessToken } = req.body;
    if (!googleAccessToken) {
      return res.status(400).json({ detail: 'access_token is required' });
    }

    const userinfo = await new Promise((resolve, reject) => {
      const options = {
        hostname: 'www.googleapis.com',
        path: '/oauth2/v3/userinfo',
        headers: { Authorization: `Bearer ${googleAccessToken}` },
      };
      https.get(options, (r) => {
        let data = '';
        r.on('data', (c) => (data += c));
        r.on('end', () => {
          if (r.statusCode !== 200) return reject(new Error('Invalid Google access token'));
          try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        });
      }).on('error', reject);
    });

    const email = userinfo.email;
    const name  = userinfo.name || email;
    if (!email) return res.status(401).json({ detail: 'Could not retrieve email from Google' });

    let { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    let user = rows[0];
    if (!user) {
      const inserted = await pool.query(
        `INSERT INTO users (email, name, hashed_password, role)
         VALUES ($1, $2, 'GOOGLE_AUTH', 'candidate') RETURNING *`,
        [email, name],
      );
      user = inserted.rows[0];
    }

    const accessToken  = createAccessToken(user.id);
    const refreshToken = createRefreshToken(user.id);
    const hashedRefresh = await bcrypt.hash(refreshToken, 10);
    await pool.query('UPDATE users SET refresh_token = $1 WHERE id = $2', [hashedRefresh, user.id]);

    return res.json({ access_token: accessToken, refresh_token: refreshToken, token_type: 'bearer' });
  } catch (err) {
    if (err.message === 'Invalid Google access token') {
      return res.status(401).json({ detail: 'Invalid Google access token' });
    }
    next(err);
  }
});

module.exports = router;
