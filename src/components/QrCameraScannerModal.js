import React, { useEffect, useRef, useState, useCallback } from 'react';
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

const playBeep = (isSuccess = true) => {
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

const QrCameraScannerModal = ({
  isOpen,
  lockedAction, // 'apply' | 'return' | null
  scannedItems = [],
  onScanRaw,
  onRemoveItem,
  onClearList,
  onProceed,
  onClose
}) => {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const barcodeCanvasRef = useRef(null);
  const streamRef = useRef(null);
  const scanTimerRef = useRef(null);
  const isDecodingRef = useRef(false);
  const zxingReaderRef = useRef(null);
  const nativeDetectorRef = useRef(null);
  const lastScanRef = useRef({ text: '', time: 0 });
  const onScanRawRef = useRef(onScanRaw);

  const [cameraError, setCameraError] = useState('');
  const [cameraReady, setCameraReady] = useState(false);
  const [manualMode, setManualMode] = useState(null); // null(자동) | 'apply' | 'return'
  const [manualSerial, setManualSerial] = useState('');
  const [feedback, setFeedback] = useState(null); // { tone: 'success' | 'warning' | 'error', message: string }

  useEffect(() => {
    onScanRawRef.current = onScanRaw;
  }, [onScanRaw]);

  // 잠긴 모드가 바뀌면 manualMode 동기화
  useEffect(() => {
    if (lockedAction) {
      setManualMode(lockedAction);
    }
  }, [lockedAction]);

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

  const handleDecoded = useCallback((rawText) => {
    const trimmed = (rawText || '').toString().trim();
    if (!trimmed) return;

    const now = Date.now();
    if (lastScanRef.current.text === trimmed && now - lastScanRef.current.time < 2200) {
      return;
    }
    lastScanRef.current = { text: trimmed, time: now };

    const result = onScanRawRef.current?.(trimmed, lockedAction || manualMode);
    if (result) {
      setFeedback({ tone: result.tone || (result.ok ? 'success' : 'warning'), message: result.message });
      playBeep(Boolean(result.ok));
    }
  }, [lockedAction, manualMode]);

  useEffect(() => {
    if (!isOpen) {
      stopCamera();
      setFeedback(null);
      setCameraError('');
      lastScanRef.current = { text: '', time: 0 };
      return;
    }

    let cancelled = false;

    const startCamera = async () => {
      setCameraError('');
      setCameraReady(false);

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCameraError('이 브라우저에서는 카메라 접근을 지원하지 않습니다. (HTTPS 환경 필요)');
        return;
      }

      try {
        // ZXing 리더 및 네이티브 BarcodeDetector(지원 브라우저) 준비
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

        // 1D 바코드 선명도 확보를 위해 연속 자동초점 요청 (지원 기기 전용)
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
              // 1) 네이티브 BarcodeDetector (Chrome/Android 하드웨어 가속 QR + 1D 바코드)
              if (nativeDetectorRef.current) {
                try {
                  const barcodes = await nativeDetectorRef.current.detect(v);
                  if (barcodes && barcodes.length > 0 && barcodes[0].rawValue) {
                    handleDecoded(barcodes[0].rawValue);
                    return;
                  }
                } catch (e) {}
              }

              // 2) jsQR 전체 프레임 QR 디코딩 (iOS Safari 고속 QR 인식)
              const qrWidth = Math.min(v.videoWidth, 640);
              const qrScale = qrWidth / v.videoWidth;
              const qrHeight = Math.round(v.videoHeight * qrScale);

              if (c.width !== qrWidth || c.height !== qrHeight) {
                c.width = qrWidth;
                c.height = qrHeight;
              }

              const ctx = c.getContext('2d', { willReadFrequently: true });
              if (ctx) {
                ctx.drawImage(v, 0, 0, qrWidth, qrHeight);
                try {
                  const imageData = ctx.getImageData(0, 0, qrWidth, qrHeight);
                  const code = jsQR(imageData.data, qrWidth, qrHeight, {
                    inversionAttempts: 'dontInvert'
                  });
                  if (code && code.data) {
                    handleDecoded(code.data);
                    return;
                  }
                } catch (e) {}
              }

              // 3) ZXing 중앙 고해상도 영역 1D 바코드(CODE128/CODE39/EAN 등) + DataMatrix 디코딩 (iOS Safari 포함 전 브라우저 지원)
              if (zxingReaderRef.current) {
                const cropX = Math.round(v.videoWidth * 0.05);
                const cropY = Math.round(v.videoHeight * 0.22);
                const cropW = Math.round(v.videoWidth * 0.90);
                const cropH = Math.round(v.videoHeight * 0.56);

                const outW = Math.min(cropW, 960);
                const outH = Math.round(cropH * (outW / cropW));

                if (bc.width !== outW || bc.height !== outH) {
                  bc.width = outW;
                  bc.height = outH;
                }

                const bctx = bc.getContext('2d', { willReadFrequently: true });
                if (bctx) {
                  bctx.drawImage(v, cropX, cropY, cropW, cropH, 0, 0, outW, outH);
                  try {
                    const luminanceSource = new HTMLCanvasElementLuminanceSource(bc);
                    const binaryBitmap = new BinaryBitmap(new HybridBinarizer(luminanceSource));
                    const result = zxingReaderRef.current.decode(binaryBitmap);
                    if (result && result.getText()) {
                      handleDecoded(result.getText());
                    }
                  } catch (e) {
                    // 프레임에 바코드가 없을 때 NotFoundException 발생 (정상)
                  }
                }
              }
            } finally {
              isDecodingRef.current = false;
            }
          }, 160);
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
  }, [isOpen, stopCamera, handleDecoded]);

  if (!isOpen) return null;

  const effectiveMode = lockedAction || manualMode;
  const isApply = effectiveMode === 'apply';
  const isReturn = effectiveMode === 'return';

  const handleManualSubmit = (e) => {
    e.preventDefault();
    const cleaned = manualSerial.trim();
    if (!cleaned) return;
    lastScanRef.current = { text: '', time: 0 };
    handleDecoded(cleaned);
    setManualSerial('');
  };

  const feedbackStyle = feedback?.tone === 'success'
    ? { background: '#ecfdf5', border: '1px solid #86efac', color: '#166534' }
    : feedback?.tone === 'error'
      ? { background: '#fef2f2', border: '1px solid #fca5a5', color: '#991b1b' }
      : { background: '#fffbeb', border: '1px solid #fcd34d', color: '#92400e' };

  return (
    <div style={{
      position: 'fixed',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: 'rgba(15, 23, 42, 0.78)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      zIndex: 10000,
      padding: '12px',
      backdropFilter: 'blur(3px)'
    }}>
      <div style={{
        background: '#ffffff',
        borderRadius: '16px',
        width: '100%',
        maxWidth: '460px',
        maxHeight: '92vh',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.35)'
      }}>
        {/* 헤더 */}
        <div style={{
          padding: '14px 16px',
          background: isReturn ? '#dc2626' : (isApply ? '#2563eb' : '#1e293b'),
          color: '#ffffff',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px'
        }}>
          <div>
            <div style={{ fontSize: '16px', fontWeight: '800' }}>
              📷 QR · 바코드 연속 스캔 {lockedAction ? (isReturn ? '(반납 고정)' : '(대여 추가 고정)') : ''}
            </div>
            <div style={{ fontSize: '11px', opacity: 0.9, marginTop: '2px' }}>
              {lockedAction === 'apply'
                ? '대여 추가 모드로 고정됨 · QR/바코드 연속 스캔 가능'
                : lockedAction === 'return'
                  ? '반납 모드로 고정됨 · QR/바코드 연속 스캔 가능'
                  : 'QR은 자동 인식 · 바코드는 아래에서 [대여 추가/반납] 선택 후 스캔'}
            </div>
          </div>
          <button
            onClick={onClose}
            style={{
              background: 'rgba(255,255,255,0.2)',
              border: 'none',
              color: '#ffffff',
              width: '32px',
              height: '32px',
              borderRadius: '8px',
              fontSize: '16px',
              fontWeight: '700',
              cursor: 'pointer'
            }}
          >
            ✕
          </button>
        </div>

        {/* 모드 선택 / 잠금 배너 */}
        <div style={{
          padding: '10px 14px',
          background: '#f8fafc',
          borderBottom: '1px solid #e2e8f0',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          flexWrap: 'wrap'
        }}>
          {lockedAction ? (
            <>
              <span style={{
                fontSize: '12px',
                fontWeight: '700',
                color: isReturn ? '#b91c1c' : '#1d4ed8'
              }}>
                🔒 {isReturn ? '반납' : '대여 추가'} 전용 연속 스캔 중 ({scannedItems.length}개)
              </span>
              <button
                onClick={onClearList}
                style={{
                  padding: '4px 10px',
                  fontSize: '11px',
                  fontWeight: '700',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  background: '#ffffff',
                  color: '#475569',
                  cursor: 'pointer'
                }}
              >
                목록 비우기 (모드 해제)
              </button>
            </>
          ) : (
            <div style={{ display: 'flex', gap: '6px', width: '100%' }}>
              <button
                onClick={() => setManualMode(null)}
                style={{
                  flex: 1,
                  padding: '6px 8px',
                  fontSize: '12px',
                  fontWeight: '700',
                  borderRadius: '6px',
                  border: manualMode === null ? '1.5px solid #1e293b' : '1px solid #cbd5e1',
                  background: manualMode === null ? '#1e293b' : '#ffffff',
                  color: manualMode === null ? '#ffffff' : '#475569',
                  cursor: 'pointer'
                }}
              >
                자동 감지
              </button>
              <button
                onClick={() => setManualMode('apply')}
                style={{
                  flex: 1,
                  padding: '6px 8px',
                  fontSize: '12px',
                  fontWeight: '700',
                  borderRadius: '6px',
                  border: manualMode === 'apply' ? '1.5px solid #2563eb' : '1px solid #cbd5e1',
                  background: manualMode === 'apply' ? '#2563eb' : '#ffffff',
                  color: manualMode === 'apply' ? '#ffffff' : '#1d4ed8',
                  cursor: 'pointer'
                }}
              >
                🔵 대여 추가
              </button>
              <button
                onClick={() => setManualMode('return')}
                style={{
                  flex: 1,
                  padding: '6px 8px',
                  fontSize: '12px',
                  fontWeight: '700',
                  borderRadius: '6px',
                  border: manualMode === 'return' ? '1.5px solid #dc2626' : '1px solid #cbd5e1',
                  background: manualMode === 'return' ? '#dc2626' : '#ffffff',
                  color: manualMode === 'return' ? '#ffffff' : '#b91c1c',
                  cursor: 'pointer'
                }}
              >
                🔴 반납
              </button>
            </div>
          )}
        </div>

        {/* 카메라 뷰파인더 */}
        <div style={{
          position: 'relative',
          background: '#0f172a',
          width: '100%',
          height: '240px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
          flexShrink: 0
        }}>
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              display: cameraError ? 'none' : 'block'
            }}
          />
          <canvas ref={canvasRef} style={{ display: 'none' }} />
          <canvas ref={barcodeCanvasRef} style={{ display: 'none' }} />

          {/* 스캔 가이드 프레임 (QR + 1D 바코드 겸용 와이드 프레임) */}
          {cameraReady && !cameraError && (
            <div style={{
              position: 'absolute',
              width: '82%',
              maxWidth: '290px',
              height: '155px',
              border: `3px solid ${isReturn ? '#f87171' : (isApply ? '#60a5fa' : '#34d399')}`,
              borderRadius: '14px',
              boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.35)',
              pointerEvents: 'none',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}>
              <div style={{
                width: '88%',
                height: '2px',
                background: isReturn ? 'rgba(248, 113, 113, 0.85)' : (isApply ? 'rgba(96, 165, 250, 0.85)' : 'rgba(52, 211, 153, 0.85)'),
                boxShadow: '0 0 6px rgba(255,255,255,0.6)'
              }} />
            </div>
          )}

          {!cameraReady && !cameraError && (
            <div style={{ position: 'absolute', color: '#e2e8f0', fontSize: '13px', fontWeight: '600' }}>
              📷 카메라를 준비 중입니다...
            </div>
          )}

          {cameraError && (
            <div style={{ padding: '16px', color: '#fecaca', fontSize: '13px', textAlign: 'center', lineHeight: '1.5' }}>
              ⚠️ {cameraError}
            </div>
          )}
        </div>

        {/* 스캔 피드백 배너 */}
        {feedback && (
          <div style={{
            padding: '10px 14px',
            fontSize: '12.5px',
            fontWeight: '700',
            lineHeight: '1.4',
            ...feedbackStyle
          }}>
            {feedback.message}
          </div>
        )}

        {/* 시리얼 직접 입력 폴백 (카메라 없는 PC/바코드 스캐너 겸용) */}
        <form
          onSubmit={handleManualSubmit}
          style={{
            display: 'flex',
            gap: '6px',
            padding: '10px 14px',
            borderBottom: '1px solid #e2e8f0',
            background: '#ffffff'
          }}
        >
          <input
            type="text"
            value={manualSerial}
            onChange={(e) => setManualSerial(e.target.value)}
            placeholder="시리얼 직접 입력 또는 스캐너 입력 후 Enter"
            style={{
              flex: 1,
              padding: '8px 10px',
              fontSize: '12.5px',
              borderRadius: '6px',
              border: '1px solid #cbd5e1',
              outline: 'none'
            }}
          />
          <button
            type="submit"
            style={{
              padding: '8px 12px',
              fontSize: '12px',
              fontWeight: '700',
              borderRadius: '6px',
              border: 'none',
              background: '#334155',
              color: '#ffffff',
              cursor: 'pointer',
              whiteSpace: 'nowrap'
            }}
          >
            추가
          </button>
        </form>

        {/* 현재 담긴 목록 */}
        <div style={{
          flex: 1,
          overflowY: 'auto',
          padding: '10px 14px',
          minHeight: '72px',
          maxHeight: '180px',
          background: '#f8fafc'
        }}>
          {scannedItems.length === 0 ? (
            <div style={{ textAlign: 'center', color: '#94a3b8', fontSize: '12px', padding: '16px 0' }}>
              스캔된 장비가 여기에 실시간으로 추가됩니다.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {scannedItems.map((item, idx) => {
                const sn = item.serial || item.serialNumber || item['시리얼넘버'] || '';
                return (
                  <div
                    key={sn || idx}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      background: '#ffffff',
                      border: '1px solid #e2e8f0',
                      borderRadius: '8px',
                      padding: '8px 10px',
                      gap: '8px'
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: '12.5px', fontWeight: '700', color: '#1e293b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {idx + 1}. {item.name || item['제품명']}
                      </div>
                      <div style={{ fontSize: '11px', color: '#64748b', fontFamily: 'monospace' }}>
                        S/N: {sn}{item.assignee ? ` · ${item.assignee}` : ''}
                      </div>
                    </div>
                    <button
                      onClick={() => onRemoveItem(item)}
                      style={{
                        border: 'none',
                        background: '#f1f5f9',
                        color: '#64748b',
                        borderRadius: '6px',
                        width: '26px',
                        height: '26px',
                        fontSize: '12px',
                        fontWeight: '700',
                        cursor: 'pointer',
                        flexShrink: 0
                      }}
                      title="목록에서 제거"
                    >
                      ✕
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 하단 실행 버튼 */}
        <div style={{
          padding: '12px 14px',
          borderTop: '1px solid #e2e8f0',
          display: 'flex',
          gap: '8px',
          background: '#ffffff'
        }}>
          <button
            onClick={onClose}
            style={{
              flex: 1,
              padding: '11px',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              background: '#f1f5f9',
              color: '#475569',
              fontSize: '13.5px',
              fontWeight: '700',
              cursor: 'pointer'
            }}
          >
            닫기
          </button>
          {scannedItems.length > 0 && (
            <button
              onClick={onProceed}
              style={{
                flex: 1.8,
                padding: '11px',
                borderRadius: '8px',
                border: 'none',
                background: isReturn ? '#dc2626' : '#2563eb',
                color: '#ffffff',
                fontSize: '13.5px',
                fontWeight: '800',
                cursor: 'pointer'
              }}
            >
              {isReturn
                ? `🔴 반납 목록 확인 (${scannedItems.length}개)`
                : `✅ 대여 신청서 열기 (${scannedItems.length}개)`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default QrCameraScannerModal;
