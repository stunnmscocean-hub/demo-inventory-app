import { useEffect, useRef, useState, useCallback } from 'react';
import jsQR from 'jsqr';
import {
  MultiFormatReader,
  DecodeHintType,
  BarcodeFormat,
  BinaryBitmap,
  HybridBinarizer,
  HTMLCanvasElementLuminanceSource
} from '@zxing/library';

const SUPPORTED_NATIVE_FORMATS = [
  'qr_code',
  'code_128',
  'code_39',
  'code_93',
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'itf',
  'codabar',
  'data_matrix'
];

const createZxingReader = () => {
  const hints = new Map();
  hints.set(DecodeHintType.POSSIBLE_FORMATS, [
    BarcodeFormat.CODE_128,
    BarcodeFormat.CODE_39,
    BarcodeFormat.CODE_93,
    BarcodeFormat.EAN_13,
    BarcodeFormat.EAN_8,
    BarcodeFormat.UPC_A,
    BarcodeFormat.UPC_E,
    BarcodeFormat.ITF,
    BarcodeFormat.CODABAR,
    BarcodeFormat.DATA_MATRIX,
    BarcodeFormat.QR_CODE
  ]);
  hints.set(DecodeHintType.TRY_HARDER, true);
  const reader = new MultiFormatReader();
  reader.setHints(hints);
  return reader;
};

export const playScannerBeep = (isSuccess = true) => {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = isSuccess ? 880 : 320;
    gain.gain.value = 0.08;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    setTimeout(() => {
      try {
        osc.stop();
        ctx.close();
      } catch (e) {}
    }, isSuccess ? 110 : 180);
  } catch (e) {}
};

/**
 * URL 형태의 QR 페이로드 또는 일반 바코드 문자열에서 시리얼 번호 추출
 */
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

const getQrBoundingBox = (loc, scaleX, scaleY) => {
  if (!loc) return null;
  const pts = [loc.topLeftCorner, loc.topRightCorner, loc.bottomLeftCorner, loc.bottomRightCorner].filter(Boolean);
  if (pts.length === 0) return null;
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return {
    canvasRect: { x: minX, y: minY, width: Math.max(12, maxX - minX), height: Math.max(12, maxY - minY) },
    videoRect: {
      x: minX * scaleX,
      y: minY * scaleY,
      width: Math.max(16, (maxX - minX) * scaleX),
      height: Math.max(16, (maxY - minY) * scaleY)
    }
  };
};

const getZxingBoundingBox = (points, offsetX, offsetY, scaleX, scaleY, fallbackW, fallbackH) => {
  if (!points || points.length === 0) {
    return {
      canvasRect: { x: 0, y: 0, width: fallbackW, height: fallbackH },
      videoRect: {
        x: offsetX * scaleX,
        y: offsetY * scaleY,
        width: fallbackW * scaleX,
        height: fallbackH * scaleY
      }
    };
  }
  const xs = points.map((p) => (typeof p.getX === 'function' ? p.getX() : p.x)).filter((n) => Number.isFinite(n));
  const ys = points.map((p) => (typeof p.getY === 'function' ? p.getY() : p.y)).filter((n) => Number.isFinite(n));
  if (xs.length === 0 || ys.length === 0) {
    return {
      canvasRect: { x: 0, y: 0, width: fallbackW, height: fallbackH },
      videoRect: {
        x: offsetX * scaleX,
        y: offsetY * scaleY,
        width: fallbackW * scaleX,
        height: fallbackH * scaleY
      }
    };
  }
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const rawW = Math.max(24, maxX - minX);
  // 1D 바코드의 두 포인트는 같은 Y 선상에 있으므로 시각적 박스 높이를 확보
  const padH = (maxY - minY) < 16 ? Math.max(44, Math.round(rawW * 0.28)) : 16;
  const rectX = Math.max(0, minX - 10);
  const rectY = Math.max(0, minY - padH / 2);
  const rectW = Math.min(fallbackW - rectX, rawW + 20);
  const rectH = Math.min(fallbackH - rectY, (maxY - minY) + padH);

  return {
    canvasRect: { x: rectX, y: rectY, width: rectW, height: rectH },
    videoRect: {
      x: (offsetX + rectX) * scaleX,
      y: (offsetY + rectY) * scaleY,
      width: rectW * scaleX,
      height: rectH * scaleY
    }
  };
};

