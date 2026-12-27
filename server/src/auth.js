import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { runWithUser } from './requestContext.js';

const scrypt = promisify(scryptCallback);
const GUEST_TTL_MS = 12 * 60 * 60 * 1000;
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
  async function createSession(userId, executor = database, guestExpiresAt) {
    const rawToken = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(32).toString('base64url');
    const now = clock();
    const session = { session_id: randomUUID(), user_id: userId, token_hash: hash(rawToken), csrf_hash: hash(csrfToken),
      created_at: now.toISOString(), expires_at: guestExpiresAt ?? new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
      revoked_at: null, last_seen_at: now.toISOString() };
    await executor.query(`INSERT INTO auth_sessions(session_id,user_id,token_hash,csrf_hash,created_at,expires_at,revoked_at,last_seen_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [session.session_id, session.user_id, session.token_hash, session.csrf_hash,
      session.created_at, session.expires_at, session.revoked_at, session.last_seen_at]);
    return { rawToken, csrfToken, expiresAt: session.expires_at, ...(guestExpiresAt && { guest: true }) };
  }

  async function startGuest(rawToken, restart = false) {
    const now = clock();
    const expiresAt = new Date(now.getTime() + GUEST_TTL_MS).toISOString();
    const userId = randomUUID();
    const workspaceId = randomUUID();
    if (rawToken) {
      if (!restart) throw new AuthError('SESSION_EXPIRED', 'Your session ended. Start a new guest workspace or sign in.', 401);
      const outstanding = await database.query(`SELECT 1 FROM auth_sessions s JOIN checkout_idempotency i ON s.user_id=i.owner_id
        WHERE s.token_hash=$1 AND (i.status='STARTED' OR i.capture_phase IN ('RESERVED','DISPATCHING','UNKNOWN')
          OR i.provider_state='PENDING' OR cardinality(i.reconciliation_pending)>0
          OR (i.status='ORDER_CREATED' AND i.capture_phase IS NULL AND EXISTS
            (SELECT 1 FROM purchase_approvals a WHERE a.approval_id=i.approval_id AND a.expires_at>$2)))
        LIMIT 1`, [hash(rawToken), now]);
      if (outstanding.rowCount) throw new AuthError('PAYMENT_PENDING', 'The previous workspace has a payment awaiting reconciliation.', 409);
    }
    return database.transaction(async tx => {
      // Retire expired authentication rows in bounded batches. Keep audit and payment ownership intact.
      await tx.query(`UPDATE auth_sessions SET revoked_at=$1 WHERE session_id IN (
        SELECT s.session_id FROM auth_sessions s JOIN users u ON u.user_id=s.user_id
        WHERE u.guest_expires_at<=$1 AND s.revoked_at IS NULL LIMIT 100
        FOR UPDATE OF s SKIP LOCKED)`, [now]);
      await tx.query(`INSERT INTO users(user_id,email,password_hash,guest_expires_at)
        VALUES($1,$2,'guest-no-password',$3)`, [userId, userId + '@guest.invalid', expiresAt]);
      await tx.query("INSERT INTO workspaces(workspace_id,owner_user_id,name,kind) VALUES($1,$2,'Personal','personal')", [workspaceId, userId]);
      await tx.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'OWNER')", [workspaceId, userId]);
      return { ...await createSession(userId, tx, expiresAt),
        user: { user_id: userId, workspace_id: workspaceId, role: 'OWNER', guest: true } };
    });
  }

  async function register({ email, password, guestSession, oldSession }) {
    const userId = guestSession?.user_id ?? randomUUID();
    const workspaceId = guestSession?.workspace_id ?? randomUUID();
    const now = clock().toISOString();
    const passwordHash = await hashPassword(password);
    let session;
    try {
      await database.transaction(async (tx) => {
        if (guestSession) {
          // Acquire the identity first, then its session. A concurrent conversion
          // and a concurrent revocation must be visible before checking expiry.
          const { rows: [identity] } = await tx.query(
            'SELECT status,guest_expires_at FROM users WHERE user_id=$1 FOR UPDATE', [userId]);
          const { rows: [lockedSession] } = await tx.query(
            'SELECT user_id,expires_at,revoked_at FROM auth_sessions WHERE session_id=$1 AND user_id=$2 FOR UPDATE',
            [guestSession.session_id,userId]);
          const expired = () => new AuthError('SESSION_EXPIRED', 'Your guest workspace expired. Sign in or start again.', 409);
          const stillCurrent = () => {
            const instant = clock().getTime();
            return identity?.status === 'active' && identity.guest_expires_at != null
              && lockedSession?.user_id === userId && lockedSession.revoked_at == null
              && new Date(identity.guest_expires_at).getTime() > instant
              && new Date(lockedSession.expires_at).getTime() > instant;
          };
          if (!stillCurrent()) throw expired();
          await tx.query('UPDATE users SET email=$2,password_hash=$3,guest_expires_at=NULL WHERE user_id=$1',
            [userId,email.toLowerCase(),passwordHash]);
          // A unique-index check on the destination email may also block.
          if (!stillCurrent()) throw expired();
          await tx.query('UPDATE auth_sessions SET revoked_at=$1 WHERE user_id=$2 AND revoked_at IS NULL', [clock(), userId]);
          session = await createSession(userId, tx);
          return;
        }
        if (oldSession) await revoke(oldSession, tx);
        await tx.query('INSERT INTO users(user_id,email,password_hash,created_at,status) VALUES ($1,$2,$3,$4,$5)', [userId, email.toLowerCase(), passwordHash, now, 'active']);
        await tx.query('INSERT INTO workspaces(workspace_id,owner_user_id,name,kind,created_at) VALUES ($1,$2,$3,$4,$5)', [workspaceId, userId, 'Personal', 'personal', now]);
        await tx.query('INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES ($1,$2,$3,$4)', [workspaceId, userId, 'OWNER', now]);
        session = await createSession(userId, tx);
      });
    } catch (error) {
      if (error.code === '23505') throw new AuthError('EMAIL_UNAVAILABLE', 'An account with that email already exists.', 409);
      throw error;
    }
    return { ...session, user: { user_id: userId, email, workspace_id: workspaceId, role: 'OWNER' } };
  }

  async function login({ email, password, oldSession }) {
    const result = await database.query(`SELECT u.user_id,u.email,u.password_hash,w.workspace_id,m.role
      FROM users u JOIN workspaces w ON w.owner_user_id=u.user_id AND w.kind='personal'
      JOIN workspace_members m ON m.workspace_id=w.workspace_id AND m.user_id=u.user_id
      WHERE lower(u.email)=lower($1) AND u.status='active' AND u.guest_expires_at IS NULL`, [email]);
    const row = result.rows[0];
    const valid = row ? await verifyPassword(password, row.password_hash) : await verifyPassword(password,
      'scrypt$32768$8$1$MDEyMzQ1Njc4OWFiY2RlZg$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    if (!row || !valid) throw new AuthError('INVALID_CREDENTIALS', 'Email or password is incorrect.', 401);
    const session = oldSession ? await database.transaction(async tx => {
      await revoke(oldSession, tx);
      return createSession(row.user_id, tx);
    }) : await createSession(row.user_id);
    return { ...session, user: { user_id: row.user_id, email: row.email, workspace_id: row.workspace_id, role: row.role } };
  }

  async function resolve(rawToken) {
    if (!rawToken || rawToken.length > 128) return null;
    const now = clock().toISOString();
    const result = await database.query(`SELECT s.session_id,s.user_id,s.csrf_hash,s.expires_at,u.email,u.guest_expires_at,w.workspace_id,m.role
      FROM auth_sessions s JOIN users u ON u.user_id=s.user_id
      JOIN workspaces w ON w.owner_user_id=u.user_id AND w.kind='personal'
      JOIN workspace_members m ON m.workspace_id=w.workspace_id AND m.user_id=u.user_id
      WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>$2 AND u.status='active' AND (u.guest_expires_at IS NULL OR u.guest_expires_at>$2)`, [hash(rawToken), now]);
    const row = result.rows[0];
    if (!row) return null;
    await database.query('UPDATE auth_sessions SET last_seen_at=$1 WHERE session_id=$2', [now, row.session_id]);
    return { session_id: row.session_id, user_id: row.user_id, email: row.email, workspace_id: row.workspace_id,
      role: row.role, guest: !!row.guest_expires_at, csrf_hash: row.csrf_hash, expires_at: row.expires_at };
  }

  async function revoke(rawToken, executor = database) {
    if (!rawToken) return;
    await executor.query('UPDATE auth_sessions SET revoked_at=$1 WHERE token_hash=$2 AND revoked_at IS NULL', [clock().toISOString(), hash(rawToken)]);
  }

  return Object.freeze({ register, login, resolve, revoke, startGuest });
}

export function sessionCookies({ rawToken, csrfToken, expiresAt, guest }, secure = process.env.NODE_ENV === 'production') {
  const maxAge = Math.max(0, Date.parse(expiresAt) - Date.now());
  const common = `Path=/; SameSite=Lax${guest ? '' : '; Max-Age=' + Math.floor(maxAge / 1000)}${secure ? '; Secure' : ''}`;
  return [`mg_session=${rawToken}; ${common}; HttpOnly`, `mg_csrf=${csrfToken}; ${common}`];
}

export function clearSessionCookies(secure = process.env.NODE_ENV === 'production') {
  const common = `Path=/; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
  return [`mg_session=; ${common}; HttpOnly`, `mg_csrf=; ${common}`];
}

export function createSessionMiddleware(authService) {
  return async (req, _res, next) => {
    const rawToken = req.cookies?.mg_session;
    let session;
    try { session = await authService.resolve(rawToken); } catch (error) { return next(error); }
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
