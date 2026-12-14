import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryStore } from '../_lib/store.js';
import { createDeviceFrameHandler } from '../device/frame.js';
import { createStatusHandler } from '../status.js';
import { createWatchHandler } from '../watch.js';
import { createFrameHandler } from '../frame.js';
import { createAdminHandler } from '../admin/[...slug].js';
import { hashPassword, verifyPassword } from '../_lib/adminAuth.js';

const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9]);

function mockRes() {
  const headers = {};
  let bodyBuffer = Buffer.alloc(0);
  const res = {
    statusCode: 200,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    end(chunk) {
      if (chunk !== undefined) {
        bodyBuffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      }
    },
    json() {
      return JSON.parse(bodyBuffer.toString('utf8'));
    },
    buffer() {
      return bodyBuffer;
    },
    headers,
  };
  return res;
}

function makeEnv(overrides = {}) {
  return {
    BREAD_DEVICE_TOKEN: 'pi-secret-token-1234',
    WATCH_TOKEN_SECRET: 'watch-hmac-secret',
    CAMERA_ALWAYS_OPEN: 'true',
    SITE_ORIGIN: 'https://jaebbangso.vercel.app',
    ...overrides,
  };
}

test('device/frame rejects unauthorized tokens and accepts valid JPEG + heartbeat', async () => {
  let currentMs = 1_700_000_000_000;
  const store = new MemoryStore(() => currentMs);
  const env = makeEnv();
  const deviceHandler = createDeviceFrameHandler({ store, env, now: () => currentMs });
  const statusHandler = createStatusHandler({ store, env, now: () => currentMs });

  const badRes = mockRes();
  await deviceHandler({ method: 'POST', url: '/api/device/frame', headers: { authorization: 'Bearer wrong' }, body: SAMPLE_JPEG }, badRes);
  assert.equal(badRes.statusCode, 403);

  const okRes = mockRes();
  const invPayload = {
    available: true,
    filledCount: 2,
    totalSlots: 28,
    rows: [{ floor: 5, slots: [{ id: '51', occupied: true }, { id: '53', occupied: true }] }],
  };
  await deviceHandler(
    {
      method: 'POST',
      url: '/api/device/frame',
      headers: {
        authorization: `Bearer ${env.BREAD_DEVICE_TOKEN}`,
        'x-frame-width': '720',
        'x-frame-height': '1080',
        'x-bread-inventory': Buffer.from(JSON.stringify(invPayload), 'utf8').toString('base64'),
      },
      body: SAMPLE_JPEG,
    },
    okRes
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.json().seq, 1);

  currentMs += 160_000;
  const staleRes = mockRes();
  await statusHandler({ method: 'GET', url: '/api/status', headers: {} }, staleRes);
  assert.equal(staleRes.json().stale, true);
  assert.equal(staleRes.json().inventory.available, true);
  assert.equal(staleRes.json().inventory.filledCount, 2);

  const beatRes = mockRes();
  await deviceHandler(
    {
      method: 'POST',
      url: '/api/device/frame?heartbeat=1',
      headers: { authorization: `Bearer ${env.BREAD_DEVICE_TOKEN}` },
      body: '{}',
    },
    beatRes
  );
  assert.equal(beatRes.statusCode, 200);

  const freshRes = mockRes();
  await statusHandler({ method: 'GET', url: '/api/status', headers: {} }, freshRes);
  assert.equal(freshRes.json().stale, false);
  assert.match(freshRes.headers['cache-control'], /s-maxage=5/);
  assert.equal(JSON.stringify(freshRes.json()).includes(env.BREAD_DEVICE_TOKEN), false);
});

