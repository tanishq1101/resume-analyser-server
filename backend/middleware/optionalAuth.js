const jwt = require('jsonwebtoken');
const pool = require('../db/pool');

const SECRET_KEY = process.env.SECRET_KEY || 'super-secret-change-this-later';

/**
 * Best-effort auth middleware for public endpoints.
 * If token validation fails (or no token is provided), request proceeds as anonymous.
 */
async function optionalAuthenticate(req, _res, next) {
  req.user = null;

  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) return next();

  const token = authHeader.slice(7);
  let payload;
  try {
    payload = jwt.verify(token, SECRET_KEY);
  } catch (_err) {
    return next();
  }

  const userId = payload?.sub;
  if (!userId) return next();

  try {
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
    if (rows.length) req.user = rows[0];
  } catch (_err) {
    // Do not block analyzer execution on auth DB issues.
  }

  return next();
}

module.exports = optionalAuthenticate;
