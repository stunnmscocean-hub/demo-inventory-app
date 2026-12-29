import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { getEquipmentData } from '../services/api';
import useCameraCodeScanner, { extractSerialFromScannedCode } from '../hooks/useCameraCodeScanner';
import styles from './ProductFinderPage.module.css';

// 정규화 (대소문자/공백/하이픈 제거)
const normalize = (value) => (value || '').toString().replace(/[^a-zA-Z0-9가-힣]/g, '').toLowerCase();

// AudioContext 1개 재사용 (iOS 무음 방지)
let sharedAudioCtx = null;
const getAudioCtx = () => {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
  if (sharedAudioCtx.state !== 'running') sharedAudioCtx.resume().catch(() => {});
  return sharedAudioCtx;
};

if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', () => {
    try { getAudioCtx(); } catch (e) {}
  }, true);
}

// 🔊 찾는 제품 발견 시 3연음 알림음
const playFoundAlertSound = () => {
  try {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [
      { freq: 1046.5, start: 0, dur: 0.09 },    // C6
      { freq: 1318.5, start: 0.1, dur: 0.09 },  // E6
      { freq: 1568.0, start: 0.2, dur: 0.18 }   // G6
    ];
    notes.forEach(({ freq, start, dur }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + start);
      gain.gain.setValueAtTime(0.28, now + start);
      gain.gain.exponentialRampToValueAtTime(0.01, now + start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + start);
      osc.stop(now + start + dur + 0.01);
    });
  } catch (e) {
    console.warn('Found alert sound failed:', e);
  }
};

const matchRule = (rule, scannedSerial, equipment) => {
  const qNorm = normalize(rule.value);
  if (!qNorm) return false;

  const serialNorm = normalize(equipment?.serial || scannedSerial);
  const nameNorm = normalize(equipment?.name || '');

  if (rule.exact) {
    return serialNorm === qNorm;
  }
  return serialNorm.includes(qNorm) || nameNorm.includes(qNorm);
};