test('watch enforces empty JSON, refresh freeze, cooldown, and daily limit', async () => {
  let currentMs = 1_700_000_000_000;
  const store = new MemoryStore(() => currentMs);
  const env = makeEnv();
  const watchHandler = createWatchHandler({ store, env, now: () => currentMs });

  // Reject arbitrary URL/settings payload
  const tamperRes = mockRes();
  await watchHandler(
    {
      method: 'POST',
      headers: { origin: env.SITE_ORIGIN },
      body: JSON.stringify({ cameraUrl: 'https://evil.example/stream.mjpg' }),
    },
    tamperRes
  );
  assert.equal(tamperRes.statusCode, 400);

  // First watch succeeds (60s)
  const firstRes = mockRes();
  await watchHandler({ method: 'POST', headers: { origin: env.SITE_ORIGIN }, body: '{}' }, firstRes);
  assert.equal(firstRes.statusCode, 200);
  const cookieHeader = firstRes.headers['set-cookie'].split(';')[0];
  const firstExp = firstRes.json().expiresAt;

  // Refresh 20s later keeps exact same expiration
  currentMs += 20_000;
  const refreshRes = mockRes();
  await watchHandler({ method: 'POST', headers: { origin: env.SITE_ORIGIN, cookie: cookieHeader }, body: '{}' }, refreshRes);
  assert.equal(refreshRes.statusCode, 200);
  assert.equal(refreshRes.json().expiresAt, firstExp);

  // After 60s expiry, cooldown (30s) returns 429
  currentMs += 45_000;
  const coolRes = mockRes();
  await watchHandler({ method: 'POST', headers: { origin: env.SITE_ORIGIN, cookie: cookieHeader }, body: '{}' }, coolRes);
  assert.equal(coolRes.statusCode, 429);
  assert.equal(coolRes.json().reason, 'cooldown');

  // Exhaust remaining 4 watches (total 5 * 60 = 300s) then verify daily_limit
  for (let i = 0; i < 4; i++) {
    currentMs += 95_000;
    const r = mockRes();
    await watchHandler({ method: 'POST', headers: { origin: env.SITE_ORIGIN, cookie: cookieHeader }, body: '{}' }, r);
    assert.equal(r.statusCode, 200);
  }
  currentMs += 95_000;
  const dailyRes = mockRes();
  await watchHandler({ method: 'POST', headers: { origin: env.SITE_ORIGIN, cookie: cookieHeader }, body: '{}' }, dailyRes);
  assert.equal(dailyRes.statusCode, 429);
  assert.equal(dailyRes.json().reason, 'daily_limit');
});

test('frame requires watch bucket token, blocks query bypass/hotlink, and serves immutable JPEG', async () => {
  let currentMs = 1_700_000_000_000;
  const store = new MemoryStore(() => currentMs);
  const env = makeEnv();
  const deviceHandler = createDeviceFrameHandler({ store, env, now: () => currentMs });
  const statusHandler = createStatusHandler({ store, env, now: () => currentMs });
  const watchHandler = createWatchHandler({ store, env, now: () => currentMs });
  const frameHandler = createFrameHandler({ store, env, now: () => currentMs });

  await deviceHandler(
    { method: 'POST', url: '/api/device/frame', headers: { authorization: `Bearer ${env.BREAD_DEVICE_TOKEN}` }, body: SAMPLE_JPEG },
    mockRes()
  );

  // Block query-string cache bypass on /api/status without touching Redis
  const qsStatusRes = mockRes();
  await statusHandler({ method: 'GET', url: '/api/status?t=12345', headers: {} }, qsStatusRes);
  assert.equal(qsStatusRes.statusCode, 400);
  assert.equal(qsStatusRes.json().reason, 'query_not_allowed');

  // Block direct /api/frame without watch token
  const noTokenRes = mockRes();
  await frameHandler({ method: 'GET', url: '/api/frame?v=1', headers: { 'sec-fetch-site': 'same-origin' } }, noTokenRes);
  assert.equal(noTokenRes.statusCode, 403);
  assert.equal(noTokenRes.json().reason, 'watch_required');

  // Acquire frameToken via /api/watch
  const watchRes = mockRes();
  await watchHandler({ method: 'POST', headers: { origin: env.SITE_ORIGIN }, body: '{}' }, watchRes);
  assert.equal(watchRes.statusCode, 200);
  const { frameToken } = watchRes.json();
  assert.match(frameToken, /^\d+\.[0-9a-f]{16}$/);

  const hotlinkRes = mockRes();
  await frameHandler(
    { method: 'GET', url: `/api/frame?v=1&k=${frameToken}`, headers: { 'sec-fetch-site': 'cross-site' } },
    hotlinkRes
  );
  assert.equal(hotlinkRes.statusCode, 403);

  const extraQueryRes = mockRes();
  await frameHandler(
    { method: 'GET', url: `/api/frame?v=1&k=${frameToken}&t=999`, headers: { 'sec-fetch-site': 'same-origin' } },
    extraQueryRes
  );
  assert.equal(extraQueryRes.statusCode, 400);
  assert.equal(extraQueryRes.json().reason, 'invalid_query');

  const imgRes = mockRes();
  await frameHandler(
    { method: 'GET', url: `/api/frame?v=1&k=${frameToken}`, headers: { 'sec-fetch-site': 'same-origin' } },
    imgRes
  );
  assert.equal(imgRes.statusCode, 200);
  assert.equal(imgRes.headers['content-type'], 'image/jpeg');
  assert.match(imgRes.headers['cache-control'], /immutable/);
  assert.deepEqual(imgRes.buffer(), SAMPLE_JPEG);

  // Token expires after 5 minutes
  currentMs += 5 * 60_000;
  const expiredRes = mockRes();
  await frameHandler(
    { method: 'GET', url: `/api/frame?v=1&k=${frameToken}`, headers: { 'sec-fetch-site': 'same-origin' } },
    expiredRes
  );
  assert.equal(expiredRes.statusCode, 403);
});

