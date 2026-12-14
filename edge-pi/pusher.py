"""v4 HTTPS Push uploader for Raspberry Pi 5 + Logitech Brio 300.

Captures Full HD frames, applies optional ROI crop (privacy + size reduction),
detects visual changes via MotionGate (uploads only when changed, otherwise sends
lightweight heartbeats), sleeps outside KST operating hours, and auto-reopens the
camera with exponential backoff on USB errors (never falls back to synthetic frames).
"""
import argparse
import base64
from contextlib import suppress
from datetime import datetime, timedelta, timezone
import json
import os
import signal
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import Request, urlopen

import cv2
import numpy as np

from camera_preview import CameraSource, FrameStream, SampleSource
from vision import SlotDetector, TemporalMedianFilter, load_baseline, parse_quad, warp_vending_glass

KST = timezone(timedelta(hours=9))


def parse_crop(spec):
    """Parse 'x,y,w,h' as normalized ratios (all <= 1.0) or pixel integers."""
    if not spec or not str(spec).strip():
        return None
    parts = [p.strip() for p in str(spec).split(',')]
    if len(parts) != 4:
        raise ValueError('crop은 x,y,w,h 4개의 숫자여야 합니다')
    try:
        values = [float(p) for p in parts]
    except ValueError as error:
        raise ValueError('crop 값이 숫자가 아닙니다') from error
    x, y, w, h = values
    if x < 0 or y < 0 or w <= 0 or h <= 0:
        raise ValueError('crop 좌표는 0 이상, 너비/높이는 0보다 커야 합니다')
    if all(v <= 1.0 for v in values):
        if x + w > 1.0001 or y + h > 1.0001:
            raise ValueError('비율 crop의 합은 1.0을 넘을 수 없습니다')
        return ('ratio', x, y, w, h)
    return ('pixel', int(round(x)), int(round(y)), int(round(w)), int(round(h)))


def apply_crop(frame, crop):
    """Safely slice a BGR frame to the vending glass ROI."""
    if frame is None or frame.size == 0:
        raise ValueError('빈 프레임은 자를 수 없습니다')
    if crop is None:
        return frame
    height, width = frame.shape[:2]
    mode, x, y, w, h = crop
    if mode == 'ratio':
        x0 = max(0, min(width - 16, int(round(x * width))))
        y0 = max(0, min(height - 16, int(round(y * height))))
        x1 = min(width, max(x0 + 16, int(round((x + w) * width))))
        y1 = min(height, max(y0 + 16, int(round((y + h) * height))))
    else:
        x0 = max(0, min(width - 16, x))
        y0 = max(0, min(height - 16, y))
        x1 = min(width, max(x0 + 16, x0 + w))
        y1 = min(height, max(y0 + 16, y0 + h))
    return frame[y0:y1, x0:x1]


class MotionGate:
    """Upload only when the scene changes; emit heartbeats while idle."""

    def __init__(self, threshold=3.0, min_interval=2.0, heartbeat_interval=30.0):
        self.threshold = float(threshold)
        self.min_interval = float(min_interval)
        self.heartbeat_interval = float(heartbeat_interval)
        self._last_thumb = None
        self._last_upload_at = None
        self._last_heartbeat_at = None

    @staticmethod
    def _thumbnail(frame):
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY) if frame.ndim == 3 else frame
        return cv2.resize(gray, (160, 90), interpolation=cv2.INTER_AREA).astype(np.int16)

    def decide(self, frame, now=None):
        now = time.monotonic() if now is None else float(now)
        thumb = self._thumbnail(frame)
        if self._last_thumb is None or self._last_upload_at is None:
            self._last_thumb = thumb
            self._last_upload_at = now
            self._last_heartbeat_at = now
            return 'upload'

        elapsed_upload = now - self._last_upload_at
        if elapsed_upload < self.min_interval:
            return 'skip'

        mad = float(np.mean(np.abs(thumb - self._last_thumb)))
        if mad >= self.threshold:
            self._last_thumb = thumb
            self._last_upload_at = now
            self._last_heartbeat_at = now
            return 'upload'

        last_beat = self._last_heartbeat_at if self._last_heartbeat_at is not None else self._last_upload_at
        if now - last_beat >= self.heartbeat_interval:
            self._last_heartbeat_at = now
            return 'heartbeat'
        return 'skip'


def _parse_hhmm(value):
    hour, minute = value.split(':')
    return int(hour) * 60 + int(minute)


def is_operating_window_kst(now_utc=None, weekdays=(1, 2, 3, 4, 5), opens='07:55', closes='17:05'):
    """Check whether current KST time falls inside the camera capture window."""
    if now_utc is None:
        now_utc = datetime.now(timezone.utc)
    elif now_utc.tzinfo is None:
        now_utc = now_utc.replace(tzinfo=timezone.utc)
    kst = now_utc.astimezone(KST)
    if kst.isoweekday() not in weekdays:
        return False
    current_minutes = kst.hour * 60 + kst.minute
    return _parse_hhmm(opens) <= current_minutes <= _parse_hhmm(closes)