/**
 * 네이티브 BarcodeDetector + jsQR + ZXing 1D 바코드 하이브리드 카메라 스캐너 훅
 * multiScan: true 시 한 프레임 내 여러 바코드/QR을 동시 인식하고 좌표(rect)를 반환
 */
const useCameraCodeScanner = ({
  isOpen,
  onDecode,
  onMultiDecode,
  multiScan = false,
  cooldownMs = 2000
}) => {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const barcodeCanvasRef = useRef(null);
  const streamRef = useRef(null);
  const scanTimerRef = useRef(null);
  const isDecodingRef = useRef(false);
  const zxingReaderRef = useRef(null);
  const nativeDetectorRef = useRef(null);
  const lastScanMapRef = useRef(new Map());
  const onDecodeRef = useRef(onDecode);
  const onMultiDecodeRef = useRef(onMultiDecode);

  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState('');

  useEffect(() => {
    onDecodeRef.current = onDecode;
  }, [onDecode]);

  useEffect(() => {
    onMultiDecodeRef.current = onMultiDecode;
  }, [onMultiDecode]);

  const stopCamera = useCallback(() => {
    if (scanTimerRef.current) {
      clearInterval(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try { track.stop(); } catch (e) {}
      });
      streamRef.current = null;
    }
    setCameraReady(false);
  }, []);

  const resetLastScan = useCallback(() => {
    lastScanMapRef.current.clear();
  }, []);

  const emitDetections = useCallback((rawDetections) => {
    if (!rawDetections || rawDetections.length === 0) return;
    const now = Date.now();
    const freshDetections = [];

    rawDetections.forEach((det) => {
      const trimmed = (det.rawText || '').toString().trim();
      if (!trimmed) return;
      const lastTime = lastScanMapRef.current.get(trimmed) || 0;
      if (now - lastTime < cooldownMs) return;
      lastScanMapRef.current.set(trimmed, now);
      freshDetections.push({ ...det, rawText: trimmed });
    });

    if (freshDetections.length === 0) return;

    if (multiScan && onMultiDecodeRef.current) {
      onMultiDecodeRef.current(freshDetections);
    } else if (onDecodeRef.current) {
      freshDetections.forEach((d) => onDecodeRef.current(d.rawText, d));
    }
  }, [cooldownMs, multiScan]);

  useEffect(() => {
    if (!isOpen) {
      stopCamera();
      setCameraError('');
      lastScanMapRef.current.clear();
      return;
    }

    let cancelled = false;

    const startCamera = async () => {
      setCameraError('');
      setCameraReady(false);

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCameraError('이 브라우저에서는 카메라 접근을 지원하지 않습니다. (HTTPS 또는 localhost 환경 필요)');
        return;
      }

      try {
        if (!zxingReaderRef.current) {
          zxingReaderRef.current = createZxingReader();
        }
        if (!nativeDetectorRef.current && typeof window !== 'undefined' && 'BarcodeDetector' in window) {
          try {
            const supported = typeof window.BarcodeDetector.getSupportedFormats === 'function'
              ? await window.BarcodeDetector.getSupportedFormats()
              : SUPPORTED_NATIVE_FORMATS;
            const formats = SUPPORTED_NATIVE_FORMATS.filter((f) => supported.includes(f));
            if (formats.length > 0) {
              nativeDetectorRef.current = new window.BarcodeDetector({ formats });
            }
          } catch (e) {
            nativeDetectorRef.current = null;
          }
        }

        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          },
          audio: false
        });

        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        streamRef.current = stream;

        try {
          const videoTrack = stream.getVideoTracks()[0];
          if (videoTrack && typeof videoTrack.applyConstraints === 'function') {
            videoTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
          }
        } catch (e) {}

        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          video.setAttribute('playsinline', 'true');
          await video.play();
          setCameraReady(true);

          scanTimerRef.current = setInterval(async () => {
            if (isDecodingRef.current) return;
            const v = videoRef.current;
            const c = canvasRef.current;
            const bc = barcodeCanvasRef.current;
            if (!v || !c || !bc || v.readyState < 2 || v.videoWidth === 0 || v.videoHeight === 0) return;

            isDecodingRef.current = true;
            try {
              const videoW = v.videoWidth;
              const videoH = v.videoHeight;

              // 1) 네이티브 BarcodeDetector (한 프레임 다중 바코드 + 정확한 boundingBox 즉시 반환)
              if (nativeDetectorRef.current) {
                try {
                  const barcodes = await nativeDetectorRef.current.detect(v);
                  if (barcodes && barcodes.length > 0) {
                    const nativeResults = [];
                    const seenNative = new Set();
                    barcodes.forEach((b) => {
                      const txt = (b.rawValue || '').trim();
                      if (!txt || seenNative.has(txt)) return;
                      seenNative.add(txt);
                      const box = b.boundingBox;
                      nativeResults.push({
                        rawText: txt,
                        rect: box
                          ? { x: box.x, y: box.y, width: box.width, height: box.height }
                          : null,
                        videoWidth: videoW,
                        videoHeight: videoH
                      });
                    });
                    if (nativeResults.length > 0) {
                      emitDetections(nativeResults);
                      return;
                    }
                  }
                } catch (e) {}
              }

              // 2) Cross-browser 캔버스 다중/단일 디코딩 (iOS Safari 포함 전 브라우저)
              const foundMap = new Map();

              // 2-A) jsQR (다중 모드 시 감지된 QR 영역을 마스킹하며 반복 탐색)
              const qrWidth = Math.min(videoW, multiScan ? 800 : 640);
              const qrScale = qrWidth / videoW;
              const qrHeight = Math.round(videoH * qrScale);
              const qrToVideoX = videoW / qrWidth;
              const qrToVideoY = videoH / qrHeight;

              if (c.width !== qrWidth || c.height !== qrHeight) {
                c.width = qrWidth;
                c.height = qrHeight;
              }

              const ctx = c.getContext('2d', { willReadFrequently: true });
              if (ctx) {
                ctx.drawImage(v, 0, 0, qrWidth, qrHeight);
                const maxQrPasses = multiScan ? 6 : 1;
                for (let pass = 0; pass < maxQrPasses; pass++) {
                  try {
                    const imageData = ctx.getImageData(0, 0, qrWidth, qrHeight);
                    const code = jsQR(imageData.data, qrWidth, qrHeight, {
                      inversionAttempts: 'dontInvert'
                    });
                    if (!code || !code.data) break;
                    const box = getQrBoundingBox(code.location, qrToVideoX, qrToVideoY);
                    if (!foundMap.has(code.data)) {
                      foundMap.set(code.data, {
                        rawText: code.data,
                        rect: box ? box.videoRect : null,
                        videoWidth: videoW,
                        videoHeight: videoH
                      });
                    }
                    if (!multiScan || !box) break;
                    ctx.fillStyle = '#ffffff';
                    ctx.fillRect(
                      Math.max(0, box.canvasRect.x - 8),
                      Math.max(0, box.canvasRect.y - 8),
                      box.canvasRect.width + 16,
                      box.canvasRect.height + 16
                    );
                  } catch (e) {
                    break;
                  }
                }
              }

              if (!multiScan && foundMap.size > 0) {
                emitDetections(Array.from(foundMap.values()));
                return;
              }

              // 2-B) ZXing 1D 바코드 (다중 모드 시 전체 + 상/중/하/좌/우 영역 스캔 및 마스킹)
              if (zxingReaderRef.current) {
                const regions = multiScan
                  ? [
                      { sx: 0, sy: 0, sw: videoW, sh: videoH, maxPasses: 4 },
                      { sx: 0, sy: 0, sw: videoW, sh: Math.round(videoH * 0.42), maxPasses: 2 },
                      { sx: 0, sy: Math.round(videoH * 0.29), sw: videoW, sh: Math.round(videoH * 0.42), maxPasses: 2 },
                      { sx: 0, sy: Math.round(videoH * 0.58), sw: videoW, sh: Math.round(videoH * 0.42), maxPasses: 2 },
                      { sx: 0, sy: 0, sw: Math.round(videoW * 0.55), sh: videoH, maxPasses: 1 },
                      { sx: Math.round(videoW * 0.45), sy: 0, sw: Math.round(videoW * 0.55), sh: videoH, maxPasses: 1 }
                    ]
                  : [
                      {
                        sx: Math.round(videoW * 0.05),
                        sy: Math.round(videoH * 0.22),
                        sw: Math.round(videoW * 0.90),
                        sh: Math.round(videoH * 0.56),
                        maxPasses: 1
                      }
                    ];

                for (const reg of regions) {
                  const outW = Math.min(reg.sw, 960);
                  const outH = Math.max(1, Math.round(reg.sh * (outW / reg.sw)));
                  const zToVideoX = reg.sw / outW;
                  const zToVideoY = reg.sh / outH;

                  if (bc.width !== outW || bc.height !== outH) {
                    bc.width = outW;
                    bc.height = outH;
                  }

                  const bctx = bc.getContext('2d', { willReadFrequently: true });
                  if (!bctx) continue;
                  bctx.drawImage(v, reg.sx, reg.sy, reg.sw, reg.sh, 0, 0, outW, outH);

                  for (let p = 0; p < reg.maxPasses; p++) {
                    try {
                      const luminanceSource = new HTMLCanvasElementLuminanceSource(bc);
                      const binaryBitmap = new BinaryBitmap(new HybridBinarizer(luminanceSource));
                      const result = zxingReaderRef.current.decode(binaryBitmap);
                      const text = result && result.getText ? result.getText().trim() : '';
                      if (!text) break;

                      const offsetXInCanvas = reg.sx / zToVideoX;
                      const offsetYInCanvas = reg.sy / zToVideoY;
                      const box = getZxingBoundingBox(
                        result.getResultPoints(),
                        offsetXInCanvas,
                        offsetYInCanvas,
                        zToVideoX,
                        zToVideoY,
                        outW,
                        outH
                      );

                      if (!foundMap.has(text)) {
                        foundMap.set(text, {
                          rawText: text,
                          rect: box.videoRect,
                          videoWidth: videoW,
                          videoHeight: videoH
                        });
                      }

                      if (!multiScan) break;
                      bctx.fillStyle = '#ffffff';
                      bctx.fillRect(
                        Math.max(0, box.canvasRect.x - 10),
                        Math.max(0, box.canvasRect.y - 10),
                        box.canvasRect.width + 20,
                        box.canvasRect.height + 20
                      );
                    } catch (e) {
                      break;
                    }
                  }

                  if (!multiScan && foundMap.size > 0) break;
                }
              }

              if (foundMap.size > 0) {
                emitDetections(Array.from(foundMap.values()));
              }
            } finally {
              isDecodingRef.current = false;
            }
          }, multiScan ? 200 : 160);
        }
      } catch (err) {
        if (!cancelled) {
          if (err?.name === 'NotAllowedError') {
            setCameraError('카메라 권한이 거부되었습니다. 브라우저 설정에서 카메라 권한을 허용해주세요.');
          } else if (err?.name === 'NotFoundError') {
            setCameraError('사용 가능한 카메라를 찾을 수 없습니다.');
          } else {
            setCameraError(`카메라를 시작할 수 없습니다: ${err?.message || '알 수 없는 오류'}`);
          }
        }
      }
    };

    startCamera();

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [isOpen, stopCamera, emitDetections, multiScan]);

  return {
    videoRef,
    canvasRef,
    barcodeCanvasRef,
    cameraReady,
    cameraError,
    stopCamera,
    resetLastScan
  };
};

export default useCameraCodeScanner;
