import { getStore } from './_lib/store.js';
import { getLatestMeta, getPolicy, isOpenNow, sendJson } from './_lib/policy.js';

export function createStatusHandler(deps = {}) {
  return async function handler(req, res) {
    const env = deps.env || process.env;
    const store = deps.store || getStore(env);
    const now = deps.now || (() => Date.now());

    if (req.method !== 'GET') {
      return sendJson(res, 405, { ok: false, message: 'Method Not Allowed' }, { 'Cache-Control': 'no-store' });
    }

    const parsedUrl = new URL(req.url || '/api/status', 'https://jaebbangso.local');
    if (parsedUrl.search && parsedUrl.search.length > 0) {
      return sendJson(
        res,
        400,
        { ok: false, reason: 'query_not_allowed', message: '상태 조회에는 쿼리 파라미터를 사용할 수 없습니다.' },
        { 'Cache-Control': 'public, max-age=60, s-maxage=3600' }
      );
    }

    const currentMs = now();
    const policy = await getPolicy(store, env, currentMs);
    const { open, reason } = isOpenNow(policy, new Date(currentMs));
    const meta = await getLatestMeta(store, currentMs);

    const lastSeenAt = meta?.lastSeenAt || null;
    const capturedAt = meta?.capturedAt || null;
    const ageSeconds = lastSeenAt ? Math.max(0, Math.floor((currentMs - lastSeenAt) / 1000)) : null;
    const stale = !meta || ageSeconds === null || ageSeconds > policy.staleSeconds;

    return sendJson(
      res,
      200,
      {
        ok: true,
        open,
        cameraEnabled: policy.cameraEnabled,
        reason,
        hasFrame: Boolean(meta?.seq),
        frameSeq: meta?.seq || 0,
        capturedAt,
        lastSeenAt,
        ageSeconds,
        stale,
        width: meta?.width || 0,
        height: meta?.height || 0,
        sample: Boolean(meta?.sample),
        inventory: meta?.inventory || null,
        policy: {
          opens: policy.opens,
          closes: policy.closes,
          weekdays: policy.weekdays,
          watchSeconds: policy.watchSeconds,
          dailySeconds: policy.dailySeconds,
          cooldownSeconds: policy.cooldownSeconds,
          staleSeconds: policy.staleSeconds,
          pollIntervalMs: policy.pollIntervalMs,
        },
      },
      {
        'Cache-Control': 'public, s-maxage=5, stale-while-revalidate=5',
      }
    );
  };
}

export default createStatusHandler();