def _validate_upload_url(upload_url):
    parsed = urlsplit(upload_url)
    is_local = parsed.hostname in {'127.0.0.1', 'localhost', '[::1]'}
    if parsed.scheme != 'https' and not (parsed.scheme == 'http' and is_local):
        raise ValueError('업로드 주소는 HTTPS(또는 로컬 테스트 HTTP)여야 합니다')
    return parsed


def _encode_inventory_header(inventory):
    if not inventory:
        return None
    raw = json.dumps(inventory, separators=(',', ':'), ensure_ascii=True).encode('utf-8')
    return base64.b64encode(raw).decode('ascii')


def push_frame(upload_url, token, jpeg_bytes, *, width, height, sample=False,
               captured_at=None, inventory=None, timeout=10):
    parsed = _validate_upload_url(upload_url)
    if not token:
        raise ValueError('장치 인증 토큰(BREAD_DEVICE_TOKEN)이 필요합니다')
    captured = int(time.time() * 1000) if captured_at is None else int(captured_at)
    headers = {
        'Authorization': f'Bearer {token}',
        'Content-Type': 'image/jpeg',
        'X-Frame-Width': str(int(width)),
        'X-Frame-Height': str(int(height)),
        'X-Bread-Sample': 'true' if sample else 'false',
        'X-Captured-At': str(captured),
    }
    encoded_inventory = _encode_inventory_header(inventory)
    if encoded_inventory:
        headers['X-Bread-Inventory'] = encoded_inventory
    req = Request(urlunsplit(parsed), data=jpeg_bytes, headers=headers, method='POST')
    with urlopen(req, timeout=timeout) as resp:
        return resp.status, resp.read()


def push_heartbeat(upload_url, token, *, captured_at=None, inventory=None, timeout=10):
    parsed = _validate_upload_url(upload_url)
    if not token:
        raise ValueError('장치 인증 토큰(BREAD_DEVICE_TOKEN)이 필요합니다')
    query = f'{parsed.query}&heartbeat=1' if parsed.query else 'heartbeat=1'
    beat_url = urlunsplit((parsed.scheme, parsed.netloc, parsed.path, query, ''))
    captured = int(time.time() * 1000) if captured_at is None else int(captured_at)
    headers = {
        'Authorization': f'Bearer {token}',
        'Content-Type': 'application/json',
        'X-Captured-At': str(captured),
    }
    encoded_inventory = _encode_inventory_header(inventory)
    if encoded_inventory:
        headers['X-Bread-Inventory'] = encoded_inventory
    req = Request(beat_url, data=b'{}', headers=headers, method='POST')
    with urlopen(req, timeout=timeout) as resp:
        return resp.status, resp.read()


class PusherRunner:
    """Resilient loop with auto-reopen backoff and night sleep."""

    BACKOFF_STEPS = (3.0, 10.0, 30.0)

    def __init__(self, *, upload_url, token, source_factory, gate, crop=None, quad=None,
                 median_filter=None, detector=None,
                 quality=82, denoise=False, sample=False, always_on=False,
                 opens='07:55', closes='17:05', weekdays=(1, 2, 3, 4, 5),
                 sleep_fn=time.sleep, clock_fn=time.monotonic, now_fn=lambda: datetime.now(timezone.utc),
                 push_frame_fn=push_frame, push_heartbeat_fn=push_heartbeat):
        self.upload_url = upload_url
        self.token = token
        self.source_factory = source_factory
        self.gate = gate
        self.crop = crop
        self.quad = quad
        self.median_filter = median_filter
        self.detector = detector
        self.quality = quality
        self.denoise = denoise
        self.sample = sample
        self.always_on = always_on
        self.opens = opens
        self.closes = closes
        self.weekdays = weekdays
        self.sleep_fn = sleep_fn
        self.clock_fn = clock_fn
        self.now_fn = now_fn
        self.push_frame_fn = push_frame_fn
        self.push_heartbeat_fn = push_heartbeat_fn
        self._source = None
        self._failures = 0
        self._last_filled_count = None

    def _close_source(self):
        if self._source is not None:
            with suppress(Exception):
                self._source.close()
            self._source = None

    def step(self):
        """Run one capture-and-push iteration. Returns True if active, False if sleeping/recovering."""
        if not self.always_on and not is_operating_window_kst(
                self.now_fn(), weekdays=self.weekdays, opens=self.opens, closes=self.closes):
            self._close_source()
            self.sleep_fn(30.0)
            return False

        try:
            if self._source is None:
                self._source = self.source_factory()
            frame = self._source.read()
            processed = warp_vending_glass(frame, self.quad) if self.quad else apply_crop(frame, self.crop)
            self._failures = 0
        except Exception as error:
            self._close_source()
            delay = self.BACKOFF_STEPS[min(self._failures, len(self.BACKOFF_STEPS) - 1)]
            self._failures += 1
            print(f'[SHIC Pusher] 카메라 오류({error}) — {delay:.0f}초 후 재연결합니다.', file=sys.stderr, flush=True)
            self.sleep_fn(delay)
            return False

        clean = self.median_filter.push(processed) if self.median_filter is not None else processed
        inventory = self.detector.analyze(clean) if self.detector is not None else None

        action = self.gate.decide(clean, now=self.clock_fn())
        try:
            if action == 'upload':
                jpeg, width, height = FrameStream.encode(clean, self.quality, self.denoise)
                self.push_frame_fn(self.upload_url, self.token, jpeg,
                                   width=width, height=height, sample=self.sample, inventory=inventory)
                if inventory is not None:
                    self._last_filled_count = inventory['filledCount']
            elif action == 'heartbeat':
                self.push_heartbeat_fn(self.upload_url, self.token, inventory=inventory)
                if inventory is not None:
                    self._last_filled_count = inventory['filledCount']
        except (HTTPError, URLError, OSError) as error:
            print(f'[SHIC Pusher] 서버 전송 일시 실패({error}) — 다음 주기에 재시도합니다.', file=sys.stderr, flush=True)
        return True

    def run(self, stop_event):
        try:
            while not stop_event.is_set():
                active = self.step()
                if active:
                    self.sleep_fn(0.5)
        finally:
            self._close_source()


