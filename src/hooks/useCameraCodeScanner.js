import { useEffect, useRef, useState, useCallback } from 'react';

const NATIVE_FORMATS = ['qr_code', 'data_matrix', 'code_128', 'code_39', 'code_93', 'itf', 'codabar', 'ean_13', 'ean_8', 'upc_a', 'upc_e'];
// 서브 경로에 배포한다면 이 경로를 맞춰주세요 (public/zxing_reader.wasm)
const WASM_PATH = '/zxing_reader.wasm';

/* ---------- 비프음: AudioContext 1개를 재사용하고, 첫 터치에서 잠금 해제 (iOS) ---------- */
let audioCtx = null;
const getAudioCtx = () => {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!audioCtx) audioCtx = new AudioCtx();
  if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
  return audioCtx;
};
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', () => { try { getAudioCtx(); } catch (e) {} }, true);
}

export const playScannerBeep = (isSuccess = true) => {
  try {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = isSuccess ? 880 : 320;
    gain.gain.value = 0.08;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + (isSuccess ? 0.11 : 0.18));
  } catch (e) {}
};

/** URL 형태의 QR 페이로드 또는 일반 바코드 문자열에서 시리얼 번호 추출 */
export const extractSerialFromScannedCode = (rawText) => {
  const trimmed = (rawText || '').toString().trim();
  if (!trimmed) return '';
  try {
    if (/^https?:\/\//i.test(trimmed) || trimmed.includes('?') || trimmed.includes('serial=')) {
      const url = /^https?:\/\//i.test(trimmed)
        ? new URL(trimmed)
        : new URL(trimmed.startsWith('/') ? `https://demodevice.kr${trimmed}` : `https://demodevice.kr/?${trimmed.replace(/^\?/, '')}`);
      const serial = (url.searchParams.get('serial') || url.searchParams.get('scan') || url.searchParams.get('sn') || '').trim();
      if (serial) return serial;
    }
  } catch (e) {}
  return trimmed;
};

/* ---------- 디코딩 Worker (앱 전체에서 1개) ---------- */
let worker = null;
let seq = 0;
const pending = new Map();

const failAll = (message) => {
  pending.forEach(({ reject }) => reject(new Error(message)));
  pending.clear();
  if (worker) worker.terminate();
  worker = null;
};

const decodeInWorker = (imageData, max, { deep = false, tryInvert = false } = {}) => new Promise((resolve, reject) => {
  if (!worker) {
    worker = new Worker(new URL('./scanner.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
      const job = pending.get(data.id);
      if (!job) return;
      pending.delete(data.id);
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data.results);
    };
    worker.onerror = () => failAll('스캐너 Worker 오류');
  }
  const id = ++seq;
  pending.set(id, { resolve, reject });
  const wasmUrl = new URL(WASM_PATH, window.location.origin).href;
  worker.postMessage({ id, imageData, wasmUrl, max, deep, tryInvert }, [imageData.data.buffer]);
});

/* 프레임(또는 중앙 영역)을 캔버스로 옮겨 Worker에서 디코딩하고, 좌표를 video 기준으로 환산 */
const decodeFrame = async (video, canvas, multiScan, opts = {}) => {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const sx = multiScan ? 0 : Math.round(vw * 0.05);
  const sy = multiScan ? 0 : Math.round(vh * 0.22);
  const sw = vw - sx * 2;
  const sh = vh - sy * 2;
  const maxDim = multiScan ? 1280 : 960;
  const scale = Math.min(1, maxDim / Math.max(sw, sh));
  const w = Math.round(sw * scale);
  const h = Math.round(sh * scale);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);

  const results = await decodeInWorker(
    ctx.getImageData(0, 0, w, h),
    multiScan ? 16 : 4,
    opts
  );
  return results.map(({ text, position: p }) => {
    const pts = [p.topLeft, p.topRight, p.bottomRight, p.bottomLeft];
    const xs = pts.map((q) => q.x / scale + sx);
    const ys = pts.map((q) => q.y / scale + sy);
    const x = Math.min(...xs);
    const width = Math.max(24, Math.max(...xs) - x);
    let y = Math.min(...ys);
    let height = Math.max(...ys) - y;
    if (height < 40) { // 1D는 박스가 납작할 수 있어 높이 확보
      y -= (40 - height) / 2;
      height = 40;
    }
    return { rawText: text, rect: { x, y: Math.max(0, y), width, height }, videoWidth: vw, videoHeight: vh };
  });
};

