const $ = (selector) => document.querySelector(selector);
const glass = $('#glass'), pauseButton = $('#pauseBtn'), image = $('#liveImg');
const freshnessBadge = $('#freshnessBadge'), sampleBadge = $('#sampleBadge');
const stockCard = $('#stockCard'), vendingMap = $('#vendingMap');
const cameraSection = $('#cameraSection'), toggleCameraBtn = $('#toggleCameraBtn');

let state = 'idle';
let watchExpiresAt = 0;
let pollIntervalMs = 5000;
let currentFrameToken = '';
let lastLoadedSeq = 0;
let lastCapturedAt = null;
let lastServerAgeBase = null;
let pollTimer = null;
let tickTimer = null;
let swingTimer = null;
let autoPaused = false;
let inFlightFrame = false;

const signs = {
  idle: ['개업 준비중', '현황 확인 전'],
  connecting: ['준비중', '창문 여는 중'],
  live: ['영업중', '지금 보고 있어요'],
  paused: ['잠시 외출', '화면 갱신을 멈췄어요'],
  ended: ['시청 종료', '잠시 쉬어 가요'],
  closed: ['영업 종료', '운영 시간이 아니에요'],
  error: ['잠깐 쉬어요', '카메라 연결 확인 중'],
};

const shades = {
  idle: ['창문을 열어 확인해 보세요', '아래 버튼을 누르면 1분 동안 자판기 안쪽 화면을 실시간으로 볼 수 있어요.', '창문 열어보기', 'watch'],
  paused: ['잠시 외출 중이에요', '데이터를 아끼려고 화면 갱신을 잠깐 멈춰 뒀어요.', '다시 보기', 'watch'],
  ended: ['1분 시청이 끝났어요', '다른 친구들도 볼 수 있게 30초 쉬었다가 다시 열어 주세요.', '다시 열어보기', 'watch'],
  closed: ['지금은 운영 시간이 아니에요', '평일 08:00 ~ 17:00에 자판기 창문이 열려요.', '상태 새로고침', 'status'],
  error: ['카메라 연결이 잠깐 끊겼어요', '자판기 앞 라즈베리 파이가 다시 연결되면 바로 보여 드릴게요.', '다시 확인하기', 'watch'],
};

const pauseIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
const playIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M7 5v14l11-7Z"/></svg>';

function notice(message = '') {
  const el = $('#connectionNotice');
  el.textContent = message;
  el.hidden = !message;
}

function clearTimers() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
}

function formatAge(capturedAt, baseAge) {
  if (Number.isFinite(baseAge)) return baseAge <= 3 ? '방금 확인' : `${baseAge}초 전 확인`;
  if (!capturedAt) return '확인 시각 대기 중';
  const sec = Math.max(0, Math.floor((Date.now() - capturedAt) / 1000));
  return sec <= 3 ? '방금 확인' : `${sec}초 전 확인`;
}

function renderVendingMap(inventory) {
  vendingMap.replaceChildren();
  if (!inventory || !Array.isArray(inventory.rows) || inventory.rows.length === 0) {
    vendingMap.hidden = true;
    return;
  }
  for (const row of inventory.rows) {
    const rowEl = document.createElement('div');
    const colCount = row.slots.length >= 8 ? 'cols-8' : 'cols-4';
    rowEl.className = `vending-row ${colCount}`;

    const floorEl = document.createElement('span');
    floorEl.className = 'vending-floor';
    floorEl.textContent = `${row.floor}단`;
    rowEl.appendChild(floorEl);

    for (const slot of row.slots) {
      const cell = document.createElement('div');
      cell.className = slot.occupied ? 'slot-cell occupied' : 'slot-cell';
      cell.textContent = slot.occupied ? `${slot.id} 빵` : slot.id;
      cell.setAttribute('aria-label', `${slot.id}번 칸 ${slot.occupied ? '빵 있음' : '비어 있음'}`);
      rowEl.appendChild(cell);
    }
    vendingMap.appendChild(rowEl);
  }
  vendingMap.hidden = false;
}