def parse_args():
    parser = argparse.ArgumentParser(description='재빵소 v4 라즈베리 파이 HTTPS Push 업로더')
    parser.add_argument('--upload-url', default=os.environ.get('BREAD_UPLOAD_URL', ''),
                        help='Vercel 업로드 URL (예: https://site.vercel.app/api/device/frame)')
    parser.add_argument('--device-token', default=os.environ.get('BREAD_DEVICE_TOKEN', ''),
                        help='장치 인증 토큰 (미지정 시 BREAD_DEVICE_TOKEN 환경 변수)')
    parser.add_argument('--camera-backend', choices=['opencv', 'picamera2'], default='opencv')
    parser.add_argument('--camera-index', type=int, default=0)
    parser.add_argument('--width', type=int, default=1920)
    parser.add_argument('--height', type=int, default=1080)
    parser.add_argument('--fps', type=int, default=30)
    parser.add_argument('--quality', type=int, default=82)
    parser.add_argument('--denoise', action='store_true')
    parser.add_argument('--crop', default=os.environ.get('BREAD_CROP', ''),
                        help='자판기 유리창 ROI (예: 0.15,0.05,0.70,0.90 또는 픽셀 x,y,w,h)')
    parser.add_argument('--quad', default=os.environ.get('BREAD_QUAD', ''),
                        help='4점 원근 보정 좌표 (좌상;우상;우하;좌하)')
    parser.add_argument('--baseline', default=os.environ.get('BREAD_BASELINE', ''),
                        help='빈 자판기 기준 이미지 경로 (선택)')
    parser.add_argument('--no-detect', action='store_true', help='칸별 빵 유무 자동 판별 비활성화')
    parser.add_argument('--motion-threshold', type=float, default=3.0)
    parser.add_argument('--min-interval', type=float, default=2.0)
    parser.add_argument('--heartbeat-interval', type=float, default=60.0)
    parser.add_argument('--always-on', action='store_true', help='운영시간 외 야간 슬립 비활성화')
    parser.add_argument('--sample', action='store_true', help='합성 테스트 영상 전송 (실제 카메라 아님)')
    args = parser.parse_args()
    if not args.upload_url:
        parser.error('--upload-url 또는 BREAD_UPLOAD_URL 환경 변수가 필요합니다')
    if not args.device_token:
        parser.error('--device-token 또는 BREAD_DEVICE_TOKEN 환경 변수가 필요합니다')
    return args


def main():
    args = parse_args()
    crop = parse_crop(args.crop) if args.crop else None
    quad = parse_quad(args.quad) if args.quad else None
    baseline = load_baseline(args.baseline) if args.baseline else None
    median_filter = TemporalMedianFilter(window=5)
    detector = None if args.no_detect else SlotDetector(baseline=baseline)
    stop_event = _StopEvent()

    def handle_signal(*_):
        stop_event.set()

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    def make_source():
        return SampleSource(args.width, args.height) if args.sample else CameraSource(
            args.camera_backend, args.width, args.height, args.fps, args.camera_index)

    gate = MotionGate(threshold=args.motion_threshold,
                      min_interval=args.min_interval,
                      heartbeat_interval=args.heartbeat_interval)
    runner = PusherRunner(upload_url=args.upload_url, token=args.device_token,
                          source_factory=make_source, gate=gate, crop=crop, quad=quad,
                          median_filter=median_filter, detector=detector,
                          quality=args.quality, denoise=args.denoise,
                          sample=args.sample, always_on=args.always_on)
    print(f'[SHIC Pusher] 시작: {args.upload_url} (quad={"사용" if quad else "미사용"}, '
          f'crop={"사용" if crop else "전체"}, 판별={"켜짐" if detector else "꺼짐"}, '
          f'품질={args.quality}, 최소주기={args.min_interval}s)', flush=True)
    runner.run(stop_event)
    return 0


class _StopEvent:
    def __init__(self):
        self._stopped = False

    def set(self):
        self._stopped = True

    def is_set(self):
        return self._stopped


if __name__ == '__main__':
    raise SystemExit(main())
