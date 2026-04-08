const express      = require('express');
const authenticate = require('../middleware/auth');

const router = express.Router();

// GET /users/me — return the current authenticated user's profile
router.get('/me', authenticate, (req, res) => {
  const { id, email, name, role, company } = req.user;
  return res.json({ id, email, name, role, company });
});

module.exports = router;