test('admin password hashing verifies valid password and rejects invalid hashes', () => {
  const hash = hashPassword('shic-bread-2026!');
  assert.match(hash, /^scrypt\$16384\$8\$1\$[0-9a-f]+\$[0-9a-f]+$/);
  assert.equal(verifyPassword('shic-bread-2026!', hash), true);
  assert.equal(verifyPassword('shic-bread-2026!', `${hash.slice(0, 80)}\r\n${hash.slice(80)}`), true);
  assert.equal(verifyPassword('wrong-password', hash), false);
  assert.equal(verifyPassword('shic-bread-2026!', 'scrypt$1024$8$1$00$00'), false);
  assert.equal(verifyPassword('shic-bread-2026!', 'invalid-format'), false);
});

test('admin endpoints handle unconfigured env, origin check, and login rate limit', async () => {
  let currentMs = 1_700_000_000_000;
  const store = new MemoryStore(() => currentMs);

  const unconfiguredAdmin = createAdminHandler({ store, env: makeEnv(), now: () => currentMs });
  const meUnconf = mockRes();
  await unconfiguredAdmin({ method: 'GET', url: '/api/admin/me', headers: {} }, meUnconf);
  assert.equal(meUnconf.statusCode, 200);
  assert.deepEqual(meUnconf.json(), { ok: true, configured: false, authenticated: false });

  const loginUnconf = mockRes();
  await unconfiguredAdmin(
    { method: 'POST', url: '/api/admin/login', headers: { origin: 'https://jaebbangso.vercel.app' }, body: '{"username":"a","password":"b"}' },
    loginUnconf
  );
  assert.equal(loginUnconf.statusCode, 503);

  const settingsUnauth = mockRes();
  await unconfiguredAdmin({ method: 'GET', url: '/api/admin/settings', headers: {} }, settingsUnauth);
  assert.equal(settingsUnauth.statusCode, 401);

  const env = makeEnv({
    ADMIN_USERNAME: 'shic-admin',
    ADMIN_PASSWORD_HASH: hashPassword('correct-horse-battery'),
  });
  const adminHandler = createAdminHandler({ store, env, now: () => currentMs });

  const crossOrigin = mockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/login',
      headers: { origin: 'https://evil.example', 'x-forwarded-for': '203.0.113.10' },
      body: JSON.stringify({ username: 'shic-admin', password: 'correct-horse-battery' }),
    },
    crossOrigin
  );
  assert.equal(crossOrigin.statusCode, 403);

  for (let i = 0; i < 5; i++) {
    const badLogin = mockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/login',
        headers: { origin: env.SITE_ORIGIN, 'x-forwarded-for': '203.0.113.10' },
        body: JSON.stringify({ username: 'shic-admin', password: 'wrong-password' }),
      },
      badLogin
    );
    assert.equal(badLogin.statusCode, 401);
  }

  const rateLimited = mockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/login',
      headers: { origin: env.SITE_ORIGIN, 'x-forwarded-for': '203.0.113.10' },
      body: JSON.stringify({ username: 'shic-admin', password: 'correct-horse-battery' }),
    },
    rateLimited
  );
  assert.equal(rateLimited.statusCode, 429);
  assert.equal(rateLimited.json().reason, 'rate_limited');
});

