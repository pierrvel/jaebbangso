import { getStore } from '../_lib/store.js';
import {
  getPolicy,
  invalidatePolicyCache,
  isOpenNow,
  isSameOrigin,
  readRawBody,
  safeEqual,
  sendJson,
} from '../_lib/policy.js';
import {
  ADMIN_LOGIN_MAX_FAILS,
  ADMIN_LOGIN_WINDOW_SECONDS,
  createAdminSession,
  formatAdminCookie,
  getAdminSession,
  getClientIpHash,
  isAdminConfigured,
  validateSettingsPayload,
  verifyPassword,
} from '../_lib/adminAuth.js';

const NO_STORE = { 'Cache-Control': 'no-store' };

function getAdminRoute(req) {
  const slug = req.query?.slug;
  if (Array.isArray(slug)) return slug.join('/');
  if (typeof slug === 'string') return slug.replace(/^\/+|\/+$/g, '');
  try {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    return pathname.replace(/^\/api\/admin\/?/, '').replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function isHttpsRequest(req, env) {
  return (
    req.headers?.['x-forwarded-proto'] === 'https' ||
    String(env.SITE_ORIGIN || '').startsWith('https://')
  );
}

async function readJsonBody(req) {
  const raw = await readRawBody(req, 16 * 1024);
  if (!raw || raw.length === 0) return {};
  return JSON.parse(raw.toString('utf8'));
}

async function readDeviceSummary(store, currentMs, staleSeconds) {
  const rawMeta = await store.get('jb:latest_meta');
  if (!rawMeta) {
    return {
      hasFrame: false,
      frameSeq: 0,
      capturedAt: null,
      lastSeenAt: null,
      ageSeconds: null,
      stale: true,
      sample: false,
      filledCount: null,
      totalSlots: null,
    };
  }
  try {
    const meta = JSON.parse(rawMeta);
    const lastSeenAt = meta?.lastSeenAt || null;
    const capturedAt = meta?.capturedAt || null;
    const ageSeconds = lastSeenAt ? Math.max(0, Math.floor((currentMs - lastSeenAt) / 1000)) : null;
    const stale = ageSeconds === null || ageSeconds > staleSeconds;
    const inv = meta?.inventory;
    return {
      hasFrame: Boolean(meta?.seq),
      frameSeq: meta?.seq || 0,
      capturedAt,
      lastSeenAt,
      ageSeconds,
      stale,
      sample: Boolean(meta?.sample),
      filledCount: typeof inv?.filledCount === 'number' ? inv.filledCount : null,
      totalSlots: typeof inv?.totalSlots === 'number' ? inv.totalSlots : null,
    };
  } catch {
    return {
      hasFrame: false,
      frameSeq: 0,
      capturedAt: null,
      lastSeenAt: null,
      ageSeconds: null,
      stale: true,
      sample: false,
      filledCount: null,
      totalSlots: null,
    };
  }
}

export function createAdminHandler(deps = {}) {
  return async function handler(req, res) {
    const env = deps.env || process.env;
    const store = deps.store || getStore(env);
    const now = deps.now || (() => Date.now());
    const route = getAdminRoute(req);

    if (route === 'me') {
      if (req.method !== 'GET') {
        return sendJson(res, 405, { ok: false, message: 'Method Not Allowed' }, NO_STORE);
      }
      if (!isAdminConfigured(env)) {
        return sendJson(res, 200, { ok: true, configured: false, authenticated: false }, NO_STORE);
      }
      const session = await getAdminSession(req, store);
      if (!session) {
        return sendJson(res, 200, { ok: true, configured: true, authenticated: false }, NO_STORE);
      }
      return sendJson(
        res,
        200,
        {
          ok: true,
          configured: true,
          authenticated: true,
          username: session.username,
          csrfToken: session.csrfToken,
        },
        NO_STORE
      );
    }

    if (route === 'login') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, message: 'Method Not Allowed' }, NO_STORE);
      }
      if (!isSameOrigin(req, env.SITE_ORIGIN)) {
        return sendJson(res, 403, { ok: false, message: '허용되지 않은 요청 출처입니다.' }, NO_STORE);
      }
      if (!isAdminConfigured(env)) {
        return sendJson(
          res,
          503,
          { ok: false, reason: 'admin_not_configured', message: '관리자 계정이 아직 설정되지 않았습니다.' },
          NO_STORE
        );
      }

      const failKey = `jb:admin_fail:${getClientIpHash(req, env.WATCH_TOKEN_SECRET)}`;
      const failCount = Number((await store.get(failKey)) || 0);
      if (failCount >= ADMIN_LOGIN_MAX_FAILS) {
        return sendJson(
          res,
          429,
          {
            ok: false,
            reason: 'rate_limited',
            retryAfterSeconds: ADMIN_LOGIN_WINDOW_SECONDS,
            message: '로그인 시도가 너무 많습니다. 15분 뒤에 다시 시도해 주세요.',
          },
          NO_STORE
        );
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = err?.statusCode === 413 ? 413 : 400;
        return sendJson(res, status, { ok: false, message: '잘못된 요청 형식입니다.' }, NO_STORE);
      }

      const username = typeof body?.username === 'string' ? body.username.trim() : '';
      const password = typeof body?.password === 'string' ? body.password : '';

      const expectedUser = String(env.ADMIN_USERNAME || '').trim();
      const userOk = safeEqual(username, expectedUser);
      const passOk = verifyPassword(password, env.ADMIN_PASSWORD_HASH);
      if (!(userOk && passOk)) {
        await store.incr(failKey);
        await store.expire(failKey, ADMIN_LOGIN_WINDOW_SECONDS);
        return sendJson(
          res,
          401,
          { ok: false, message: '아이디 또는 비밀번호가 올바르지 않습니다.' },
          NO_STORE
        );
      }

      await store.del(failKey);
      const { token, csrfToken } = await createAdminSession(store, expectedUser);
      return sendJson(
        res,
        200,
        { ok: true, username: expectedUser, csrfToken },
        {
          ...NO_STORE,
          'Set-Cookie': formatAdminCookie(token, isHttpsRequest(req, env)),
        }
      );
    }

    if (route === 'logout') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, message: 'Method Not Allowed' }, NO_STORE);
      }
      if (!isSameOrigin(req, env.SITE_ORIGIN)) {
        return sendJson(res, 403, { ok: false, message: '허용되지 않은 요청 출처입니다.' }, NO_STORE);
      }
      const session = await getAdminSession(req, store);
      if (session) {
        const csrfHeader = req.headers?.['x-admin-csrf'];
        if (!safeEqual(csrfHeader, session.csrfToken)) {
          return sendJson(
            res,
            403,
            { ok: false, message: '보안 토큰이 유효하지 않습니다. 새로고침 후 다시 시도해 주세요.' },
            NO_STORE
          );
        }
        await store.del(session.key);
      }
      return sendJson(
        res,
        200,
        { ok: true },
        {
          ...NO_STORE,
          'Set-Cookie': formatAdminCookie('', isHttpsRequest(req, env), 0),
        }
      );
    }

    if (route === 'settings') {
      const session = await getAdminSession(req, store);
      if (!session) {
        return sendJson(res, 401, { ok: false, message: '관리자 로그인이 필요합니다.' }, NO_STORE);
      }

      if (req.method === 'GET') {
        const currentMs = now();
        const policy = await getPolicy(store, env);
        const { open, reason } = isOpenNow(policy, new Date(currentMs));
        const device = await readDeviceSummary(store, currentMs, policy.staleSeconds);
        const envOverrides = {
          cameraAlwaysOpen: env.CAMERA_ALWAYS_OPEN === 'true',
          cameraDisabled: env.CAMERA_ENABLED === 'false',
        };
        return sendJson(
          res,
          200,
          { ok: true, policy, open, reason, envOverrides, device },
          NO_STORE
        );
      }

      if (req.method === 'PUT') {
        if (!isSameOrigin(req, env.SITE_ORIGIN)) {
          return sendJson(res, 403, { ok: false, message: '허용되지 않은 요청 출처입니다.' }, NO_STORE);
        }
        const csrfHeader = req.headers?.['x-admin-csrf'];
        if (!safeEqual(csrfHeader, session.csrfToken)) {
          return sendJson(
            res,
            403,
            { ok: false, message: '보안 토큰이 유효하지 않습니다. 새로고침 후 다시 시도해 주세요.' },
            NO_STORE
          );
        }

        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const status = err?.statusCode === 413 ? 413 : 400;
          return sendJson(res, status, { ok: false, message: '잘못된 요청 형식입니다.' }, NO_STORE);
        }

        const currentPolicy = await getPolicy(store, env);
        const validation = validateSettingsPayload(body, currentPolicy);
        if (!validation.ok) {
          return sendJson(res, 400, { ok: false, message: validation.message }, NO_STORE);
        }

        await store.set('jb:settings', JSON.stringify(validation.settings));
        invalidatePolicyCache(store);
        const policy = await getPolicy(store, env);
        const { open, reason } = isOpenNow(policy, new Date(now()));
        return sendJson(res, 200, { ok: true, policy, open, reason }, NO_STORE);
      }

      return sendJson(res, 405, { ok: false, message: 'Method Not Allowed' }, NO_STORE);
    }

    return sendJson(res, 404, { ok: false, message: '알 수 없는 관리자 경로입니다.' }, NO_STORE);
  };
}

export default createAdminHandler();