function closedShadeFor(status) {
  if (status?.reason === 'camera_off') {
    return ['카메라가 꺼져 있어요', '관리자가 카메라를 잠시 꺼 두었어요. 운영 재개 후 다시 볼 수 있어요.', '상태 새로고침', 'status'];
  }
  if (status?.reason === 'closed_date') {
    return ['오늘은 휴교일이에요', '휴교일에는 자판기 창문이 열리지 않아요. 다음 등교일에 다시 확인해 주세요.', '상태 새로고침', 'status'];
  }
  return null;
}

function renderInventory(status) {
  if (!status) return;
  if (!status.open) {
    stockCard.dataset.status = 'closed';
    if (status.reason === 'camera_off') {
      $('#stockPill').textContent = '카메라 꺼짐';
      $('#stockHeadline').textContent = '관리자가 카메라를 잠시 꺼 두었어요';
      $('#stockMeta').textContent = '운영 재개 후 다시 확인할 수 있어요.';
    } else if (status.reason === 'closed_date') {
      $('#stockPill').textContent = '휴교일';
      $('#stockHeadline').textContent = '오늘은 휴교일이라 운영하지 않아요';
      $('#stockMeta').textContent = '다음 등교일 평일 운영 시간에 다시 열립니다.';
    } else {
      $('#stockPill').textContent = '운영 종료';
      $('#stockHeadline').textContent = '지금은 자판기 운영 시간이 아니에요';
      $('#stockMeta').textContent = `평일 ${status.policy?.opens || '08:00'} ~ ${status.policy?.closes || '17:00'}에 현황과 카메라가 열립니다.`;
    }
    vendingMap.hidden = true;
    return;
  }
  const ageText = formatAge(status.capturedAt, status.ageSeconds);
  if (status.stale || !status.hasFrame) {
    stockCard.dataset.status = 'stale';
    $('#stockPill').textContent = '연결 대기 중';
    $('#stockHeadline').textContent = '카메라 신호를 기다리고 있어요';
    $('#stockMeta').textContent = status.capturedAt
      ? `마지막 확인: ${new Date(status.capturedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}`
      : '자판기 앞 라즈베리 파이가 연결되면 바로 알려 드려요.';
    renderVendingMap(status.inventory);
    return;
  }

  const inv = status.inventory;
  if (inv && typeof inv.filledCount === 'number') {
    if (inv.available) {
      stockCard.dataset.status = 'available';
      $('#stockPill').textContent = '빵 있음';
      $('#stockHeadline').textContent = `빵 있어요! (약 ${inv.filledCount}칸 남음)`;
      $('#stockMeta').textContent = `${ageText} · 주황색으로 표시된 칸에 빵이 보여요.`;
    } else {
      stockCard.dataset.status = 'empty';
      $('#stockPill').textContent = '품절 가능';
      $('#stockHeadline').textContent = '지금은 빈 칸으로 보여요';
      $('#stockMeta').textContent = `${ageText} · 빛 반사일 수 있으니 카메라로 한 번 더 확인해 보세요.`;
    }
    renderVendingMap(inv);
  } else {
    stockCard.dataset.status = 'available';
    $('#stockPill').textContent = '카메라 연결됨';
    $('#stockHeadline').textContent = '지금 실시간 화면을 볼 수 있어요';
    $('#stockMeta').textContent = `${ageText} · 오른쪽 버튼을 눌러 자판기 안쪽을 바로 확인하세요.`;
    vendingMap.hidden = true;
  }
}

function updateFreshnessBadge() {
  if (state !== 'live') {
    freshnessBadge.hidden = true;
    return;
  }
  const remain = Math.max(0, Math.ceil((watchExpiresAt - Date.now()) / 1000));
  const ageText = formatAge(lastCapturedAt, lastServerAgeBase);
  freshnessBadge.textContent = `${ageText} · 남은 시간 ${remain}초`;
  freshnessBadge.hidden = false;
  $('#signSub').textContent = `${ageText} · ${remain}초 남음`;
}

