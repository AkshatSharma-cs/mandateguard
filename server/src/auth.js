import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { runWithUser } from './requestContext.js';

const scrypt = promisify(scryptCallback);
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const hash = (value) => createHash('sha256').update(value).digest('hex');

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$32768$8$1$${salt.toString('base64url')}$${Buffer.from(derived).toString('base64url')}`;
}

export async function verifyPassword(password, encoded) {
  const [algorithm, n, r, p, saltText, hashText] = String(encoded).split('$');
  if (algorithm !== 'scrypt' || n !== '32768' || r !== '8' || p !== '1' || !saltText || !hashText) return false;
  try {
    const expected = Buffer.from(hashText, 'base64url');
    const actual = Buffer.from(await scrypt(password, Buffer.from(saltText, 'base64url'), expected.length,
      { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }));
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch { return false; }
}

export class AuthError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'AuthError'; this.code = code; this.status = status; }
}

export function createAuthService({ database, clock = () => new Date() }) {
  function createSession(userId) {
    const rawToken = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(32).toString('base64url');
    const now = clock();
    const session = { session_id: randomUUID(), user_id: userId, token_hash: hash(rawToken), csrf_hash: hash(csrfToken),
      created_at: now.toISOString(), expires_at: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
      revoked_at: null, last_seen_at: now.toISOString() };
    database.prepare(`INSERT INTO auth_sessions(session_id,user_id,token_hash,csrf_hash,created_at,expires_at,revoked_at,last_seen_at)
      VALUES (@session_id,@user_id,@token_hash,@csrf_hash,@created_at,@expires_at,@revoked_at,@last_seen_at)`).run(session);
    return { rawToken, csrfToken, expiresAt: session.expires_at };
  }

  async function register({ email, password }) {
    const userId = randomUUID();
    const workspaceId = randomUUID();
    const now = clock().toISOString();
    const passwordHash = await hashPassword(password);
    try {
      database.transaction(() => {
        database.prepare('INSERT INTO users(user_id,email,password_hash,created_at,status) VALUES (?,?,?,?,?)')
          .run(userId, email, passwordHash, now, 'active');
        database.prepare('INSERT INTO workspaces(workspace_id,owner_user_id,name,kind,created_at) VALUES (?,?,?,?,?)')
          .run(workspaceId, userId, 'Personal', 'personal', now);
        database.prepare('INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES (?,?,?,?)')
          .run(workspaceId, userId, 'OWNER', now);
      }).immediate();
    } catch (error) {
      if (String(error.code).startsWith('SQLITE_CONSTRAINT')) throw new AuthError('EMAIL_UNAVAILABLE', 'An account with that email already exists.', 409);
      throw error;
    }
    const session = createSession(userId);
    return { ...session, user: { user_id: userId, email, workspace_id: workspaceId, role: 'OWNER' } };
  }

  async function login({ email, password }) {
    const row = database.prepare(`SELECT u.user_id,u.email,u.password_hash,w.workspace_id,m.role
      FROM users u JOIN workspaces w ON w.owner_user_id=u.user_id AND w.kind='personal'
      JOIN workspace_members m ON m.workspace_id=w.workspace_id AND m.user_id=u.user_id
      WHERE u.email=? COLLATE NOCASE AND u.status='active'`).get(email);
    const valid = row ? await verifyPassword(password, row.password_hash) : await verifyPassword(password,
      'scrypt$32768$8$1$MDEyMzQ1Njc4OWFiY2RlZg$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    if (!row || !valid) throw new AuthError('INVALID_CREDENTIALS', 'Email or password is incorrect.', 401);
    return { ...createSession(row.user_id), user: { user_id: row.user_id, email: row.email, workspace_id: row.workspace_id, role: row.role } };
  }

  function resolve(rawToken) {
    if (!rawToken || rawToken.length > 128) return null;
    const now = clock().toISOString();
    const row = database.prepare(`SELECT s.session_id,s.user_id,s.csrf_hash,s.expires_at,u.email,w.workspace_id,m.role
      FROM auth_sessions s JOIN users u ON u.user_id=s.user_id
      JOIN workspaces w ON w.owner_user_id=u.user_id AND w.kind='personal'
      JOIN workspace_members m ON m.workspace_id=w.workspace_id AND m.user_id=u.user_id
      WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.status='active'`).get(hash(rawToken), now);
    if (!row) return null;
    database.prepare('UPDATE auth_sessions SET last_seen_at=? WHERE session_id=?').run(now, row.session_id);
    return { session_id: row.session_id, user_id: row.user_id, email: row.email, workspace_id: row.workspace_id,
      role: row.role, csrf_hash: row.csrf_hash, expires_at: row.expires_at };
  }

  function revoke(rawToken) {
    if (!rawToken) return;
    database.prepare('UPDATE auth_sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL')
      .run(clock().toISOString(), hash(rawToken));
  }

  return Object.freeze({ register, login, resolve, revoke });
}

export function sessionCookies({ rawToken, csrfToken, expiresAt }, secure = process.env.NODE_ENV === 'production') {
  const maxAge = Math.max(0, Date.parse(expiresAt) - Date.now());
  const common = `Path=/; SameSite=Lax; Max-Age=${Math.floor(maxAge / 1000)}${secure ? '; Secure' : ''}`;
  return [`mg_session=${rawToken}; ${common}; HttpOnly`, `mg_csrf=${csrfToken}; ${common}`];
}

export function clearSessionCookies(secure = process.env.NODE_ENV === 'production') {
  const common = `Path=/; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
  return [`mg_session=; ${common}; HttpOnly`, `mg_csrf=; ${common}`];
}

export function createSessionMiddleware(authService) {
  return (req, _res, next) => {
    const rawToken = req.cookies?.mg_session;
    const session = authService.resolve(rawToken);
    if (session) {
      req.auth = session;
      req.sessionToken = rawToken;
      runWithUser(session.user_id, next);
      return;
    }
    next();
  };
}

export function requireAuth(req, res, next) {
  if (!req.auth) return res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
  next();
}

export function requireCsrf(req, res, next) {
  if (!req.auth || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const cookie = req.cookies?.mg_csrf;
  const header = req.get('x-csrf-token');
  if (!cookie || !header || cookie !== header || hash(cookie) !== req.auth.csrf_hash) {
    return res.status(403).json({ error: { code: 'CSRF_FAILED', message: 'Reload the page and try again.' } });
  }
  next();
}