const useCameraCodeScanner = ({ isOpen, onDecode, onMultiDecode, multiScan = false, cooldownMs = 2000 }) => {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const barcodeCanvasRef = useRef(null); // 기존 페이지 호환용 (더 이상 사용 안 함)
  const streamRef = useRef(null);
  const timerRef = useRef(null);
  const lastSeenRef = useRef(new Map());
  const callbacksRef = useRef({});
  callbacksRef.current = { onDecode, onMultiDecode };

  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState('');
  const [visible, setVisible] = useState(() => !document.hidden);

  useEffect(() => {
    const onChange = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);

  const stopCamera = useCallback(() => {
    clearTimeout(timerRef.current);
    if (streamRef.current) streamRef.current.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setCameraReady(false);
  }, []);

  const resetLastScan = useCallback(() => lastSeenRef.current.clear(), []);

  // 같은 코드가 화면에 계속 보이면 1번만 전달. cooldownMs 이상 사라졌다가 다시 보이면 재전달
  const emit = useCallback((detections) => {
    const now = Date.now();
    const fresh = detections.filter((d) => {
      const last = lastSeenRef.current.get(d.rawText) || 0;
      lastSeenRef.current.set(d.rawText, now);
      return now - last >= cooldownMs;
    });
    if (!fresh.length) return;
    const { onDecode: one, onMultiDecode: many } = callbacksRef.current;
    if (multiScan && many) many(fresh);
    else if (one) fresh.forEach((d) => one(d.rawText, d));
  }, [cooldownMs, multiScan]);
  const emitRef = useRef(emit);
  emitRef.current = emit;

  useEffect(() => {
    if (!isOpen) {
      setCameraError('');
      lastSeenRef.current.clear();
      return undefined;
    }
    if (!visible) return undefined; // 백그라운드에서는 카메라 해제, 복귀 시 재시작

    let cancelled = false;

    const start = async () => {
      setCameraError('');
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError('이 브라우저에서는 카메라 접근을 지원하지 않습니다. (HTTPS 또는 localhost 환경 필요)');
        return;
      }
      try {
        let detector = null;
        if ('BarcodeDetector' in window) {
          try {
            const supported = await window.BarcodeDetector.getSupportedFormats();
            const formats = NATIVE_FORMATS.filter((f) => supported.includes(f));
            if (formats.length) detector = new window.BarcodeDetector({ formats });
          } catch (e) {}
        }
        if (cancelled) return;

        // 네이티브 BarcodeDetector가 없는 환경(iOS Safari 등)은 720p로 받아 getImageData/WASM 속도 확보
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: detector ? 1920 : 1280 },
            height: { ideal: detector ? 1080 : 720 }
          },
          audio: false
        });
        const video = videoRef.current;
        if (cancelled || !video) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        stream.getVideoTracks()[0]?.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
        video.muted = true;
        video.setAttribute('playsinline', 'true');
        video.srcObject = stream;
        await video.play();

        const alive = () => !cancelled && streamRef.current === stream;
        if (!alive()) return;
        setCameraReady(true);

        const canvas = canvasRef.current || document.createElement('canvas');
        let tick = 0;
        let failures = 0;

        // setInterval 대신: 이전 프레임이 끝난 뒤에 다음 프레임 예약
        const loop = async () => {
          if (!alive()) return;
          try {
            if (video.readyState >= 2 && video.videoWidth) {
              tick += 1;
              const found = new Map();
              if (detector) {
                try {
                  (await detector.detect(video)).forEach((b) => {
                    const text = (b.rawValue || '').trim();
                    const { x, y, width, height } = b.boundingBox;
                    if (text) found.set(text, { rawText: text, rect: { x, y, width, height }, videoWidth: video.videoWidth, videoHeight: video.videoHeight });
                  });
                } catch (e) {
                  detector = null;
                }
              }
              // 네이티브가 없거나 못 찾았을 때, 다중 모드에서는 4프레임마다 보강
              if (!found.size || (multiScan && tick % 4 === 0)) {
                // Safari WASM 전용 경로: 평소엔 고속 패스, 3프레임마다 회전/전체포맷 정밀 패스, 9프레임마다 반전 패스
                const deep = detector ? true : (tick % 3 === 0);
                const tryInvert = detector ? false : (tick % 9 === 0);
                (await decodeFrame(video, canvas, multiScan, { deep, tryInvert })).forEach((d) => {
                  const text = d.rawText.trim();
                  if (text && !found.has(text)) found.set(text, { ...d, rawText: text });
                });
              }
              failures = 0;
              if (!alive()) return;
              let list = [...found.values()];
              if (!multiScan && list.length > 1) { // 단일 모드: 화면 중앙에 가장 가까운 1개
                const dist = ({ rect: r }) => Math.hypot(r.x + r.width / 2 - video.videoWidth / 2, r.y + r.height / 2 - video.videoHeight / 2);
                list = [list.sort((a, b) => dist(a) - dist(b))[0]];
              }
              if (list.length) emitRef.current(list);
            }
          } catch (e) {
            console.error('[scanner]', e);
            failures += 1;
            if (failures === 5 && alive()) setCameraError(`바코드 인식 모듈 오류: ${e.message}`);
          }
          // 네이티브 미지원(Safari 등)은 이미 프레임 처리에 시간이 걸리므로 대기 시간을 줄여 회전율 향상
          const delay = detector ? (multiScan ? 100 : 80) : 20;
          if (alive()) timerRef.current = setTimeout(loop, delay);
        };
        loop();
      } catch (err) {
        if (cancelled) return;
        if (err?.name === 'NotAllowedError') setCameraError('카메라 권한이 거부되었습니다. 브라우저 설정에서 카메라 권한을 허용해주세요.');
        else if (err?.name === 'NotFoundError') setCameraError('사용 가능한 카메라를 찾을 수 없습니다.');
        else setCameraError(`카메라를 시작할 수 없습니다: ${err?.message || '알 수 없는 오류'}`);
      }
    };

    start();
    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [isOpen, visible, multiScan, stopCamera]);

  return { videoRef, canvasRef, barcodeCanvasRef, cameraReady, cameraError, stopCamera, resetLastScan };
};

export default useCameraCodeScanner;