const ProductFinderPage = () => {
  // 구글 시트 마스터 장비 목록
  const [allEquipments, setAllEquipments] = useState([]);
  const [loadingData, setLoadingData] = useState(true);
  const [dataError, setDataError] = useState('');

  // 찾을 조건 입력 상태
  const [ruleInput, setRuleInput] = useState('');
  const [rules, setRules] = useState(() => {
    try {
      const saved = localStorage.getItem('product_finder_rules');
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      return [];
    }
  });

  // 카메라 좌우반전 (PC 기본 ON, 모바일 기본 OFF)
  const [isMirrored, setIsMirrored] = useState(() => {
    if (typeof navigator === 'undefined') return false;
    return !/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent || '');
  });

  // 감지 결과 / 오버레이 / 알림 상태
  const [overlayBoxes, setOverlayBoxes] = useState([]);
  const [latestMatch, setLatestMatch] = useState(null);
  const [isFlashing, setIsFlashing] = useState(false);
  const [foundHistory, setFoundHistory] = useState([]);
  const [mismatchHistory, setMismatchHistory] = useState([]);

  const cameraContainerRef = useRef(null);
  const flashTimerRef = useRef(null);
  const rulesRef = useRef(rules);
  const ruleInputRef = useRef(ruleInput);
  const equipmentMapRef = useRef(new Map());

  useEffect(() => { rulesRef.current = rules; }, [rules]);
  useEffect(() => { ruleInputRef.current = ruleInput; }, [ruleInput]);

  useEffect(() => {
    try {
      localStorage.setItem('product_finder_rules', JSON.stringify(rules));
    } catch (e) {}
  }, [rules]);

  // 장비 마스터 데이터 로드 (시리얼 기준 최신 행 우선)
  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        setLoadingData(true);
        setDataError('');
        const data = await getEquipmentData();
        let rawList = [];
        if (Array.isArray(data)) {
          rawList = data;
        } else if (data && typeof data === 'object') {
          rawList = data.equipments || data.items || data.rows || data.data || [];
          if (!Array.isArray(rawList)) {
            rawList = Object.values(data).find((v) => Array.isArray(v)) || [];
          }
        }

        const serialMap = new Map();
        [...rawList].reverse().forEach((item) => {
          const serial = (
            item.serial ||
            item.serialNumber ||
            item['시리얼넘버'] ||
            item['시리얼 넘버'] ||
            item['시리얼'] ||
            item['S/N'] ||
            item['SN'] ||
            item['시리얼 번호'] ||
            ''
          ).toString().trim();
          if (!serial) return;

          const clean = normalize(serial);
          if (!clean) return;

          const name = (
            item.name ||
            item['제품명'] ||
            item['제품 명'] ||
            item['장비명'] ||
            item['장비 명'] ||
            item['모델명'] ||
            item['이름'] ||
            '이름 없음'
          ).toString().trim();

          const location = (
            item.location ||
            item['보관위치'] ||
            item['위치'] ||
            item['보관 장소'] ||
            '-'
          ).toString().trim();

          const status = (
            item.status ||
            item['대여가능여부'] ||
            item['상태'] ||
            item['대여상태'] ||
            '-'
          ).toString().trim();

          if (!serialMap.has(clean)) {
            serialMap.set(clean, { serial, name, location, status });
          } else {
            const existing = serialMap.get(clean);
            if ((!existing.location || existing.location === '-') && location && location !== '-') {
              existing.location = location;
            }
            if ((!existing.status || existing.status === '-') && status && status !== '-') {
              existing.status = status;
            }
            if ((!existing.name || existing.name === '이름 없음') && name && name !== '이름 없음') {
              existing.name = name;
            }
          }
        });

        if (!active) return;
        equipmentMapRef.current = serialMap;
        setAllEquipments(Array.from(serialMap.values()));
      } catch (err) {
        if (active) setDataError(err.message || '장비 데이터를 불러오지 못했습니다.');
      } finally {
        if (active) setLoadingData(false);
      }
    };
    load();
    return () => { active = false; };
  }, []);

  // 입력 중 자동완성 추천 (최대 8건)
  const suggestions = useMemo(() => {
    const q = normalize(ruleInput);
    if (!q || allEquipments.length === 0) return [];
    return allEquipments
      .filter((eq) => normalize(eq.serial).includes(q) || normalize(eq.name).includes(q))
      .slice(0, 8);
  }, [ruleInput, allEquipments]);

  // 조건 추가
  const handleAddRule = (overrideValue, exact = false) => {
    const value = (overrideValue !== undefined ? overrideValue : ruleInput).trim();
    if (!value) return;

    const exists = rules.some((r) => Boolean(r.exact) === exact && normalize(r.value) === normalize(value));
    if (!exists) {
      setRules((prev) => [{ id: `${Date.now()}_${Math.random()}`, value, exact }, ...prev]);
    }
    if (overrideValue === undefined) {
      setRuleInput('');
    }
  };

  const handleRemoveRule = (id) => {
    setRules((prev) => prev.filter((r) => r.id !== id));
  };

  const triggerMatchFlash = useCallback(() => {
    setIsFlashing(true);
    clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setIsFlashing(false), 900);
  }, []);

  useEffect(() => () => clearTimeout(flashTimerRef.current), []);

  // 스캔된 단일 코드 판정
  const evaluateScannedCode = useCallback((rawText) => {
    const extracted = extractSerialFromScannedCode(rawText);
    const displaySerial = (extracted || '').trim();
    if (!displaySerial) return null;

    const cleanSerial = normalize(displaySerial);
    if (!cleanSerial) return null;

    const equipment = equipmentMapRef.current.get(cleanSerial) || null;
    const effectiveRules = [...rulesRef.current];
    const draft = (ruleInputRef.current || '').trim();
    if (draft) {
      effectiveRules.push({
        id: '__draft__',
        value: draft,
        exact: false
      });
    }

    const matchedRules = effectiveRules.filter((r) => matchRule(r, displaySerial, equipment));
    const isMatch = matchedRules.length > 0;
    const nowTime = new Date().toLocaleTimeString();

    const record = {
      id: `${Date.now()}_${Math.random()}`,
      serial: equipment?.serial || displaySerial,
      name: equipment?.name || '미등록 장비',
      location: equipment?.location || '-',
      status: equipment?.status || '-',
      matchedBy: matchedRules.map((r) => r.value),
      time: nowTime,
      isMatch
    };

    if (isMatch) {
      setLatestMatch(record);
      setFoundHistory((prev) => [record, ...prev].slice(0, 50));
      triggerMatchFlash();
      playFoundAlertSound();
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        try { navigator.vibrate([120, 60, 120]); } catch (e) {}
      }
    } else {
      setMismatchHistory((prev) => [record, ...prev].slice(0, 30));
    }

    return record;
  }, [triggerMatchFlash]);

  // 카메라 다중 바코드/QR 스캔 콜백
  const handleMultiDecode = useCallback((detections) => {
    if (!detections || detections.length === 0) return;
    const now = Date.now();
    const newBoxes = [];

    detections.forEach((det, idx) => {
      const result = evaluateScannedCode(det.rawText);
      if (!result) return;

      newBoxes.push({
        id: `${now}_${idx}_${result.serial}`,
        isMatch: result.isMatch,
        label: result.isMatch
          ? `${result.name} (${result.serial})`
          : result.serial,
        rect: det.rect,
        videoWidth: det.videoWidth,
        videoHeight: det.videoHeight,
        expiresAt: now + (result.isMatch ? 2400 : 1000)
      });
    });

    if (newBoxes.length > 0) {
      setOverlayBoxes((prev) => [
        ...prev.filter((b) => b.expiresAt > now).slice(-14),
        ...newBoxes
      ]);
    }
  }, [evaluateScannedCode]);

  // 만료된 오버레이 박스 정리
  useEffect(() => {
    if (overlayBoxes.length === 0) return;
    const timer = setInterval(() => {
      const now = Date.now();
      setOverlayBoxes((prev) => prev.filter((b) => b.expiresAt > now));
    }, 200);
    return () => clearInterval(timer);
  }, [overlayBoxes.length]);

  // 페이지 진입 시 카메라 자동 시작
  const {
    videoRef,
    canvasRef,
    barcodeCanvasRef,
    cameraReady,
    cameraError,
    resetLastScan
  } = useCameraCodeScanner({
    isOpen: true,
    multiScan: true,
    onMultiDecode: handleMultiDecode,
    cooldownMs: 2000
  });

  // 비디오 좌표 → 화면 픽셀 좌표 변환
  const computeOverlayStyle = (box) => {
    const container = cameraContainerRef.current;
    if (!container || !box.rect || !box.videoWidth || !box.videoHeight) return null;
    const cW = container.clientWidth;
    const cH = container.clientHeight;
    if (!cW || !cH) return null;

    const scale = Math.max(cW / box.videoWidth, cH / box.videoHeight);
    const renderedW = box.videoWidth * scale;
    const renderedH = box.videoHeight * scale;
    const offsetX = (cW - renderedW) / 2;
    const offsetY = (cH - renderedH) / 2;

    const dispX = box.rect.x * scale + offsetX;
    const dispY = box.rect.y * scale + offsetY;
    const dispW = Math.max(46, box.rect.width * scale);
    const dispH = Math.max(30, box.rect.height * scale);
    const left = isMirrored ? (cW - dispX - dispW) : dispX;

    return {
      left: `${Math.max(4, Math.min(cW - dispW - 4, left))}px`,
      top: `${Math.max(28, Math.min(cH - dispH - 4, dispY))}px`,
      width: `${Math.min(cW - 8, dispW)}px`,
      height: `${Math.min(cH - 32, dispH)}px`
    };
  };

  return (
    <div className={styles.container}>
      <header className={styles.header}>
        <h1>🔍 제품 찾기</h1>
      </header>

      <main className={styles.contentWrapper}>
        {/* 찾을 조건 입력 */}
        <section className={styles.card}>
          <div className={styles.ruleInputRow}>
            <input
              type="text"
              className={styles.ruleInput}
              value={ruleInput}
              onChange={(e) => setRuleInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddRule();
                }
              }}
              placeholder="찾을 제품을 선택하거나, 시리얼 넘버 일부를 입력해주세요"
            />
            <button type="button" className={styles.addRuleBtn} onClick={() => handleAddRule()}>
              추가
            </button>
          </div>

          {!loadingData && dataError && (
            <div className={styles.errorText}>장비 목록 로드 실패 (시리얼 매칭은 정상 동작)</div>
          )}

          {/* 자동완성 추천 */}
          {suggestions.length > 0 && (
            <div className={styles.suggestBox}>
              {suggestions.map((eq) => (
                <button
                  key={eq.serial}
                  type="button"
                  className={styles.suggestItem}
                  onClick={() => handleAddRule(eq.serial, true)}
                >
                  <div>
                    <strong>{eq.name}</strong>{' '}
                    <span className={styles.suggestSerial}>{eq.serial}</span>
                  </div>
                  <span className={styles.suggestMeta}>
                    {eq.location} · {eq.status}
                  </span>
                </button>
              ))}
            </div>
          )}

          {/* 등록된 조건 칩 */}
          {rules.length > 0 && (
            <div className={styles.rulesList}>
              {rules.map((r) => (
                <span key={r.id} className={styles.ruleChip}>
                  <span>{r.value}</span>
                  <button
                    type="button"
                    className={styles.ruleChipRemove}
                    onClick={() => handleRemoveRule(r.id)}
                    aria-label="조건 삭제"
                  >
                    ×
                  </button>
                </span>
              ))}
              <button
                type="button"
                className={styles.clearRulesBtn}
                onClick={() => setRules([])}
              >
                전체 삭제
              </button>
            </div>
          )}
        </section>

        {/* 발견 알림 배너 */}
        {latestMatch && (
          <section className={styles.foundBanner}>
            <div className={styles.foundBannerMain}>
              <div className={styles.foundBannerTitle}>
                발견: {latestMatch.name} — {latestMatch.serial}
              </div>
              <div className={styles.foundBannerMeta}>
                {latestMatch.location} · {latestMatch.status} · {latestMatch.time}
              </div>
            </div>
            <button
              type="button"
              className={styles.foundBannerClose}
              onClick={() => setLatestMatch(null)}
            >
              확인
            </button>
          </section>
        )}

        {/* 카메라 스캐너 (자동 실행) */}
        <section className={styles.scannerCard}>
          <div className={styles.scannerTopBar}>
            <div className={styles.scannerStatus}>
              <span className={cameraReady ? styles.liveDot : styles.liveDotIdle} />
              <span>{cameraReady ? '스캔 중' : '카메라 준비 중...'}</span>
            </div>
            <div className={styles.scannerBtnGroup}>
              <button
                type="button"
                className={`${styles.toolBtn} ${isMirrored ? styles.toolBtnActive : ''}`}
                onClick={() => setIsMirrored((v) => !v)}
              >
                {isMirrored ? '반전 ON' : '반전 OFF'}
              </button>
              <button
                type="button"
                className={styles.toolBtn}
                onClick={() => resetLastScan()}
              >
                재감지
              </button>
            </div>
          </div>

          <div
            ref={cameraContainerRef}
            className={`${styles.cameraViewport} ${isFlashing ? styles.cameraViewportMatchFlash : ''}`}
          >
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              style={{
                width: '100%',
                height: '100%',
                objectFit: 'cover',
                transform: isMirrored ? 'scaleX(-1)' : 'none',
                display: cameraError ? 'none' : 'block'
              }}
            />
            <canvas ref={canvasRef} style={{ display: 'none' }} />
            <canvas ref={barcodeCanvasRef} style={{ display: 'none' }} />

            {!cameraReady && !cameraError && (
              <div className={styles.cameraOverlayMsg}>카메라를 준비 중입니다...</div>
            )}

            {cameraError && (
              <div className={styles.cameraErrorMsg}>{cameraError}</div>
            )}

            {overlayBoxes.map((box) => {
              const boxStyle = computeOverlayStyle(box);
              if (!boxStyle) return null;
              return (
                <div
                  key={box.id}
                  className={box.isMatch ? styles.overlayBoxMatch : styles.overlayBoxOther}
                  style={boxStyle}
                >
                  <span className={box.isMatch ? styles.overlayTagMatch : styles.overlayTagOther}>
                    {box.label}
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        {/* 발견된 항목 / 불일치 */}
        <section className={styles.resultsGrid}>
          <div className={styles.card}>
            <div className={styles.cardTitleRow}>
              <h2 className={styles.cardTitle}>
                발견된 항목 <span className={styles.countBadgeGreen}>{foundHistory.length}</span>
              </h2>
              {foundHistory.length > 0 && (
                <button
                  type="button"
                  className={styles.clearRulesBtn}
                  onClick={() => {
                    setFoundHistory([]);
                    setLatestMatch(null);
                  }}
                >
                  지우기
                </button>
              )}
            </div>
            {foundHistory.length === 0 ? (
              <div className={styles.emptyState}>없음</div>
            ) : (
              <div className={styles.resultList}>
                {foundHistory.map((item) => (
                  <div key={item.id} className={styles.matchItem}>
                    <div className={styles.matchItemTop}>
                      <span className={styles.matchItemName}>{item.name}</span>
                      <span className={styles.matchItemTime}>{item.time}</span>
                    </div>
                    <div className={styles.matchItemMeta}>
                      {item.serial} · {item.location} · {item.status}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className={styles.card}>
            <div className={styles.cardTitleRow}>
              <h2 className={styles.cardTitle}>
                불일치 <span className={styles.countBadgeGray}>{mismatchHistory.length}</span>
              </h2>
              {mismatchHistory.length > 0 && (
                <button
                  type="button"
                  className={styles.clearRulesBtn}
                  onClick={() => setMismatchHistory([])}
                >
                  지우기
                </button>
              )}
            </div>
            {mismatchHistory.length === 0 ? (
              <div className={styles.emptyState}>없음</div>
            ) : (
              <div className={styles.resultList}>
                {mismatchHistory.map((item) => (
                  <div key={item.id} className={styles.otherItem}>
                    <div className={styles.otherItemMain}>
                      <span className={styles.otherItemSerial}>{item.serial}</span>
                      <span className={styles.otherItemName}>
                        {item.name} ({item.location})
                      </span>
                    </div>
                    <span className={styles.hintText}>{item.time}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
};

export default ProductFinderPage;
