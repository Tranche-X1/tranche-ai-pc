const crypto = require('crypto');

/**
 * Middleware et utilitaires de securite du Gateway Tranche AI.
 * Integre des la Phase 0 les durcissements issus de l'audit LinguaCrew.
 */

function getClientIp(req) {
    return String(req.ip || req.socket?.remoteAddress || 'unknown').trim();
}

function createRateLimiter({ windowMs, max, keyFn, message }) {
    const hits = new Map();
    return (req, res, next) => {
        const now = Date.now();
        if (hits.size > 2000) {
            for (const [k, entry] of hits) {
                if (entry.resetAt <= now) hits.delete(k);
            }
        }
        const key = keyFn(req);
        let entry = hits.get(key);
        if (!entry || entry.resetAt <= now) {
            entry = { count: 0, resetAt: now + windowMs };
            hits.set(key, entry);
        }
        entry.count += 1;
        if (entry.count > max) {
            return res.status(429).json({
                success: false,
                error: message || 'Trop de requetes. Reessayez plus tard.'
            });
        }
        return next();
    };
}

function securityHeadersMiddleware(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self)');
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
    );
    if (req.secure) {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
}

function buildCorsOptions(extraOrigins = []) {
    return {
        origin(origin, callback) {
            if (!origin) return callback(null, true);
            if (/^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})(:\d+)?$/i.test(origin)) {
                return callback(null, true);
            }
            if (extraOrigins.includes(origin)) {
                return callback(null, true);
            }
            return callback(new Error('Origine non autorisee par CORS.'));
        }
    };
}

function resolveSessionSecret() {
    const envSecret = String(process.env.SESSION_SECRET || '').trim();
    if (envSecret.length >= 32) return envSecret;
    return crypto.randomBytes(32).toString('hex');
}

function sanitizeHistory(history, maxMessages = 12, maxChars = 4000) {
    if (!Array.isArray(history)) return [];
    return history
        .slice(-maxMessages)
        .filter(m => m && typeof m.content === 'string' && m.content.trim().length > 0)
        .map(m => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: m.content.trim().slice(0, maxChars)
        }));
}

function isLoopbackIp(ip) {
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function timingSafeMatch(a, b) {
    const bufA = Buffer.from(String(a || ''), 'utf8');
    const bufB = Buffer.from(String(b || ''), 'utf8');
    if (bufA.length === 0 || bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function isLoopbackOrigin(origin) {
    if (!origin) return true;
    return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(origin).trim());
}

function requireGatewayAuth(req, res, next) {
    const ip = getClientIp(req);
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    const origin = req.headers.origin;

    // Sur la machine locale (127.0.0.1 / ::1), autorise l'UI et la barre vocale locales
    // tout en bloquant toute requete cross-site provenant d'un site externe.
    if (isLoopbackIp(ip) && fetchSite !== 'cross-site' && isLoopbackOrigin(origin)) {
        return next();
    }

    const configuredToken = String(process.env.TRANCHE_API_TOKEN || '').trim();
    if (configuredToken.length >= 24) {
        const authHeader = String(req.headers.authorization || '').trim();
        const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
        const headerToken = String(req.headers['x-tranche-token'] || '').trim();
        const provided = bearer || headerToken;
        if (!timingSafeMatch(provided, configuredToken)) {
            return res.status(401).json({ success: false, error: 'Authentification Gateway requise.' });
        }
        return next();
    }
    return res.status(401).json({
        success: false,
        error: 'Acces distant refuse sans TRANCHE_API_TOKEN configure.'
    });
}

module.exports = {
    getClientIp,
    isLoopbackIp,
    requireGatewayAuth,
    createRateLimiter,
    securityHeadersMiddleware,
    buildCorsOptions,
    resolveSessionSecret,
    sanitizeHistory
};