test('admin login, CSRF protection, settings validation, status sync, and logout', async () => {
  // 2026-12-14 10:00:00 KST (Monday)
  const currentMs = Date.UTC(2026, 11, 14, 1, 0, 0);
  const store = new MemoryStore(() => currentMs);
  const rawHash = hashPassword('shic-secret-pass');
  const env = makeEnv({
    CAMERA_ALWAYS_OPEN: 'false',
    ADMIN_USERNAME: 'shic-admin\r\n',
    ADMIN_PASSWORD_HASH: `${rawHash.slice(0, 80)}\r\n${rawHash.slice(80)}`,
  });
  const adminHandler = createAdminHandler({ store, env, now: () => currentMs });
  const statusHandler = createStatusHandler({ store, env, now: () => currentMs });

  const loginRes = mockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/login',
      headers: { origin: env.SITE_ORIGIN, 'x-forwarded-for': '198.51.100.5' },
      body: JSON.stringify({ username: 'shic-admin', password: 'shic-secret-pass' }),
    },
    loginRes
  );
  assert.equal(loginRes.statusCode, 200);
  const { csrfToken } = loginRes.json();
  assert.ok(csrfToken);
  const cookieHeader = loginRes.headers['set-cookie'].split(';')[0];

  const meRes = mockRes();
  await adminHandler({ method: 'GET', url: '/api/admin/me', headers: { cookie: cookieHeader } }, meRes);
  assert.equal(meRes.statusCode, 200);
  assert.equal(meRes.json().authenticated, true);
  assert.equal(meRes.json().username, 'shic-admin');

  const getSettingsRes = mockRes();
  await adminHandler({ method: 'GET', url: '/api/admin/settings', headers: { cookie: cookieHeader } }, getSettingsRes);
  assert.equal(getSettingsRes.statusCode, 200);
  assert.equal(getSettingsRes.json().open, true);

  // Reject missing/wrong CSRF
  const noCsrfRes = mockRes();
  await adminHandler(
    {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { origin: env.SITE_ORIGIN, cookie: cookieHeader },
      body: JSON.stringify({ cameraEnabled: false }),
    },
    noCsrfRes
  );
  assert.equal(noCsrfRes.statusCode, 403);

  // Reject invalid time window, invalid calendar date, and unknown keys
  for (const badPayload of [
    { opens: '18:00', closes: '08:00' },
    { closedDates: ['2026-02-30'] },
    { unknownField: true },
  ]) {
    const badRes = mockRes();
    await adminHandler(
      {
        method: 'PUT',
        url: '/api/admin/settings',
        headers: { origin: env.SITE_ORIGIN, cookie: cookieHeader, 'x-admin-csrf': csrfToken },
        body: JSON.stringify(badPayload),
      },
      badRes
    );
    assert.equal(badRes.statusCode, 400);
  }

  // Apply closedDates -> /api/status reports closed_date
  const holidayRes = mockRes();
  await adminHandler(
    {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { origin: env.SITE_ORIGIN, cookie: cookieHeader, 'x-admin-csrf': csrfToken },
      body: JSON.stringify({ closedDates: ['2026-12-14'] }),
    },
    holidayRes
  );
  assert.equal(holidayRes.statusCode, 200);
  assert.equal(holidayRes.json().open, false);
  assert.equal(holidayRes.json().reason, 'closed_date');

  const statusHoliday = mockRes();
  await statusHandler({ method: 'GET', url: '/api/status', headers: {} }, statusHoliday);
  assert.equal(statusHoliday.json().open, false);
  assert.equal(statusHoliday.json().reason, 'closed_date');

  // Apply cameraEnabled: false -> /api/status reports camera_off
  const camOffRes = mockRes();
  await adminHandler(
    {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { origin: env.SITE_ORIGIN, cookie: cookieHeader, 'x-admin-csrf': csrfToken },
      body: JSON.stringify({ cameraEnabled: false, closedDates: [] }),
    },
    camOffRes
  );
  assert.equal(camOffRes.statusCode, 200);
  assert.equal(camOffRes.json().reason, 'camera_off');

  const statusCamOff = mockRes();
  await statusHandler({ method: 'GET', url: '/api/status', headers: {} }, statusCamOff);
  assert.equal(statusCamOff.json().open, false);
  assert.equal(statusCamOff.json().reason, 'camera_off');

  // Logout invalidates session
  const logoutRes = mockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/logout',
      headers: { origin: env.SITE_ORIGIN, cookie: cookieHeader, 'x-admin-csrf': csrfToken },
    },
    logoutRes
  );
  assert.equal(logoutRes.statusCode, 200);

  const afterLogout = mockRes();
  await adminHandler({ method: 'GET', url: '/api/admin/settings', headers: { cookie: cookieHeader } }, afterLogout);
  assert.equal(afterLogout.statusCode, 401);
});
