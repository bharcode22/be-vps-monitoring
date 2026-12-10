const jwt = require('jsonwebtoken');
const dbAsync = require('../services/db');

/**
 * Single source of truth for the JWT secret. There is deliberately no fallback:
 * a missing secret must stop the server (see assertAuthConfig) instead of
 * silently signing tokens with a value that is public in the repository.
 */
function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET belum diset di environment.');
  }
  return secret;
}

/**
 * Fail fast at startup when required auth secrets are missing.
 */
function assertAuthConfig() {
  const missing = ['JWT_SECRET', 'ENCRYPTION_KEY'].filter((k) => !process.env[k]);
  if (missing.length > 0) {
    throw new Error(`Environment wajib belum diset: ${missing.join(', ')}. Server tidak dijalankan.`);
  }
  if (process.env.JWT_SECRET.length < 32) {
    console.warn('⚠️ JWT_SECRET kurang dari 32 karakter. Gunakan secret acak yang panjang.');
  }
}

function extractBearer(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }
  return null;
}

/**
 * Verify a JWT and return the approved user row.
 * Throws an Error with a `status` (401/403) when the token is not acceptable.
 */
async function authenticateToken(token) {
  if (!token) {
    const err = new Error('Akses ditolak. Silakan login menggunakan akun Google terlebih dahulu.');
    err.status = 401;
    throw err;
  }

  let decoded;
  try {
    decoded = jwt.verify(token, getJwtSecret());
  } catch (e) {
    const err = new Error('Sesi login telah kedaluwarsa atau tidak valid. Silakan login kembali.');
    err.status = 401;
    throw err;
  }

  const user = await dbAsync.get('SELECT * FROM users WHERE id = ?', [decoded.id]);
  if (!user) {
    const err = new Error('Pengguna tidak ditemukan.');
    err.status = 401;
    throw err;
  }
  if (user.status !== 'approved') {
    const err = new Error('Akun Anda belum disetujui oleh Super Admin.');
    err.status = 403;
    throw err;
  }
  return user;
}

function buildAuthMiddleware(getToken) {
  return async function (req, res, next) {
    try {
      req.user = await authenticateToken(getToken(req));
      next();
    } catch (err) {
      const status = err.status || 401;
      console.log(`❌ [auth] ${req.method} ${req.originalUrl.split('?')[0]} ditolak (${status}): ${err.message}`);
      return res.status(status).json({ success: false, error: err.message });
    }
  };
}

/**
 * Require a valid JWT (Authorization: Bearer <token>) from an approved user.
 */
const requireAuth = buildAuthMiddleware(extractBearer);

/**
 * Same as requireAuth, but also accepts `?token=` for URLs the browser opens
 * directly (downloads, <audio>/<video> src) where no header can be attached.
 */
const requireAuthOrQueryToken = buildAuthMiddleware(
  (req) => extractBearer(req) || (typeof req.query.token === 'string' ? req.query.token : null)
);

/**
 * Middleware to require super_admin role for user management actions
 */
async function requireSuperAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'super_admin') {
    return res.status(403).json({
      success: false,
      error: 'Hanya Super Admin yang berhak menyetujui atau mengelola akun pengguna.'
    });
  }
  next();
}

/**
 * Parse the JWT when present, but let guests through (read-only public views).
 */
async function optionalAuth(req, res, next) {
  const token = extractBearer(req);
  if (token) {
    try {
      req.user = await authenticateToken(token);
    } catch (err) {
      // Guest access allowed
    }
  }
  next();
}

/**
 * Socket.IO helper: verify the token sent in an event payload.
 * Emits `<errorEvent>` and returns null when it is not acceptable.
 */
async function authenticateSocketPayload(socket, token, errorEvent) {
  try {
    return await authenticateToken(token);
  } catch (err) {
    socket.emit(errorEvent, { error: err.message });
    return null;
  }
}

module.exports = {
  getJwtSecret,
  assertAuthConfig,
  authenticateToken,
  authenticateSocketPayload,
  requireAuth,
  requireAuthOrQueryToken,
  requireSuperAdmin,
  optionalAuth
};
