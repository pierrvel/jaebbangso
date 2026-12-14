# 재빵소 (Jaebbangso) · SHIC v4 최종 아키텍처 명세서

작성 기준일: 2026-12-13  
소속: 동아리 SHIC (고등학교 동아리 3인 개발팀)  
구현 상태: **v4 핵심 코드(라즈베리 파이 Push 업로더 · Vercel Serverless API · Upstash Redis 저장소 · 학생용 웹 화면 · 단위/보안 테스트) 구현 및 로컬 검증 완료** (학교 현장 배포·실장비 연동 대기)

---

## 1. v4 최종 시스템 구조 (터널 제거 · HTTPS Push + 변화 감지 + 불변 CDN 캐시)

```text
[교내 Raspberry Pi 5 + Logitech Brio 300] (edge-pi/pusher.py)
   ├─ 1) 자판기 유리창 ROI Crop (초상권 차단 + JPEG 크기 35% 절감)
   ├─ 2) MotionGate 변화 감지 (변화 있을 때만 최소 2초 간격 전송, 정지 시 60초 생존신고)
   ├─ 3) KST 운영시간 외 자동 슬립 + USB 오류 시 지수 백오프(3s→10s→30s) 재연결
   │
   └── HTTPS POST (Authorization: Bearer <BREAD_DEVICE_TOKEN>) ──▶ [Vercel /api/device/frame]
                                                                            │
                                                                    [Upstash Redis]
                                                                    (jb:frame:{seq}, jb:latest_meta,
                                                                     jb:viewer:* 시청/일일/쿨다운)
                                                                            │
[전교생 브라우저] (web-dashboard/src/shopfront.js)                          │
   ├─ 1) GET /api/status (5초마다, s-maxage=5 CDN 캐시, 쿼리 우회 차단) ◀─────────┘
   ├─ 2) POST /api/watch (1회 60초, 일일 300초, 쿨다운 30초, 버킷 frameToken 발급)
   └─ 3) frameSeq 바뀐 경우에만 GET /api/frame?v=<seq>&k=<frameToken> (immutable CDN 캐시)
```

### 왜 이 구조가 최고효율인가?
1. **Cloudflare Tunnel 완전 제거:** 파이로 들어오는 외부 연결(인바운드)이 없으므로 학교 와이파이 방화벽 문제와 `trycloudflare.com` 주소 변경 이슈가 사라집니다. 플랫폼도 **Vercel + Upstash Redis 2개**로 단순화됩니다.
2. **변화 감지 + 불변 캐시(`?v=frameSeq`):** 학생이 한 명도 보고 있어도 수업 시간처럼 변화가 없으면 파이가 이미지를 올리지 않습니다(30초 생존신고만 전송). 화면이 바뀌어 `seq`가 증가하면, 전교생이 똑같은 `/api/frame?v=<seq>`를 요청하므로 **Vercel Edge CDN 캐시 히트율 100%**가 보장되며, 화면 변화가 없으면 이미지 재다운로드가 **0바이트**입니다.
3. **헛걸음 방지(Stale 90초 경고):** 모든 프레임에 촬영/수신 시각을 기록해 화면 우측 상단에 `방금 확인 (N초 전)`을 띄우고, 파이 생존신고가 `90초` 이상 끊기면 즉시 경고 화면으로 전환합니다.
4. **초상권 보호(ROI Crop):** `BREAD_CROP` 설정으로 자판기 유리창 내부만 잘라 전송해 지나가는 학생 얼굴 노출을 원천 차단합니다.

---

## 2. 구현된 파일 및 역할

