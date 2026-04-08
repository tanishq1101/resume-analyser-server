const jwt = require('jsonwebtoken');
const pool = require('../db/pool');

const SECRET_KEY = process.env.SECRET_KEY || 'super-secret-change-this-later';

/**
 * Express middleware that validates the Bearer JWT token and attaches
 * `req.user` (the full user row from PostgreSQL) before passing to the handler.
 */
async function authenticate(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ detail: 'Could not validate credentials' });
  }

  const token = authHeader.slice(7);
  let payload;
  try {
    payload = jwt.verify(token, SECRET_KEY);
  } catch (err) {
    return res.status(401).json({ detail: 'Could not validate credentials' });
  }

  const userId = payload.sub;
  if (!userId) {
    return res.status(401).json({ detail: 'Could not validate credentials' });
  }

  try {
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
    if (!rows.length) {
      return res.status(401).json({ detail: 'Could not validate credentials' });
    }
    req.user = rows[0];
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = authenticate;