function setState(next, customShade = null) {
  const changed = state !== next;
  state = next;
  glass.dataset.state = next === 'ended' || next === 'closed' ? 'idle' : next;
  const [title, sub] = signs[next] || signs.idle;
  $('#signTitle').textContent = title;
  $('#signSub').textContent = sub;

  if (changed) {
    const board = $('#signBoard');
    board.classList.remove('swing');
    void board.offsetWidth;
    board.classList.add('swing');
    clearTimeout(swingTimer);
    swingTimer = setTimeout(() => board.classList.remove('swing'), 850);
  }

  const shade = customShade || shades[next];
  if (shade) {
    $('#shadeTitle').textContent = shade[0];
    $('#shadeText').textContent = shade[1];
    $('#shadeBtn').textContent = shade[2];
    $('#shadeBtn').dataset.action = shade[3];
    $('#shadeBtn').disabled = false;
  }

  if (next === 'live') {
    pauseButton.disabled = false;
    pauseButton.innerHTML = `${pauseIcon}잠깐 멈추기`;
  } else {
    pauseButton.disabled = next !== 'paused';
    pauseButton.innerHTML = `${playIcon}다시 보기`;
    freshnessBadge.hidden = true;
    if (next !== 'connecting') sampleBadge.hidden = true;
  }
}

function preloadFrame(seq) {
  if (!seq || seq === lastLoadedSeq || inFlightFrame || !currentFrameToken) return;
  inFlightFrame = true;
  const buffer = new Image();
  buffer.decoding = 'async';
  buffer.onload = () => {
    inFlightFrame = false;
    if (state !== 'live' && state !== 'connecting') return;
    image.src = buffer.src;
    lastLoadedSeq = seq;
    setState('live');
    updateFreshnessBadge();
  };
  buffer.onerror = () => {
    inFlightFrame = false;
    if (state === 'connecting') {
      stopWatching('error', [
        '화면 이미지를 불러오지 못했어요',
        '잠시 뒤에 다시 열어 보기를 눌러 주세요.',
        '다시 확인하기',
        'watch',
      ]);
    }
  };
  buffer.src = `/api/frame?v=${encodeURIComponent(seq)}&k=${encodeURIComponent(currentFrameToken)}`;
}