### 2.1 라즈베리 파이 송출기 (`edge-pi/`)
- [edge-pi/vision.py](file:///c:/Users/dugi/Desktop/자판기/edge-pi/vision.py): v4.5 영상 보정 및 랜덤 빵 유무 판별 (`parse_quad`/`warp_vending_glass` 4점 원근 보정, `TemporalMedianFilter` 반사 억제, `SlotDetector` 6단 28칸 CIE LAB 색차 기반 빵 유무 판별 및 선택적 빈 자판기 `baseline` 비교).
- [edge-pi/pusher.py](file:///c:/Users/dugi/Desktop/자판기/edge-pi/pusher.py): v4 HTTPS Push 메인 데몬 (`parse_crop`, `apply_crop`, `MotionGate`, `is_operating_window_kst`, `push_frame`, `push_heartbeat`, `PusherRunner`, `X-Bread-Inventory` 헤더 전송).
- [edge-pi/camera_preview.py](file:///c:/Users/dugi/Desktop/자판기/edge-pi/camera_preview.py): 설치 시 화각(`crop`)·화질·FPS를 LAN에서 눈으로 확인하는 로컬 점검기(`8081`).
- [edge-pi/camera.env.example](file:///c:/Users/dugi/Desktop/자판기/edge-pi/camera.env.example): `BREAD_UPLOAD_URL`, `BREAD_DEVICE_TOKEN`, `BREAD_CROP` 설정 예시.
- [scripts/run-pusher.sh](file:///c:/Users/dugi/Desktop/자판기/scripts/run-pusher.sh) · [docs/systemd/jaebbangso-pusher.service](file:///c:/Users/dugi/Desktop/자판기/docs/systemd/jaebbangso-pusher.service): 파이 부팅 시 자동 실행·자동 재시작 서비스.

### 2.2 Vercel Serverless API & Upstash Redis (`api/`)
- [vercel.json](file:///c:/Users/dugi/Desktop/자판기/vercel.json) · [package.json](file:///c:/Users/dugi/Desktop/자판기/package.json): Vercel 빌드/보안 헤더 및 테스트 스크립트.
- [api/_lib/store.js](file:///c:/Users/dugi/Desktop/자판기/api/_lib/store.js): `UpstashStore` (REST API) 및 로컬/테스트용 TTL `MemoryStore`.
- [api/_lib/policy.js](file:///c:/Users/dugi/Desktop/자판기/api/_lib/policy.js): KST 운영 시간, 익명 쿠키 해시, 동일 출처 검증, 상수 시간 토큰 비교.
- [api/device/frame.js](file:///c:/Users/dugi/Desktop/자판기/api/device/frame.js): `POST /api/device/frame` — 토큰 검증 후 JPEG(최대 512 KiB) 저장 및 `?heartbeat=1` 생존신고 처리.
- [api/status.js](file:///c:/Users/dugi/Desktop/자판기/api/status.js): `GET /api/status` — `s-maxage=5` CDN 캐시·인메모리 정책/메타 캐싱·임의 쿼리(`?t=`) `400` 차단·`stale`(150초) 반환.
- [api/watch.js](file:///c:/Users/dugi/Desktop/자판기/api/watch.js): `POST /api/watch` — 빈 JSON 요청만 허용, 익명 `HttpOnly` 쿠키 기반 1회 60초·일일 300초·쿨다운 30초 제어 및 2분 버킷 `frameToken` 발급.
- [api/frame.js](file:///c:/Users/dugi/Desktop/자판기/api/frame.js): `GET /api/frame?v=<seq>&k=<frameToken>` — `k` 버킷 토큰 검증·`cross-site`/임의 쿼리 차단 및 `immutable` 캐시 응답.
- [api/_lib/adminAuth.js](file:///c:/Users/dugi/Desktop/자판기/api/_lib/adminAuth.js) · [scripts/hash-admin-password.mjs](file:///c:/Users/dugi/Desktop/자판기/scripts/hash-admin-password.mjs): Node `scrypt` 비밀번호 검증·세션 쿠키(`jb_admin`)·CSRF·로그인 시도 제한·설정 스키마 검증.
- [api/admin/[...slug].js](file:///c:/Users/dugi/Desktop/자판기/api/admin/%5B...slug%5D.js): `/api/admin/me`, `/api/admin/login`, `/api/admin/logout`, `/api/admin/settings`(Redis `jb:settings` 조회/저장) 처리.

### 2.3 학생용 웹 화면 & 관리자 페이지 (`web-dashboard/`)
- [web-dashboard/index.html](file:///c:/Users/dugi/Desktop/자판기/web-dashboard/index.html), [src/shopfront.css](file:///c:/Users/dugi/Desktop/자판기/web-dashboard/src/shopfront.css), [src/shopfront.js](file:///c:/Users/dugi/Desktop/자판기/web-dashboard/src/shopfront.js)
- 기본 화면에서 이미지 전송 없이 **'빵 있어요! (약 N칸 남음)'** 상태 배너와 **6단 미니 자판기 맵(60~10번대)** 표시 (`camera_off`, `closed_date`, `closed_hours` 사유별 안내 구분).
- **`[📷 카메라로 직접 보기]`** 버튼을 눌렀을 때만 카메라 창문이 펼쳐져 `POST /api/watch` 후 2초마다 `GET /api/status` 확인 → `frameSeq` 변경 시에만 `Image()` 더블버퍼링으로 `/api/frame?v=<seq>` 교체, 탭 이탈 시 즉시 중지.
- 카메라 주소 변경 모달(`settingsDialog`)·`localStorage` 완전 제거(구 `cameraConnection.js`는 `legacy/` 격리).
- [web-dashboard/admin.html](file:///c:/Users/dugi/Desktop/자판기/web-dashboard/admin.html), [src/admin.css](file:///c:/Users/dugi/Desktop/자판기/web-dashboard/src/admin.css), [src/admin.js](file:///c:/Users/dugi/Desktop/자판기/web-dashboard/src/admin.js): 학생 화면과 분리된 `/admin` 전용 관리자 페이지(`noindex, nofollow`, 카메라 전원·운영 모드·요일·시간·휴교일·시청 제한 관리).

---

## 3. 서버 전용 환경 변수 (`VITE_*` 금지)

| 변수명 | 필수 여부 | 설명 |
| --- | --- | --- |
| `UPSTASH_REDIS_REST_URL` | 배포 시 필수 | Upstash Redis REST URL |
| `UPSTASH_REDIS_REST_TOKEN` | 배포 시 필수 | Upstash Redis REST Token |
| `BREAD_DEVICE_TOKEN` | 필수 | 라즈베리 파이 `POST /api/device/frame` 인증용 긴 랜덤 토큰 |
| `WATCH_TOKEN_SECRET` | 필수 | 익명 쿠키 해시 솔트용 랜덤 비밀키 |
| `SITE_ORIGIN` | 권장 | 동일 출처 검증용 정식 Vercel 도메인 (예: `https://jaebbangso.vercel.app`) |
| `CAMERA_ALWAYS_OPEN` | 선택 | 현장 테스트 시 시간 제한 임시 해제용 (`true`일 때만 상시 개방) |
| `ADMIN_USERNAME` | 관리자 사용 시 필수 | `/admin` 로그인용 동아리 공용 관리자 아이디 |
| `ADMIN_PASSWORD_HASH` | 관리자 사용 시 필수 | `npm run admin:hash`로 생성한 `scrypt$...` 비밀번호 해시 |

---

## 4. 남은 작업 (현장 배포 및 설정)

1. **관리자 계정 환경 변수 등록 & 배포:** `npm run admin:hash`로 해시를 생성한 뒤 Vercel Production에 `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH`를 등록하고 GitHub `main` 푸시(Vercel 자동 배포)로 반영.
2. **라즈베리 파이 현장 설치:** `edge-pi/camera_preview.py`(`8081`)로 자판기 유리창 화각을 확인한 뒤 `edge-pi/camera.env`에 `BREAD_CROP`과 `BREAD_UPLOAD_URL`, `BREAD_DEVICE_TOKEN`을 입력하고 `jaebbangso-pusher.service` 등록.
