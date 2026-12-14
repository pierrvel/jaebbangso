import { getStore } from './_lib/store.js';
import { getPolicy, isOpenNow, sendJson, verifyFrameToken } from './_lib/policy.js';

const FRAME_LRU_MAX = 3;
const frameLruByStore = new WeakMap();

function getCachedFrame(store, seq) {
  if (!store || typeof store !== 'object') return null;
  const map = frameLruByStore.get(store);
  if (!map || !map.has(seq)) return null;
  const buf = map.get(seq);
  map.delete(seq);
  map.set(seq, buf);
  return buf;
}

function setCachedFrame(store, seq, buf) {
  if (!store || typeof store !== 'object') return;
  let map = frameLruByStore.get(store);
  if (!map) {
    map = new Map();
    frameLruByStore.set(store, map);
  }
  if (map.has(seq)) map.delete(seq);
  else if (map.size >= FRAME_LRU_MAX) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(seq, buf);
}

export function createFrameHandler(deps = {}) {
  return async function handler(req, res) {
    const env = deps.env || process.env;
    const store = deps.store || getStore(env);
    const now = deps.now || (() => Date.now());
    const noStore = { 'Cache-Control': 'no-store' };

    if (req.method !== 'GET') {
      return sendJson(res, 405, { ok: false, message: 'Method Not Allowed' }, noStore);
    }

    const secFetchSite = req.headers?.['sec-fetch-site'];
    if (secFetchSite === 'cross-site') {
      return sendJson(res, 403, { ok: false, message: '외부 사이트에서는 이미지를 불러올 수 없습니다.' }, noStore);
    }

    const parsedUrl = new URL(req.url || '/api/frame', 'https://jaebbangso.local');
    for (const key of parsedUrl.searchParams.keys()) {
      if (key !== 'v' && key !== 'k') {
        return sendJson(res, 400, { ok: false, reason: 'invalid_query', message: '허용되지 않은 쿼리 파라미터입니다.' }, noStore);
      }
    }

    const versionParam = parsedUrl.searchParams.get('v');
    if (!versionParam || !/^[1-9]\d{0,9}$/.test(versionParam)) {
      return sendJson(res, 400, { ok: false, message: '유효하지 않은 프레임 번호입니다.' }, noStore);
    }

    const currentMs = now();
    const frameToken = parsedUrl.searchParams.get('k');
    if (!frameToken || !verifyFrameToken(frameToken, currentMs, env.WATCH_TOKEN_SECRET)) {
      return sendJson(res, 403, { ok: false, reason: 'watch_required', message: '창문 열어보기(시청권)를 먼저 눌러 주세요.' }, noStore);
    }

    const policy = await getPolicy(store, env, currentMs);
    const { open, reason } = isOpenNow(policy, new Date(currentMs));
    if (!open) {
      return sendJson(res, 503, { ok: false, reason, message: '운영 시간이 아니거나 카메라가 꺼져 있습니다.' }, noStore);
    }

    const seq = Number(versionParam);
    let jpegBuffer = getCachedFrame(store, seq);
    if (!jpegBuffer) {
      const base64Frame = await store.get(`jb:frame:${seq}`);
      if (!base64Frame) {
        return sendJson(res, 404, { ok: false, message: '해당 프레임이 만료되었거나 존재하지 않습니다.' }, noStore);
      }
      jpegBuffer = Buffer.from(base64Frame, 'base64');
      setCachedFrame(store, seq, jpegBuffer);
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Length', String(jpegBuffer.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Seq', String(seq));
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=120, immutable');
    res.end(jpegBuffer);
  };
}

export default createFrameHandler();