async function fetchStatus() {
  const response = await fetch('/api/status', { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function stopWatching(nextState = 'paused', customShade = null, automatic = false) {
  clearTimers();
  autoPaused = automatic;
  currentFrameToken = '';
  setState(nextState, customShade);
}

async function pollStatus() {
  if (watchExpiresAt && Date.now() >= watchExpiresAt) {
    stopWatching('ended');
    notice('1분 시청이 끝나 화면을 닫았어요. 30초 뒤에 다시 볼 수 있어요.');
    return;
  }

  try {
    const status = await fetchStatus();
    renderInventory(status);
    if (!status.open) {
      stopWatching('closed', closedShadeFor(status));
      return;
    }
    sampleBadge.hidden = !status.sample;
    lastCapturedAt = status.capturedAt || null;
    lastServerAgeBase = Number.isFinite(status.ageSeconds) ? status.ageSeconds : null;

    if (status.stale || !status.hasFrame) {
      const lastTime = status.capturedAt
        ? new Date(status.capturedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })
        : '기록 없음';
      stopWatching('error', [
        '카메라 연결이 끊겼어요',
        `자판기 앞 파이 응답이 없어요. (마지막 확인: ${lastTime})`,
        '다시 확인하기',
        'watch',
      ]);
      return;
    }

    if (status.frameSeq && status.frameSeq !== lastLoadedSeq) {
      preloadFrame(status.frameSeq);
    } else if (state === 'live') {
      updateFreshnessBadge();
    }
  } catch {
    notice('서버 상태를 확인하지 못했어요. 잠시 후 다시 시도합니다.');
  }
}

async function startWatch() {
  if (location.protocol === 'file:') {
    notice('오프라인 미리보기 파일에서는 서버에 연결할 수 없어요. 배포된 사이트에서 이용해 주세요.');
    return;
  }
  notice('');
  autoPaused = false;
  setState('connecting');
  $('#dimText').textContent = '시청권을 확인하고 창문을 여는 중…';

  try {
    const response = await fetch('/api/watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      credentials: 'same-origin',
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      if (response.status === 429) {
        if (data.reason === 'cooldown') {
          stopWatching('ended', [
            '잠시 쉬어 가는 시간이에요',
            data.message || '잠시 뒤에 다시 열어 볼 수 있어요.',
            '다시 열어보기',
            'watch',
          ]);
        } else {
          stopWatching('ended', [
            '오늘 이용 시간을 모두 썼어요',
            data.message || '내일 다시 자판기를 확인해 주세요.',
            '상태 확인',
            'status',
          ]);
        }
        return;
      }
      if (response.status === 403) {
        stopWatching('closed', [
          data.reason === 'camera_off' ? '카메라가 꺼져 있어요' : '지금은 운영 시간이 아니에요',
          data.message || '운영 시간에 다시 이용해 주세요.',
          '상태 새로고침',
          'status',
        ]);
        return;
      }
      throw new Error(data.message || '시청 시작 실패');
    }

    watchExpiresAt = data.expiresAt || Date.now() + 60000;
    pollIntervalMs = data.pollIntervalMs || 5000;
    currentFrameToken = data.frameToken || '';
    lastLoadedSeq = 0;

    await pollStatus();
    if (state === 'connecting' || state === 'live') {
      clearTimers();
      pollTimer = setInterval(pollStatus, pollIntervalMs);
      tickTimer = setInterval(() => {
        if (watchExpiresAt && Date.now() >= watchExpiresAt) {
          pollStatus();
        } else if (state === 'live') {
          if (Number.isFinite(lastServerAgeBase)) lastServerAgeBase += 1;
          updateFreshnessBadge();
        }
      }, 1000);
    }
  } catch {
    stopWatching('error');
  }
}

async function initStatus() {
  if (location.protocol === 'file:') {
    stockCard.dataset.status = 'stale';
    $('#stockPill').textContent = '미리보기 모드';
    $('#stockHeadline').textContent = '배포된 사이트에서 현황을 볼 수 있어요';
    $('#stockMeta').textContent = '로컬 HTML 파일에서는 서버 현황을 불러오지 못합니다.';
    setState('idle');
    return;
  }
  try {
    const status = await fetchStatus();
    pollIntervalMs = status.policy?.pollIntervalMs || 5000;
    renderInventory(status);
    if (!status.open) {
      setState('closed', closedShadeFor(status));
    } else if (status.stale && status.hasFrame) {
      setState('error');
    } else {
      setState('idle');
    }
  } catch {
    stockCard.dataset.status = 'stale';
    $('#stockPill').textContent = '연결 대기';
    $('#stockHeadline').textContent = '서버 상태를 아직 불러오지 못했어요';
    $('#stockMeta').textContent = '잠시 뒤 [현황 새로고침]을 눌러 다시 확인해 보세요.';
    setState('idle');
  }
}

function setCameraOpen(open) {
  cameraSection.hidden = !open;
  toggleCameraBtn.setAttribute('aria-expanded', String(open));
  toggleCameraBtn.textContent = open ? '카메라 창문 닫기' : '📷 카메라로 직접 보기';
  if (open) {
    startWatch();
  } else {
    stopWatching('paused', null, false);
  }
}

toggleCameraBtn.addEventListener('click', () => {
  setCameraOpen(cameraSection.hidden);
});

$('#refreshStatusBtn').addEventListener('click', () => initStatus());

$('#shadeBtn').addEventListener('click', () => {
  if ($('#shadeBtn').dataset.action === 'status') initStatus();
  else startWatch();
});

$('#refreshBtn').addEventListener('click', () => startWatch());

pauseButton.addEventListener('click', () => {
  if (state === 'paused') startWatch();
  else if (state === 'live') stopWatching('paused', null, false);
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && (state === 'live' || state === 'connecting')) {
    stopWatching('paused', null, true);
  } else if (!document.hidden && autoPaused && state === 'paused' && !cameraSection.hidden) {
    startWatch();
  }
});

window.addEventListener('pagehide', () => {
  if (state === 'live' || state === 'connecting') stopWatching('paused', null, true);
});

$('#fullscreenBtn').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (glass.requestFullscreen) await glass.requestFullscreen();
    else notice('이 브라우저에서는 크게 보기를 지원하지 않아요.');
  } catch {
    notice('크게 보기로 전환할 수 없어요. 브라우저에서 다시 시도해 주세요.');
  }
});

document.addEventListener('fullscreenchange', () => {
  $('#fullscreenLabel').textContent = document.fullscreenElement ? '작게 보기' : '크게 보기';
});

setState('idle');
initStatus();
