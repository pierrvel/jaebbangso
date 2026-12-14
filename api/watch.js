import { randomBytes } from 'node:crypto';
import { getStore } from './_lib/store.js';
import {
  createFrameToken,
  formatViewerCookie,
  getKstParts,
  getLatestMeta,
  getPolicy,
  hashViewerId,
  isOpenNow,
  isSameOrigin,
  parseCookies,
  readRawBody,
  sendJson,
} from './_lib/policy.js';

export function createWatchHandler(deps = {}) {
  return async function handler(req, res) {
    const env = deps.env || process.env;
    const store = deps.store || getStore(env);
    const now = deps.now || (() => Date.now());
    const noStore = { 'Cache-Control': 'no-store' };

    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, message: 'Method Not Allowed' }, noStore);
    }
    if (!isSameOrigin(req, env.SITE_ORIGIN)) {
      return sendJson(res, 403, { ok: false, reason: 'forbidden_origin', message: '허용되지 않은 요청 출처입니다.' }, noStore);
    }

    let rawBody;
    try {
      rawBody = await readRawBody(req, 1024);
    } catch {
      return sendJson(res, 400, { ok: false, message: '잘못된 요청 본문입니다.' }, noStore);
    }
    const textBody = rawBody.toString('utf8').trim();
    if (textBody.length > 0) {
      try {
        const parsed = JSON.parse(textBody);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length > 0) {
          return sendJson(res, 400, { ok: false, message: '클라이언트는 시청 설정이나 주소를 지정할 수 없습니다.' }, noStore);
        }
      } catch {
        return sendJson(res, 400, { ok: false, message: '올바른 빈 JSON 요청만 허용됩니다.' }, noStore);
      }
    }

    const currentMs = now();
    const policy = await getPolicy(store, env, currentMs);
    const { open, reason } = isOpenNow(policy, new Date(currentMs));
    if (!open) {
      const msg = reason === 'camera_off' ? '카메라가 현재 꺼져 있어요.' : '지금은 재빵소 운영 시간이 아니에요.';
      return sendJson(res, 403, { ok: false, reason, message: msg }, noStore);
    }

    const cookies = parseCookies(req.headers?.cookie);
    let viewerId = cookies.jb_vid;
    const extraHeaders = { ...noStore };
    if (!viewerId || viewerId.length < 16) {
      viewerId = randomBytes(24).toString('hex');
      const isHttps = req.headers?.['x-forwarded-proto'] === 'https' || Boolean(env.SITE_ORIGIN?.startsWith('https://'));
      extraHeaders['Set-Cookie'] = formatViewerCookie(viewerId, isHttps);
    }

    const viewerHash = hashViewerId(viewerId, env.WATCH_TOKEN_SECRET);
    const { dateStr } = getKstParts(new Date(currentMs));
    const activeKey = `jb:viewer:${viewerHash}:active`;
    const cooldownKey = `jb:viewer:${viewerHash}:cooldown`;
    const dailyKey = `jb:viewer:${viewerHash}:daily:${dateStr}`;

    const meta = await getLatestMeta(store, currentMs);

    // 1) Keep existing expiration if user refreshes while watch ticket is still active.
    const existingActiveExp = Number(await store.get(activeKey));
    if (existingActiveExp && existingActiveExp > currentMs) {
      const usedDaily = Number(await store.get(dailyKey)) || 0;
      return sendJson(
        res,
        200,
        {
          ok: true,
          expiresAt: existingActiveExp,
          remainingSeconds: Math.max(1, Math.ceil((existingActiveExp - currentMs) / 1000)),
          remainingDailySeconds: Math.max(0, policy.dailySeconds - usedDaily),
          cooldownSeconds: policy.cooldownSeconds,
          pollIntervalMs: policy.pollIntervalMs,
          frameSeq: meta?.seq || 0,
          frameToken: createFrameToken(currentMs, env.WATCH_TOKEN_SECRET),
        },
        extraHeaders
      );
    }

    // 2) Check cooldown after previous watch ended.
    const cooldownUntil = Number(await store.get(cooldownKey));
    if (cooldownUntil && cooldownUntil > currentMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((cooldownUntil - currentMs) / 1000));
      return sendJson(
        res,
        429,
        {
          ok: false,
          reason: 'cooldown',
          retryAfterSeconds,
          message: `잠시 쉬는 중이에요. ${retryAfterSeconds}초 뒤에 다시 볼 수 있어요.`,
        },
        extraHeaders
      );
    }

    // 3) Check anonymous cookie daily budget.
    const usedDaily = Number(await store.get(dailyKey)) || 0;
    if (usedDaily + policy.watchSeconds > policy.dailySeconds) {
      return sendJson(
        res,
        429,
        {
          ok: false,
          reason: 'daily_limit',
          remainingDailySeconds: 0,
          message: '오늘 볼 수 있는 시간을 모두 사용했어요. 내일 다시 이용해 주세요.',
        },
        extraHeaders
      );
    }

    const nextDaily = usedDaily + policy.watchSeconds;
    const expiresAt = currentMs + policy.watchSeconds * 1000;
    const nextCooldownUntil = expiresAt + policy.cooldownSeconds * 1000;

    await store.set(dailyKey, String(nextDaily), { ex: 86400 });
    await store.set(activeKey, String(expiresAt), { ex: policy.watchSeconds });
    await store.set(cooldownKey, String(nextCooldownUntil), { ex: policy.watchSeconds + policy.cooldownSeconds });

    return sendJson(
      res,
      200,
      {
        ok: true,
        expiresAt,
        remainingSeconds: policy.watchSeconds,
        remainingDailySeconds: Math.max(0, policy.dailySeconds - nextDaily),
        cooldownSeconds: policy.cooldownSeconds,
        pollIntervalMs: policy.pollIntervalMs,
        frameSeq: meta?.seq || 0,
        frameToken: createFrameToken(currentMs, env.WATCH_TOKEN_SECRET),
      },
      extraHeaders
    );
  };
}

export default createWatchHandler();
