import React, { useState, useEffect, useMemo, useCallback, useRef, useLayoutEffect } from 'react';
import { getEquipmentData } from '../services/api';
import { getForceCacheData, setCacheData, CACHE_KEYS } from '../utils/dataCache';
import useCameraCodeScanner, { playScannerBeep, extractSerialFromScannedCode } from '../hooks/useCameraCodeScanner';
import BarcodeSvg from '../components/BarcodeSvg';
import styles from './LabelPrintPage.module.css';

// 칸 너비와 실제 글자 폭을 측정해 넘치면 폰트 크기를 자동으로 축소하는 시리얼 라인
const AutoFitSerialLine = ({ serial, formatSerial, maxFontPt = 25, minFontPt = 7, highlightAlpha }) => {
  const containerRef = useRef(null);
  const valueRef = useRef(null);
  const prefixRef = useRef(null);
  const [fontPt, setFontPt] = useState(maxFontPt);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const valueEl = valueRef.current;
    const prefixEl = prefixRef.current;
    if (!container || !valueEl || !prefixEl) return;

    const maxWidth = container.clientWidth;
    if (!maxWidth) return;

    const applySize = (pt) => {
      const prefixPt = pt < 14 ? Math.max(6, Number((pt * 0.72).toFixed(1))) : 11;
      prefixEl.style.fontSize = `${prefixPt}pt`;
      valueEl.style.fontSize = `${pt}pt`;
    };

    // 1) 최대 폰트로 먼저 측정
    let nextPt = maxFontPt;
    applySize(nextPt);

    const getUsedWidth = () => prefixEl.getBoundingClientRect().width + valueEl.getBoundingClientRect().width;
    let usedWidth = getUsedWidth();

    if (usedWidth > maxWidth) {
      // 2) 비례 추정치로 1차 축소 (안전 여유 98%)
      const ratio = (maxWidth / usedWidth) * 0.98;
      nextPt = Math.max(minFontPt, Math.floor(maxFontPt * ratio * 2) / 2);
      applySize(nextPt);

      // 3) 여전히 넘치면 0.5pt 단위로 미세 축소
      let guard = 0;
      while (getUsedWidth() > maxWidth && nextPt > minFontPt && guard < 40) {
        nextPt = Math.max(minFontPt, Number((nextPt - 0.5).toFixed(1)));
        applySize(nextPt);
        guard += 1;
      }
    }

    setFontPt(nextPt);
  }, [serial, maxFontPt, minFontPt, highlightAlpha]);

  const prefixPt = fontPt < 14 ? Math.max(6, Number((fontPt * 0.72).toFixed(1))) : 11;

  return (
    <div
      ref={containerRef}
      style={{
        width: '100%',
        color: '#000000',
        fontWeight: '800',
        lineHeight: '1.05',
        letterSpacing: '-0.5px',
        marginBottom: '0',
        display: 'flex',
        alignItems: 'baseline',
        whiteSpace: 'nowrap',
        overflow: 'hidden'
      }}
    >
      <span
        ref={prefixRef}
        style={{ fontSize: `${prefixPt}pt`, fontWeight: '600', letterSpacing: '0', flexShrink: 0 }}
      >
        S/N:&nbsp;
      </span>
      <span
        ref={valueRef}
        style={{ fontSize: `${fontPt}pt`, display: 'inline-block', flexShrink: 0 }}
      >
        {formatSerial(serial)}
      </span>
    </div>
  );
};

const LabelPrintPage = () => {
  const [domain, setDomain] = useState('https://demodevice.kr');
  const [allEquipments, setAllEquipments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // 다중 시리얼 넘버 텍스트 입력 상태
  const [serialInputText, setSerialInputText] = useState('');

  // 개별 장비 검색 (시리얼 넘버 일부 / 제품명 일부) 및 카메라 바코드 리더 상태
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedSearchSerial, setSelectedSearchSerial] = useState(null);
  const [isSearchCameraOpen, setIsSearchCameraOpen] = useState(false);
  const [isSearchCameraMirrored, setIsSearchCameraMirrored] = useState(true);
  const [lastCameraScanText, setLastCameraScanText] = useState('');

  // 사용자가 수정한 장비명 맵: { [serial]: customName }
  const [customNameMap, setCustomNameMap] = useState({});

  // 선택된 인쇄 대기열: [{ id, name, serial, location, type: 'barcode' | 'qr', qty: number }]
  // 기본값: 0개 (빈 목록)
  const [printQueue, setPrintQueue] = useState([]);

  // 인쇄 용지 포맷: 'a4_formtec' (A4 88.9x52mm 2열 5행) | 'nemonic_80' (네모닉 전용 80x80mm 1열)
  const [paperFormat, setPaperFormat] = useState('a4_formtec');

  // 인쇄 옵션 (기존 QR 인쇄 설정과 100% 동일)
  const [col2Gap, setCol2Gap] = useState(8.0); // 양쪽 열 바깥쪽으로 대칭 이동 (기본 8.0mm)
  const [topMargin, setTopMargin] = useState(19.0); // A4 상단 여백 (mm)
  const [rowGap, setRowGap] = useState(2.5); // 행 간 세로 간격 (기본 2.5mm) - 아랫줄 밀림 보정
  const [startSlotOffset, setStartSlotOffset] = useState(0); // 1페이지 시작 위치 오프셋 (0~9)
  const [highlightAlpha, setHighlightAlpha] = useState(true); // 시리얼 넘버 알파벳 하이라이트 여부

  // 헬퍼: raw 리스트로부터 고유 장비 맵 생성
  const processRawEquipments = (rawList) => {
    const serialMap = new Map();
    [...rawList].reverse().forEach(item => {
      const serial = (
        item.serial ||
        item.serialNumber ||
        item['시리얼넘버'] ||
        item['시리얼 넘버'] ||
        item['시리얼'] ||
        item['S/N'] ||
        item['SN'] ||
        ''
      ).toString().trim();

      const name = (
        item.name ||
        item['제품명'] ||
        item['장비명'] ||
        item['이름'] ||
        '이름 없음'
      ).toString().trim();

      const location = (
        item.location ||
        item['보관위치'] ||
        item['위치'] ||
        '본사'
      ).toString().trim();

      if (serial) {
        const cleanS = serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
        if (cleanS && !serialMap.has(cleanS)) {
          serialMap.set(cleanS, {
            id: item.id || serial,
            name: name,
            serial: serial,
            location: location
          });
        }
      }
    });
    return Array.from(serialMap.values());
  };

  // 구글 시트에서 전체 장비 데이터 가져오기 (캐시 즉시 로드 + 백그라운드 갱신)
  useEffect(() => {
    // ⚡ 1. 캐시 데이터 즉시 로드 (0.01초 만에 장비명 매칭 준비)
    const cachedEquipment = getForceCacheData(CACHE_KEYS.EQUIPMENT);
    if (cachedEquipment && cachedEquipment.length > 0) {
      const processed = processRawEquipments(cachedEquipment);
      setAllEquipments(processed);
      setLoading(false);
    }

    const fetchEquipments = async () => {
      try {
        setError(null);
        const data = await getEquipmentData();

        let rawList = [];
        if (Array.isArray(data)) {
          rawList = data;
        } else if (data && typeof data === 'object') {
          rawList = data.equipments || data.items || data.rows || data.data || [];
          if (!Array.isArray(rawList)) {
            const firstArray = Object.values(data).find(v => Array.isArray(v));
            rawList = firstArray || [];
          }
        }

        const processed = processRawEquipments(rawList);
        setAllEquipments(processed);
        if (rawList.length > 0) {
          setCacheData(CACHE_KEYS.EQUIPMENT, rawList);
        }
      } catch (err) {
        console.error('장비 데이터 로드 실패:', err);
        setError(err.message);
      } finally {
        setLoading(false);
      }
    };

    fetchEquipments();
  }, []);

  // 시리얼 넘버 데이터베이스 검색용 인덱스 맵 (대소문자/특수문자 무시)
  const equipmentLookupMap = useMemo(() => {
    const map = new Map();
    allEquipments.forEach(eq => {
      const clean = eq.serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      map.set(clean, eq);
    });
    return map;
  }, [allEquipments]);

  // 입력된 텍스트에서 시리얼 넘버들을 파싱하여 장비 객체 목록 생성
  const parsedEnteredItems = useMemo(() => {
    if (!serialInputText.trim()) return [];

    const lines = serialInputText
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0);

    return lines.map((line, idx) => {
      const trimmedSerial = line;
      const clean = trimmedSerial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      const matched = equipmentLookupMap.get(clean);

      const defaultName = matched ? matched.name : '신규 등록 제품';
      const finalName = customNameMap[trimmedSerial] || defaultName;
      const location = matched ? (matched.location || '본사') : '신규등록';

      return {
        id: `entered_${idx}_${trimmedSerial}`,
        serial: trimmedSerial,
        name: finalName,
        location: location,
        isMatched: Boolean(matched)
      };
    });
  }, [serialInputText, equipmentLookupMap, customNameMap]);

  // 시리얼 넘버 / 제품명 부분 일치 검색 결과
  const searchResults = useMemo(() => {
    const trimmed = searchQuery.trim().toLowerCase();
    if (!trimmed) return [];

    const tokens = trimmed.split(/\s+/).filter(Boolean);
    const matches = allEquipments.filter(eq => {
      const nameLower = (eq.name || '').toLowerCase();
      const serialLower = (eq.serial || '').toLowerCase();
      const cleanSerial = serialLower.replace(/[^a-z0-9]/g, '');

      return tokens.every(token => {
        const cleanToken = token.replace(/[^a-z0-9]/g, '');
        return (
          nameLower.includes(token) ||
          serialLower.includes(token) ||
          (cleanToken && cleanSerial.includes(cleanToken))
        );
      });
    });

    const cleanQuery = trimmed.replace(/[^a-z0-9]/g, '');
    matches.sort((a, b) => {
      const aSerial = a.serial.toLowerCase();
      const bSerial = b.serial.toLowerCase();
      const aExact = aSerial.replace(/[^a-z0-9]/g, '') === cleanQuery ? 0 : 1;
      const bExact = bSerial.replace(/[^a-z0-9]/g, '') === cleanQuery ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;

      const aStarts = (aSerial.startsWith(trimmed) || a.name.toLowerCase().startsWith(trimmed)) ? 0 : 1;
      const bStarts = (bSerial.startsWith(trimmed) || b.name.toLowerCase().startsWith(trimmed)) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;

      return a.name.localeCompare(b.name, 'ko') || aSerial.localeCompare(bSerial);
    });

    return matches;
  }, [searchQuery, allEquipments]);

  const selectedSearchItem = useMemo(() => {
    if (!selectedSearchSerial) return null;
    return searchResults.find(eq => eq.serial === selectedSearchSerial)
      || allEquipments.find(eq => eq.serial === selectedSearchSerial)
      || null;
  }, [selectedSearchSerial, searchResults, allEquipments]);

  // 📷 카메라 바코드/QR 스캔 시 검색창에 시리얼 넘버 자동 입력
  const handleSearchCameraDecode = useCallback((rawText) => {
    const extractedSerial = extractSerialFromScannedCode(rawText);
    if (!extractedSerial) return;

    const cleanScanned = extractedSerial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    const matched = equipmentLookupMap.get(cleanScanned);

    setSearchQuery(matched ? matched.serial : extractedSerial);
    setSelectedSearchSerial(matched ? matched.serial : null);
    setLastCameraScanText(matched ? `${matched.serial} (${matched.name})` : extractedSerial);
    playScannerBeep(true);
  }, [equipmentLookupMap]);

  const {
    videoRef: searchVideoRef,
    canvasRef: searchCanvasRef,
    barcodeCanvasRef: searchBarcodeCanvasRef,
    cameraReady: searchCameraReady,
    cameraError: searchCameraError
  } = useCameraCodeScanner({
    isOpen: isSearchCameraOpen,
    onDecode: handleSearchCameraDecode,
    cooldownMs: 1800
  });

  // 미등록 시리얼을 아래 다중 입력창으로 바로 넘기기
  const handleAppendSearchToTextarea = (serialText) => {
    const trimmed = (serialText || '').trim();
    if (!trimmed) return;
    setSerialInputText(prev => {
      const existingLines = prev.split('\n').map(l => l.trim()).filter(Boolean);
      if (existingLines.some(l => l.toLowerCase() === trimmed.toLowerCase())) {
        return prev;
      }
      return prev.trim() ? `${prev.trim()}\n${trimmed}` : trimmed;
    });
  };

  // 제품명 직접 수정
  const handleNameChange = (serial, newName) => {
    setCustomNameMap(prev => ({ ...prev, [serial]: newName }));
  };

  // 대기열에 아이템 추가
  const addToQueue = (item, type = 'barcode') => {
    setPrintQueue(prev => {
      const existingIdx = prev.findIndex(q => q.serial === item.serial && q.type === type);
      if (existingIdx >= 0) {
        return prev.map((q, idx) => (idx === existingIdx ? { ...q, qty: q.qty + 1 } : q));
      }
      return [...prev, { ...item, type, qty: 1 }];
    });
  };

  // 대기열 수량 조절
  const updateQueueQty = (serial, type, delta) => {
    setPrintQueue(prev => {
      return prev
        .map(q => {
          if (q.serial === serial && q.type === type) {
            const nextQty = q.qty + delta;
            return nextQty > 0 ? { ...q, qty: nextQty } : null;
          }
          return q;
        })
        .filter(Boolean);
    });
  };

  // 대기열에서 아이템 삭제
  const removeFromQueue = (serial, type) => {
    setPrintQueue(prev => prev.filter(q => !(q.serial === serial && q.type === type)));
  };

  // 입력된 모든 장비를 바코드로 일괄 추가
  const handleAddAllAsBarcode = () => {
    if (parsedEnteredItems.length === 0) {
      alert('시리얼 넘버를 먼저 입력해 주세요.');
      return;
    }
    parsedEnteredItems.forEach(item => {
      addToQueue(item, 'barcode');
    });
  };

  // 입력된 모든 장비를 QR로 일괄 추가
  const handleAddAllAsQr = () => {
    if (parsedEnteredItems.length === 0) {
      alert('시리얼 넘버를 먼저 입력해 주세요.');
      return;
    }
    parsedEnteredItems.forEach(item => {
      addToQueue(item, 'qr');
    });
  };

  // 텍스트 및 대기열 전체 비우기
  const handleResetAll = () => {
    setSerialInputText('');
    setPrintQueue([]);
  };

  // 예시 시리얼 넘버 입력
  const handleLoadSampleSerials = () => {
    const sample = [
      '2233FD2H3N58',
      '2445WDU0SLA8',
      '7276FF0045060FA2',
      '7276FF0045060F90',
      '2621DM1G0DT9',
      '2621DMSG0069',
      '2616CG141WP9'
    ].join('\n');
    setSerialInputText(sample);
  };

  // ===== 최종 출력 데이터 목록 계산 (실시간 장비명/커스텀명 동적 조회) =====
  const targetLabelList = useMemo(() => {
    const rawTarget = [];

    // 대기열 아이템들을 qty 수량만큼 반복
    printQueue.forEach(item => {
      const count = item.qty || 1;
      const clean = (item.serial || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      const matched = equipmentLookupMap.get(clean);

      // 💡 대기열에 담긴 후 데이터가 비동기로 로드되었더라도 실시간 최신 장비명 반영
      const customName = customNameMap[item.serial];
      const liveName = customName || (matched ? matched.name : '') || (item.name && item.name !== '신규 등록 제품' ? item.name : '') || (matched ? matched.name : '신규 등록 제품');
      const liveLocation = (matched ? matched.location : item.location) || '본사';

      for (let c = 0; c < count; c++) {
        rawTarget.push({
          ...item,
          name: liveName,
          location: liveLocation,
          isBlank: false,
          uniqueKey: `${item.serial}_${item.type}_${c}`
        });
      }
    });

    // 시작 위치 오프셋 (A4 폼텍 재활용 시에만 적용, 네모닉은 1장씩 출력하므로 0)
    const effectiveOffset = paperFormat === 'a4_formtec' ? startSlotOffset : 0;
    const finalSlots = [];
    for (let i = 0; i < effectiveOffset; i++) {
      finalSlots.push({ isBlank: true, id: `blank_${i}` });
    }
    finalSlots.push(...rawTarget);

    return finalSlots;
  }, [printQueue, paperFormat, startSlotOffset, equipmentLookupMap, customNameMap]);

  const totalActualLabels = targetLabelList.filter(s => !s.isBlank).length;
  // A4 폼텍은 10개/페이지, 네모닉은 1장당 1개 출력
  const totalPages = paperFormat === 'a4_formtec'
    ? Math.ceil(targetLabelList.length / 10)
    : totalActualLabels;

  // 기존 QrPrintPage.js와 100% 동일한 시리얼 포맷 함수 (QR 라벨용)
  const formatSerial = (serialText) => {
    if (!serialText) return '';
    const parts = serialText.toString().split(/([a-zA-Z가-힣_#-]+)/g);
    return (
      <span>
        {parts.map((part, index) => {
          if (!part) return null;
          if (highlightAlpha && /[a-zA-Z가-힣_#-]/.test(part)) {
            return <span key={index} style={{ backgroundColor: '#d9d9d9' }}>{part}</span>;
          }
          return <span key={index}>{part}</span>;
        })}
      </span>
    );
  };

  return (
    <div className={styles.container}>
      {/* ===== 인쇄 및 화면 전용 동적 CSS (A4 폼텍 vs 네모닉 80x80mm) ===== */}
      <style>{`
        @media print {
          @page {
            size: ${paperFormat === 'a4_formtec' ? 'A4 portrait' : '80mm 80mm'};
            margin: 0 !important;
          }
          html, body {
            margin: 0 !important;
            padding: 0 !important;
            background: #fff !important;
            width: ${paperFormat === 'a4_formtec' ? '210mm' : '80mm'} !important;
            height: auto !important;
            min-height: auto !important;
            overflow: visible !important;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          .no-print {
            display: none !important;
          }
          /* 부모 레이아웃의 고정 높이 및 overflow:hidden 완전 해제 */
          div, main, aside, section, article {
            height: auto !important;
            max-height: none !important;
            overflow: visible !important;
            position: static !important;
          }
          .label-sheet-wrapper {
            width: ${paperFormat === 'a4_formtec' ? '210mm' : '80mm'} !important;
            margin: 0 !important;
            padding: 0 !important;
            background: #fff !important;
            display: block !important;
          }

          /* [A4 폼텍 전용 인쇄 스타일] */
          .label-page {
            width: 210mm !important;
            height: 297mm !important;
            min-height: 297mm !important;
            max-height: 297mm !important;
            padding-top: ${topMargin}mm !important;
            padding-left: calc(16.1mm - (${col2Gap}mm / 2)) !important;
            padding-right: calc(16.1mm - (${col2Gap}mm / 2)) !important;
            page-break-before: auto !important;
            page-break-after: always !important;
            break-after: page !important;
            box-sizing: border-box !important;
            display: grid !important;
            grid-template-columns: 88.9mm 88.9mm !important;
            grid-template-rows: repeat(5, 52mm) !important;
            column-gap: ${col2Gap}mm !important;
            row-gap: ${rowGap}mm !important;
            background: #fff !important;
            overflow: hidden !important;
          }
          .label-page:last-child {
            page-break-after: avoid !important;
            break-after: avoid !important;
          }
          .label-card {
            width: 88.9mm !important;
            height: 52mm !important;
            border: none !important;
            border-radius: 0 !important;
            box-shadow: none !important;
            margin: 0 !important;
            box-sizing: border-box !important;
            overflow: hidden !important;
            background: #fff !important;
          }
          .label-card.label-qr-card {
            padding: 2.5mm 3.0mm !important;
          }
          .label-card.label-barcode-card {
            padding: 2.5mm 4.0mm !important;
          }
          .label-card.blank-slot {
            visibility: hidden !important;
          }

          /* [네모닉 80x80mm 전용 인쇄 스타일: 1라벨 = 80mm x 80mm 1페이지 연속 출력] */
          .label-page-nemonic {
            width: 80mm !important;
            height: 80mm !important;
            min-height: 80mm !important;
            max-height: 80mm !important;
            page-break-before: auto !important;
            page-break-after: always !important;
            break-after: page !important;
            box-sizing: border-box !important;
            display: block !important;
            background: #fff !important;
            overflow: hidden !important;
            margin: 0 !important;
            padding: 0 !important;
          }
          .label-page-nemonic:last-child {
            page-break-after: avoid !important;
            break-after: avoid !important;
          }
          .label-card-nemonic {
            width: 80mm !important;
            height: 80mm !important;
            border: none !important;
            border-radius: 0 !important;
            box-shadow: none !important;
            margin: 0 !important;
            box-sizing: border-box !important;
            overflow: hidden !important;
            background: #fff !important;
          }
        }

        @media screen {
          .label-sheet-wrapper {
            max-width: ${paperFormat === 'a4_formtec' ? '920px' : '480px'};
            margin: 0 auto;
            padding: 10px 0;
          }

          /* A4 폼텍 화면 스타일: 실물 88.9mm x 52mm 규격 1:1 매칭 */
          .label-page {
            display: grid;
            grid-template-columns: repeat(2, 88.9mm);
            justify-content: center;
            gap: 12px;
            margin-bottom: 28px;
            padding: 16px;
            background: #ffffff;
            border: 2px dashed #94a3b8;
            border-radius: 12px;
            box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.04);
          }
          .label-card {
            position: relative;
            width: 88.9mm;
            height: 52mm;
            border: 1px solid #cbd5e1;
            border-radius: 6px;
            background: #ffffff;
            box-sizing: border-box;
            transition: box-shadow 0.15s ease, border-color 0.15s ease;
          }
          .label-card.label-qr-card {
            padding: 1.0mm 1.5mm;
          }
          .label-card.label-barcode-card {
            padding: 1.5mm 3.0mm;
          }
          .label-card:hover {
            box-shadow: 0 4px 10px rgba(0, 0, 0, 0.06);
          }
          .label-card.clickable-slot {
            cursor: pointer;
          }
          .label-card.clickable-slot:hover {
            border-color: #2563eb;
            box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.22);
          }
          .label-card.blank-slot {
            background: #f8fafc;
            border: 1px dashed #cbd5e1;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            gap: 4px;
            color: #94a3b8;
            font-size: 12px;
            font-weight: 600;
            text-align: center;
            padding: 8px;
          }
          .label-card.blank-slot.blank-skipped {
            background: #f1f5f9;
            border-color: #94a3b8;
            color: #64748b;
          }
          .label-card.blank-slot.blank-start {
            background: #eff6ff;
            border: 2px solid #2563eb;
            color: #1d4ed8;
          }
          .slot-order-pill {
            position: absolute;
            top: 4px;
            right: 4px;
            z-index: 5;
            font-size: 10px;
            font-weight: 700;
            padding: 2px 6px;
            border-radius: 999px;
            background: rgba(15, 23, 42, 0.72);
            color: #ffffff;
            opacity: 0;
            transition: opacity 0.12s ease, background 0.12s ease;
            pointer-events: none;
          }
          .label-card.clickable-slot:hover .slot-order-pill {
            opacity: 1;
          }
          .slot-order-pill.active {
            opacity: 1;
            background: #2563eb;
          }

          /* 네모닉 80x80mm 화면 스타일: 1칼럼 1줄씩 */
          .label-page-nemonic {
            width: 80mm;
            height: 80mm;
            margin-bottom: 24px;
            background: #ffffff;
            border: 2px dashed #2563eb;
            border-radius: 12px;
            box-shadow: 0 4px 12px rgba(37, 99, 235, 0.08);
            box-sizing: border-box;
            overflow: hidden;
            display: flex;
            flex-direction: column;
            transition: transform 0.15s ease, box-shadow 0.15s ease;
          }
          .label-page-nemonic:hover {
            transform: translateY(-2px);
            box-shadow: 0 6px 16px rgba(37, 99, 235, 0.18);
          }
          .label-card-nemonic {
            width: 100%;
            height: 100%;
            box-sizing: border-box;
          }
        }
      `}</style>

      {/* ===== 상단 컨트롤 바 (용지 선택 및 인쇄 옵션) ===== */}
      <header className={`no-print ${styles.topBar}`}>
        <div className={styles.titleGroup}>
          <h1>🏷️ 장비 바코드 / QR 라벨 출력 센터</h1>
          <p>
            {paperFormat === 'a4_formtec' ? (
              <>
                Formtec LS-3510 (88.9 × 52.0mm) · ⚠️ <strong>인쇄 설정: 용지 [A4], 여백 [없음(None)], 비율 [100%]</strong>
              </>
            ) : (
              <>
                네모닉 프린터 전용 (80.0 × 80.0mm 1열) · ⚠️ <strong>인쇄 설정: 용지 [80×80mm], 여백 [없음(None)], 비율 [100%]</strong>
              </>
            )}
          </p>
        </div>

        <div className={styles.controlsGroup}>
          {/* 1. 용지 규격 선택 (A4 폼텍 vs 네모닉 80x80) */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
            <span style={{ fontSize: '12px', color: '#1e40af', fontWeight: '700' }}>용지:</span>
            <select
              value={paperFormat}
              onChange={(e) => setPaperFormat(e.target.value)}
              className={styles.optionSelect}
              style={{ fontWeight: '700', borderColor: '#2563eb', color: '#1e3a8a', background: '#eff6ff' }}
            >
              <option value="a4_formtec">📄 A4 폼텍 LS-3510 (88.9×52mm, 2열)</option>
              <option value="nemonic_80">🏷️ 네모닉 전용 (80×80mm, 1열)</option>
            </select>
          </div>

          {/* 도메인 선택 */}
          <select
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            className={styles.optionSelect}
          >
            <option value="https://demodevice.kr">demodevice.kr (운영)</option>
            <option value="http://localhost:3000">localhost:3000 (로컬)</option>
          </select>

          {/* A4 폼텍 전용 옵션 (2열 이동 & 시작 칸 오프셋) */}
          {paperFormat === 'a4_formtec' ? (
            <>
              {/* 2열 이동 간격 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <span style={{ fontSize: '12px', color: '#475569', fontWeight: '600' }}>2열 이동:</span>
                <select
                  value={col2Gap}
                  onChange={(e) => setCol2Gap(parseFloat(e.target.value))}
                  className={styles.optionSelect}
                >
                  <option value={0}>0 mm (기본)</option>
                  <option value={1.5}>+1.5 mm</option>
                  <option value={2.0}>+2.0 mm</option>
                  <option value={2.5}>+2.5 mm</option>
                  <option value={3.0}>+3.0 mm</option>
                  <option value={3.5}>+3.5 mm</option>
                  <option value={4.0}>+4.0 mm</option>
                  <option value={5.0}>+5.0 mm</option>
                  <option value={5.5}>+5.5 mm</option>
                  <option value={6.0}>+6.0 mm</option>
                  <option value={7.0}>+7.0 mm</option>
                  <option value={8.0}>+8.0 mm (기본)</option>
                  <option value={9.0}>+9.0 mm</option>
                  <option value={10.0}>+10.0 mm</option>
                </select>
              </div>

              {/* 상단 여백 미세 조정 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <span style={{ fontSize: '12px', color: '#475569', fontWeight: '600' }}>상단 여백:</span>
                <select
                  value={topMargin}
                  onChange={(e) => setTopMargin(parseFloat(e.target.value))}
                  className={styles.optionSelect}
                >
                  <option value={16.5}>16.5 mm</option>
                  <option value={17.5}>17.5 mm</option>
                  <option value={18.5}>18.5 mm</option>
                  <option value={19.0}>19.0 mm (기본)</option>
                  <option value={20.0}>20.0 mm</option>
                  <option value={21.0}>21.0 mm</option>
                  <option value={22.0}>22.0 mm</option>
                  <option value={23.5}>23.5 mm</option>
                  <option value={25.0}>25.0 mm</option>
                </select>
              </div>

              {/* 행 간격 미세 조정 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <span style={{ fontSize: '12px', color: '#475569', fontWeight: '600' }}>행 간격:</span>
                <select
                  value={rowGap}
                  onChange={(e) => setRowGap(parseFloat(e.target.value))}
                  className={styles.optionSelect}
                >
                  <option value={0}>0 mm</option>
                  <option value={0.5}>+0.5 mm</option>
                  <option value={1.0}>+1.0 mm</option>
                  <option value={1.5}>+1.5 mm</option>
                  <option value={2.0}>+2.0 mm</option>
                  <option value={2.5}>+2.5 mm (기본)</option>
                  <option value={3.0}>+3.0 mm</option>
                </select>
              </div>

              {/* 시작 위치 오프셋 */}
              <select
                value={startSlotOffset}
                onChange={(e) => setStartSlotOffset(parseInt(e.target.value, 10))}
                className={styles.optionSelect}
                title="첫 페이지 시작 칸 번호"
              >
                <option value={0}>시작: 1번째 칸 (새 라벨지)</option>
                <option value={1}>시작: 2번째 칸부터</option>
                <option value={2}>시작: 3번째 칸부터</option>
                <option value={3}>시작: 4번째 칸부터</option>
                <option value={4}>시작: 5번째 칸부터</option>
                <option value={5}>시작: 6번째 칸부터</option>
                <option value={6}>시작: 7번째 칸부터</option>
                <option value={7}>시작: 8번째 칸부터</option>
                <option value={8}>시작: 9번째 칸부터</option>
                <option value={9}>시작: 10번째 칸부터</option>
              </select>
            </>
          ) : (
            <div style={{
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              fontSize: '11.5px',
              color: '#0369a1',
              background: '#e0f2fe',
              padding: '5px 9px',
              borderRadius: '6px',
              fontWeight: '700'
            }}>
              🖨️ 1칼럼(1줄씩) 단장 연속 출력
            </div>
          )}

          {/* 영문 하이라이트 */}
          <label style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '12px', fontWeight: '600', color: '#475569', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={highlightAlpha}
              onChange={(e) => setHighlightAlpha(e.target.checked)}
            />
            <span>영문 음영</span>
          </label>

          {/* 인쇄 버튼 */}
          <button
            onClick={() => window.print()}
            className={styles.btnPrimary}
            disabled={totalActualLabels === 0}
          >
            🖨️ 라벨 인쇄 ({totalActualLabels}장)
          </button>
        </div>
      </header>

      {/* ===== 2열 분할 레이아웃 (좌측 시리얼 입력/제품 스택 + 우측 라벨 시트 프리뷰) ===== */}
      <div className={styles.splitLayout}>
        {/* 좌측 패널: 시리얼 넘버 다중 입력 & 제품 스택 */}
        <aside className={`no-print ${styles.leftSidebar}`}>
          {/* 🔍 1개씩 검색해서 바코드/QR 추가 ('시리얼 넘버 입력' 위쪽) */}
          <div className={styles.searchBoxSection}>
            <div className={styles.sidebarTitle} style={{ marginBottom: '6px' }}>
              <span>🔍 장비 검색 추가 (시리얼 · 제품명)</span>
              <span style={{ fontSize: '11px', fontWeight: '600', color: loading ? '#2563eb' : '#64748b' }}>
                {loading ? '조회 중...' : `전체 ${allEquipments.length}대`}
              </span>
            </div>

            <div className={styles.searchInputWrap}>
              <div className={styles.searchInputInner}>
                <input
                  type="text"
                  className={styles.searchInput}
                  placeholder="시리얼 일부 또는 제품명 일부 입력 (예: 2628, Rally Bar)"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setSelectedSearchSerial(null);
                  }}
                />
                {searchQuery && (
                  <button
                    type="button"
                    className={styles.searchClearBtn}
                    onClick={() => {
                      setSearchQuery('');
                      setSelectedSearchSerial(null);
                      setLastCameraScanText('');
                    }}
                    title="검색어 지우기"
                  >
                    ×
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsSearchCameraOpen(prev => !prev);
                  setLastCameraScanText('');
                }}
                className={`${styles.btnCameraScan} ${isSearchCameraOpen ? styles.btnCameraScanActive : ''}`}
                title="카메라로 바코드/QR 스캔하여 시리얼 입력"
              >
                {isSearchCameraOpen ? '✕ 닫기' : '📷 스캔'}
              </button>
            </div>

            {/* 📷 인라인 카메라 바코드/QR 리더기 */}
            {isSearchCameraOpen && (
              <div className={styles.cameraPreviewBox}>
                <video
                  ref={searchVideoRef}
                  playsInline
                  muted
                  autoPlay
                  style={{
                    width: '100%',
                    height: '100%',
                    objectFit: 'cover',
                    transform: isSearchCameraMirrored ? 'scaleX(-1)' : 'none',
                    display: searchCameraError ? 'none' : 'block'
                  }}
                />
                <canvas ref={searchCanvasRef} style={{ display: 'none' }} />
                <canvas ref={searchBarcodeCanvasRef} style={{ display: 'none' }} />

                {searchCameraReady && !searchCameraError && (
                  <button
                    type="button"
                    onClick={() => setIsSearchCameraMirrored(prev => !prev)}
                    style={{
                      position: 'absolute',
                      top: '6px',
                      right: '6px',
                      zIndex: 4,
                      border: '1px solid rgba(255,255,255,0.45)',
                      background: isSearchCameraMirrored ? 'rgba(15, 118, 110, 0.85)' : 'rgba(15, 23, 42, 0.65)',
                      color: '#ffffff',
                      fontSize: '10.5px',
                      fontWeight: '700',
                      padding: '3px 7px',
                      borderRadius: '6px',
                      cursor: 'pointer'
                    }}
                    title="카메라 화면 좌우반전 전환 (바코드 인식에는 영향 없음)"
                  >
                    🪞 {isSearchCameraMirrored ? '좌우반전 ON' : '좌우반전 OFF'}
                  </button>
                )}

                {searchCameraReady && !searchCameraError && (
                  <div style={{
                    position: 'absolute',
                    width: '84%',
                    height: '96px',
                    border: '2.5px solid #34d399',
                    borderRadius: '10px',
                    boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.35)',
                    pointerEvents: 'none',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center'
                  }}>
                    <div style={{ width: '90%', height: '2px', background: 'rgba(52, 211, 153, 0.9)', boxShadow: '0 0 6px rgba(255,255,255,0.6)' }} />
                  </div>
                )}

                {!searchCameraReady && !searchCameraError && (
                  <div style={{ position: 'absolute', color: '#e2e8f0', fontSize: '12px', fontWeight: '600' }}>
                    📷 카메라 바코드 리더기 준비 중...
                  </div>
                )}

                {searchCameraError && (
                  <div style={{ padding: '12px', color: '#fecaca', fontSize: '12px', textAlign: 'center', lineHeight: '1.45' }}>
                    ⚠️ {searchCameraError}
                  </div>
                )}

                {lastCameraScanText && (
                  <div style={{
                    position: 'absolute',
                    bottom: '6px',
                    left: '8px',
                    right: '8px',
                    background: 'rgba(16, 185, 129, 0.92)',
                    color: '#ffffff',
                    fontSize: '11.5px',
                    fontWeight: '800',
                    padding: '4px 8px',
                    borderRadius: '6px',
                    textAlign: 'center',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap'
                  }}>
                    ✅ 인식됨: {lastCameraScanText}
                  </div>
                )}
              </div>
            )}

            {/* 검색 결과 목록 */}
            {searchQuery.trim().length > 0 && (
              searchResults.length > 0 ? (
                <>
                  <div style={{ fontSize: '11px', color: '#475569', marginTop: '6px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>검색 결과 {searchResults.length}건 (목록에서 선택 후 추가)</span>
                    {searchResults.length > 50 && <span>상위 50건 표시</span>}
                  </div>
                  <div className={styles.searchResultsList}>
                    {searchResults.slice(0, 50).map((item) => {
                      const isSelected = selectedSearchSerial === item.serial;
                      const barcodeItem = printQueue.find(q => q.serial === item.serial && q.type === 'barcode');
                      const qrItem = printQueue.find(q => q.serial === item.serial && q.type === 'qr');

                      return (
                        <div
                          key={item.serial}
                          onClick={() => setSelectedSearchSerial(isSelected ? null : item.serial)}
                          className={`${styles.searchResultItem} ${isSelected ? styles.searchResultItemSelected : ''}`}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', marginBottom: '2px' }}>
                            <span style={{ fontSize: '12.5px', fontWeight: '800', color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {item.name}
                            </span>
                            <span className={styles.cardLocation} style={{ flexShrink: 0 }}>
                              {item.location || '본사'}
                            </span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                            <span style={{ fontSize: '11.5px', fontFamily: "'Roboto Mono', monospace", fontWeight: '700', color: '#334155' }}>
                              S/N: {item.serial}
                            </span>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedSearchSerial(item.serial);
                                  addToQueue(item, 'barcode');
                                }}
                                className={styles.btnBarcodeAdd}
                                style={{ padding: '2px 7px', fontSize: '11px' }}
                              >
                                {barcodeItem ? `+ 바코드 (${barcodeItem.qty})` : '+ 바코드'}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedSearchSerial(item.serial);
                                  addToQueue(item, 'qr');
                                }}
                                className={styles.btnQrAdd}
                                style={{ padding: '2px 7px', fontSize: '11px' }}
                              >
                                {qrItem ? `+ QR (${qrItem.qty})` : '+ QR'}
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* 선택된 항목 전용 빠른 추가 바 */}
                  {selectedSearchItem && (
                    <div className={styles.searchSelectedBar}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: '11.5px', fontWeight: '800', color: '#1e3a8a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          선택됨: {selectedSearchItem.name}
                        </div>
                        <div style={{ fontSize: '11px', fontFamily: "'Roboto Mono', monospace", color: '#3b82f6', fontWeight: '600' }}>
                          {selectedSearchItem.serial}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }}>
                        <button
                          type="button"
                          onClick={() => addToQueue(selectedSearchItem, 'barcode')}
                          className={styles.btnBatchBarcode}
                          style={{ padding: '5px 8px', fontSize: '11px', flex: 'none' }}
                        >
                          📊 바코드 추가
                        </button>
                        <button
                          type="button"
                          onClick={() => addToQueue(selectedSearchItem, 'qr')}
                          className={styles.btnBatchQr}
                          style={{ padding: '5px 8px', fontSize: '11px', flex: 'none' }}
                        >
                          📱 QR 추가
                        </button>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div style={{ marginTop: '6px', padding: '8px 10px', background: '#ffffff', border: '1px dashed #cbd5e1', borderRadius: '6px', fontSize: '11.5px', color: '#64748b', textAlign: 'center', display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'center' }}>
                  <span>일치하는 장비가 없습니다. 신규 장비는 아래 입력창을 이용해 주세요.</span>
                  <button
                    type="button"
                    onClick={() => handleAppendSearchToTextarea(searchQuery)}
                    style={{
                      border: '1px solid #93c5fd',
                      background: '#eff6ff',
                      color: '#1d4ed8',
                      borderRadius: '6px',
                      padding: '4px 9px',
                      fontSize: '11px',
                      fontWeight: '700',
                      cursor: 'pointer'
                    }}
                  >
                    + &quot;{searchQuery.trim()}&quot; 아래 입력창에 추가
                  </button>
                </div>
              )
            )}
          </div>

          <div className={styles.sidebarHeader}>
            <div className={styles.sidebarTitle}>
              <span>📝 시리얼 넘버 입력 (줄바꿈 구분)</span>
              <button onClick={handleLoadSampleSerials} className={styles.btnReset} style={{ padding: '2px 6px', fontSize: '11px' }}>
                샘플 입력
              </button>
            </div>

            {/* 다중 시리얼 넘버 텍스트에어리어 */}
            <textarea
              className={styles.serialTextarea}
              placeholder="시리얼 넘버를 줄바꿈(엔터)하여 붙여넣으세요.&#13;&#10;예:&#13;&#10;2233FD2H3N58&#13;&#10;2445WDU0SLA8&#13;&#10;7276FF0045060FA2"
              value={serialInputText}
              onChange={(e) => setSerialInputText(e.target.value)}
            />

            {/* 일괄 추가 버튼 영역 */}
            <div className={styles.batchActionRow}>
              <button
                onClick={handleAddAllAsBarcode}
                className={styles.btnBatchBarcode}
                disabled={parsedEnteredItems.length === 0}
              >
                📊 + 전체 바코드 추가 ({parsedEnteredItems.length})
              </button>
              <button
                onClick={handleAddAllAsQr}
                className={styles.btnBatchQr}
                disabled={parsedEnteredItems.length === 0}
              >
                📱 + 전체 QR 추가 ({parsedEnteredItems.length})
              </button>
              <button
                onClick={handleResetAll}
                className={styles.btnReset}
                title="전체 비우기"
              >
                🧹 비우기
              </button>
            </div>
          </div>

          {/* 파싱된 장비 카드 스택 리스트 */}
          <div className={styles.equipmentListScroll}>
            <div className={styles.listHeaderInfo}>
              <span>인식된 제품 목록 ({parsedEnteredItems.length}개)</span>
              {loading && <span style={{ color: '#2563eb' }}>데이터 조회 중...</span>}
            </div>

            {error && (
              <div style={{ textAlign: 'center', padding: '10px', color: '#dc2626', fontSize: '12px' }}>
                ❌ 로드 실패: {error}
              </div>
            )}

            {parsedEnteredItems.length === 0 && !loading && (
              <div style={{ textAlign: 'center', padding: '40px 10px', color: '#94a3b8', fontSize: '12.5px' }}>
                위 텍스트창에 시리얼 넘버를 붙여넣으시면<br />
                구글 시트에서 제품명을 자동 조회하여<br />
                이곳에 제품 카드가 차곡차곡 쌓입니다.
              </div>
            )}

            {parsedEnteredItems.map((item, idx) => {
              const barcodeItem = printQueue.find(q => q.serial === item.serial && q.type === 'barcode');
              const qrItem = printQueue.find(q => q.serial === item.serial && q.type === 'qr');
              const inQueue = Boolean(barcodeItem || qrItem);

              return (
                <div key={`${item.serial}_${idx}`} className={`${styles.equipmentCard} ${inQueue ? styles.inQueue : ''}`}>
                  <div className={styles.cardHeader}>
                    {/* 제품명 (수정 가능 인풋) */}
                    <input
                      type="text"
                      value={item.name}
                      onChange={(e) => handleNameChange(item.serial, e.target.value)}
                      style={{
                        fontSize: '13px',
                        fontWeight: '800',
                        color: '#0f172a',
                        border: 'none',
                        borderBottom: '1px dotted #cbd5e1',
                        background: 'transparent',
                        padding: '1px 2px',
                        outline: 'none',
                        width: '75%'
                      }}
                      title="제품명을 수정할 수 있습니다"
                    />
                    <span className={styles.cardLocation} style={{ background: item.isMatched ? '#f1f5f9' : '#fef3c7', color: item.isMatched ? '#475569' : '#b45309' }}>
                      {item.isMatched ? item.location : '신규미등록'}
                    </span>
                  </div>

                  <div className={styles.cardSerial}>
                    S/N: {item.serial}
                  </div>

                  <div className={styles.cardActionRow}>
                    {/* 바코드 버튼/수량 */}
                    {barcodeItem ? (
                      <div className={`${styles.queueBadge} ${styles.barcode}`}>
                        <span>바코드:</span>
                        <button onClick={() => updateQueueQty(item.serial, 'barcode', -1)} className={styles.badgeQtyBtn}>-</button>
                        <span>{barcodeItem.qty}장</span>
                        <button onClick={() => updateQueueQty(item.serial, 'barcode', 1)} className={styles.badgeQtyBtn}>+</button>
                        <button onClick={() => removeFromQueue(item.serial, 'barcode')} style={{ border: 'none', background: 'transparent', color: '#6b7280', cursor: 'pointer', marginLeft: '2px' }}>×</button>
                      </div>
                    ) : (
                      <button onClick={() => addToQueue(item, 'barcode')} className={styles.btnBarcodeAdd}>
                        + 바코드
                      </button>
                    )}

                    {/* QR 버튼/수량 */}
                    {qrItem ? (
                      <div className={`${styles.queueBadge} ${styles.qr}`}>
                        <span>QR:</span>
                        <button onClick={() => updateQueueQty(item.serial, 'qr', -1)} className={styles.badgeQtyBtn}>-</button>
                        <span>{qrItem.qty}장</span>
                        <button onClick={() => updateQueueQty(item.serial, 'qr', 1)} className={styles.badgeQtyBtn}>+</button>
                        <button onClick={() => removeFromQueue(item.serial, 'qr')} style={{ border: 'none', background: 'transparent', color: '#6b7280', cursor: 'pointer', marginLeft: '2px' }}>×</button>
                      </div>
                    ) : (
                      <button onClick={() => addToQueue(item, 'qr')} className={styles.btnQrAdd}>
                        + QR
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

            {/* ===== 현재 인쇄 대기열 목록 (텍스트창을 지워도 이전 추가 장비 개별 삭제/수량조절 가능) ===== */}
            {printQueue.length > 0 && (
              <div style={{ marginTop: '14px', paddingTop: '12px', borderTop: '2px dashed #cbd5e1' }}>
                <div className={styles.listHeaderInfo} style={{ marginBottom: '8px' }}>
                  <span style={{ color: '#1e40af', fontWeight: '800' }}>
                    📦 현재 인쇄 대기열 ({printQueue.length}종 · {printQueue.reduce((a, c) => a + c.qty, 0)}장)
                  </span>
                  <button
                    onClick={() => setPrintQueue([])}
                    style={{
                      border: '1px solid #fecaca',
                      background: '#fef2f2',
                      color: '#dc2626',
                      borderRadius: '4px',
                      padding: '2px 6px',
                      fontSize: '11px',
                      fontWeight: '700',
                      cursor: 'pointer'
                    }}
                  >
                    대기열 비우기
                  </button>
                </div>

                {printQueue.map((q, qIdx) => {
                  const clean = (q.serial || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
                  const matched = equipmentLookupMap.get(clean);
                  const displayName = customNameMap[q.serial] || (matched ? matched.name : '') || q.name || '신규 등록 제품';

                  return (
                    <div
                      key={`queue_${q.serial}_${q.type}_${qIdx}`}
                      style={{
                        background: '#f8fafc',
                        border: '1px solid #cbd5e1',
                        borderRadius: '8px',
                        padding: '8px 10px',
                        marginBottom: '6px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '4px'
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                        <span style={{ fontSize: '12.5px', fontWeight: '800', color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {displayName}
                        </span>
                        <span style={{
                          fontSize: '10.5px',
                          fontWeight: '700',
                          padding: '1px 6px',
                          borderRadius: '4px',
                          flexShrink: 0,
                          background: q.type === 'barcode' ? '#e0e7ff' : '#fee2e2',
                          color: q.type === 'barcode' ? '#3730a3' : '#991b1b'
                        }}>
                          {q.type === 'barcode' ? '바코드' : 'QR'}
                        </span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ fontSize: '11.5px', color: '#475569', fontFamily: "'Roboto Mono', monospace", fontWeight: '600' }}>
                          S/N: {q.serial}
                        </span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                          <button
                            onClick={() => updateQueueQty(q.serial, q.type, -1)}
                            className={styles.badgeQtyBtn}
                            style={{ border: '1px solid #cbd5e1', borderRadius: '4px', background: '#fff', width: '20px', height: '20px' }}
                          >-</button>
                          <span style={{ fontSize: '11.5px', fontWeight: '700', minWidth: '28px', textAlign: 'center' }}>{q.qty}장</span>
                          <button
                            onClick={() => updateQueueQty(q.serial, q.type, 1)}
                            className={styles.badgeQtyBtn}
                            style={{ border: '1px solid #cbd5e1', borderRadius: '4px', background: '#fff', width: '20px', height: '20px' }}
                          >+</button>
                          <button
                            onClick={() => removeFromQueue(q.serial, q.type)}
                            style={{
                              border: '1px solid #fca5a5',
                              background: '#fee2e2',
                              color: '#b91c1c',
                              borderRadius: '4px',
                              padding: '2px 6px',
                              fontSize: '11px',
                              fontWeight: '700',
                              cursor: 'pointer',
                              marginLeft: '4px'
                            }}
                          >
                            삭제
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 사이드바 하단 큐 요약 */}
          <div className={styles.sidebarFooter}>
            <span style={{ fontSize: '12.5px', fontWeight: '800', color: '#1e40af' }}>
              📦 인쇄 대기열: {printQueue.reduce((a, c) => a + c.qty, 0)}장
            </span>
            <span style={{ fontSize: '11.5px', color: '#64748b' }}>
              {paperFormat === 'a4_formtec'
                ? `(A4 ${totalPages}페이지 소요)`
                : `(네모닉 80×80mm ${totalActualLabels}장 출력)`}
            </span>
          </div>
        </aside>

        {/* 우측 메인 뷰: 실물 미리보기 & 인쇄 영역 (A4 폼텍 vs 네모닉 80x80 1열) */}
        <main className={styles.rightMain}>
          <div className="label-sheet-wrapper">
            {totalActualLabels === 0 && paperFormat === 'nemonic_80' && (
              <div className="no-print" style={{ textAlign: 'center', padding: '80px 20px', background: '#ffffff', borderRadius: '12px', border: '1px solid #e2e8f0' }}>
                <div style={{ fontSize: '48px', marginBottom: '16px' }}>🏷️</div>
                <h3 style={{ fontSize: '18px', color: '#334155', marginBottom: '8px' }}>출력 대기열이 비어 있습니다</h3>
                <p style={{ fontSize: '13px', color: '#64748b' }}>
                  좌측에서 장비를 검색하거나 시리얼 넘버를 입력하신 후<br />
                  바코드 또는 QR을 추가하시면 이곳에 네모닉 80×80mm 라벨지가 즉시 렌더링됩니다.
                </p>
              </div>
            )}

            {/* ===== [A4 폼텍 LS-3510: 전체 10칸 미리 열어두고 클릭으로 시작 위치 설정] ===== */}
            {paperFormat === 'a4_formtec' && (
              <div
                className="no-print"
                style={{
                  marginBottom: '12px',
                  padding: '10px 14px',
                  background: '#eff6ff',
                  border: '1px solid #bfdbfe',
                  borderRadius: '10px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  flexWrap: 'wrap'
                }}
              >
                <div style={{ fontSize: '12.5px', color: '#1e3a8a', fontWeight: '600' }}>
                  💡 1페이지 칸(1~10번)을 <strong>직접 클릭</strong>하면 출력 시작 위치를 바로 설정할 수 있습니다.
                  <span style={{ marginLeft: '8px', color: '#2563eb', fontWeight: '800' }}>
                    (현재: {startSlotOffset + 1}번째 칸부터 시작{totalActualLabels === 0 ? ' · 좌측에서 장비를 추가해 주세요' : ''})
                  </span>
                </div>
                {startSlotOffset > 0 && (
                  <button
                    type="button"
                    onClick={() => setStartSlotOffset(0)}
                    style={{
                      border: '1px solid #93c5fd',
                      background: '#ffffff',
                      color: '#1d4ed8',
                      borderRadius: '6px',
                      padding: '4px 10px',
                      fontSize: '11.5px',
                      fontWeight: '700',
                      cursor: 'pointer'
                    }}
                  >
                    1번째 칸으로 초기화
                  </button>
                )}
              </div>
            )}

            {paperFormat === 'a4_formtec' && Array.from({ length: Math.max(1, totalPages) }, (_, pageIdx) => {
              const rawPageSlots = targetLabelList.slice(pageIdx * 10, (pageIdx + 1) * 10);
              const pageSlots = Array.from({ length: 10 }, (_, idx) => (
                rawPageSlots[idx] || { isBlank: true, isTrailing: true, id: `empty_${pageIdx}_${idx}` }
              ));
              const actualPageNum = pageIdx + 1;
              const isFirstPage = pageIdx === 0;

              return (
                <React.Fragment key={pageIdx}>
                  {/* 페이지 헤더 (화면 전용) */}
                  <div className="no-print" style={{ fontSize: '13px', fontWeight: '800', color: '#334155', marginBottom: '8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span>📄 {actualPageNum}페이지</span>
                      <span style={{ fontSize: '11px', color: '#64748b', fontWeight: 'normal' }}>
                        (1~10번째 칸 전체 표시 · {isFirstPage ? `${startSlotOffset + 1}번째 칸부터 출력` : `슬롯 ${pageIdx * 10 + 1} ~ ${(pageIdx + 1) * 10}`})
                      </span>
                    </div>
                    <span style={{ fontSize: '11px', color: '#2563eb', fontWeight: '600' }}>
                      Formtec LS-3510 (88.9 × 52.0mm)
                    </span>
                  </div>

                  {/* 10칸 그리드 페이지 */}
                  <div className="label-page">
                    {pageSlots.map((slot, slotIdx) => {
                      const isStartSlot = isFirstPage && slotIdx === startSlotOffset;
                      const isSkippedSlot = isFirstPage && slotIdx < startSlotOffset;
                      const handleSelectStartSlot = isFirstPage ? () => setStartSlotOffset(slotIdx) : undefined;

                      if (slot.isBlank) {
                        const blankClass = [
                          'label-card',
                          'blank-slot',
                          isFirstPage ? 'clickable-slot' : '',
                          isSkippedSlot ? 'blank-skipped' : '',
                          isStartSlot ? 'blank-start' : ''
                        ].filter(Boolean).join(' ');

                        return (
                          <div
                            key={slot.id || slotIdx}
                            onClick={handleSelectStartSlot}
                            className={blankClass}
                            title={isFirstPage ? `클릭하면 ${slotIdx + 1}번째 칸부터 출력 시작` : ''}
                          >
                            <span style={{ fontSize: '13px', fontWeight: '800', color: isStartSlot ? '#1d4ed8' : '#475569' }}>
                              {slotIdx + 1}번째 칸
                            </span>
                            {isStartSlot ? (
                              <span style={{ fontSize: '11.5px', fontWeight: '700', color: '#2563eb' }}>
                                ▶ 여기서부터 출력 시작
                              </span>
                            ) : isSkippedSlot ? (
                              <span style={{ fontSize: '11px', color: '#64748b' }}>
                                [건너뜀 · 클릭 시 여기서 시작]
                              </span>
                            ) : (
                              <span style={{ fontSize: '11px', color: '#94a3b8' }}>
                                {isFirstPage ? '빈 칸 (클릭하여 시작 위치 지정)' : '빈 칸'}
                              </span>
                            )}
                          </div>
                        );
                      }

                      const serial = (slot.serial || '').toString().trim();
                      const name = slot.name || '미등록 장비';
                      const applyUrl = `${domain}/?action=apply&serial=${encodeURIComponent(serial)}`;
                      const returnUrl = `${domain}/?action=return&serial=${encodeURIComponent(serial)}`;
                      const applyQr = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(applyUrl)}`;
                      const returnQr = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(returnUrl)}`;

                      return slot.type === 'barcode' ? (
                        /* 📊 [A4 바코드 라벨 전용: 여백 최소화 & 글자/바코드 확대] */
                        <div
                          key={slot.uniqueKey || slotIdx}
                          onClick={handleSelectStartSlot}
                          title={isFirstPage ? `클릭하면 ${slotIdx + 1}번째 칸부터 출력 시작` : ''}
                          className={`label-card label-barcode-card ${isFirstPage ? 'clickable-slot' : ''}`}
                          style={{
                            width: '88.9mm',
                            height: '52mm',
                            padding: '2.5mm 4.0mm',
                            boxSizing: 'border-box',
                            display: 'flex',
                            flexDirection: 'column',
                            justifyContent: 'flex-start',
                            fontFamily: "'Malgun Gothic', '맑은 고딕', 'Noto Sans KR', sans-serif",
                            background: '#ffffff'
                          }}
                        >
                          {isFirstPage && (
                            <span className={`no-print slot-order-pill ${isStartSlot ? 'active' : ''}`}>
                              {isStartSlot ? `▶ 시작 (${slotIdx + 1}번)` : `${slotIdx + 1}번부터 시작`}
                            </span>
                          )}
                          {/* 0. Logo and Header (9mm logo + 9pt text) */}
                          <div style={{ display: 'flex', alignItems: 'center', gap: '2mm', marginBottom: '2.5mm' }}>
                            <img
                              src="/logo_ocean.png"
                              alt="Logo"
                              style={{ width: '9mm', height: '9mm', objectFit: 'contain' }}
                              onError={(e) => { e.target.style.display = 'none'; }}
                            />
                            <span style={{ fontSize: '9pt', color: '#000000', fontWeight: '600', whiteSpace: 'nowrap' }}>
                              오우션테크놀러지 Demo Device (02-2188-7737)
                            </span>
                          </div>

                          {/* 1. Product Name (13pt bold black) */}
                          <div style={{
                            fontSize: '13pt',
                            fontWeight: '700',
                            color: '#000000',
                            lineHeight: '1.2',
                            marginBottom: '2mm',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis'
                          }}>
                            {name}
                          </div>

                          {/* 2. Serial Number (칸 너비 기준 자동 폰트 축소: 기본 25pt → 넘치면 자동 축소) */}
                          <AutoFitSerialLine
                            serial={serial}
                            formatSerial={formatSerial}
                            maxFontPt={25}
                            minFontPt={7}
                            highlightAlpha={highlightAlpha}
                          />

                          {/* 3. Barcode (Left-aligned, height 52px, barWidth 1.25, 여백 제거) */}
                          <div style={{ marginTop: '0', marginBottom: '1mm', display: 'flex', justifyContent: 'flex-start' }}>
                            <BarcodeSvg
                              value={serial}
                              width={1.25}
                              height={52}
                              displayValue={false}
                            />
                          </div>
                        </div>
                      ) : (
                        /* 📱 [A4 듀얼 QR 라벨 전용: 상하 안전 여백 확보 및 52mm 높이 초과 방지] */
                        <div
                          key={slot.uniqueKey || slotIdx}
                          onClick={handleSelectStartSlot}
                          title={isFirstPage ? `클릭하면 ${slotIdx + 1}번째 칸부터 출력 시작` : ''}
                          className={`label-card label-qr-card ${isFirstPage ? 'clickable-slot' : ''}`}
                          style={{
                            width: '88.9mm',
                            height: '52mm',
                            padding: '2.5mm 3.0mm',
                            boxSizing: 'border-box',
                            display: 'flex',
                            flexDirection: 'column',
                            justifyContent: 'space-between',
                            fontFamily: "'Noto Sans KR', 'Inter', sans-serif",
                            background: '#ffffff'
                          }}
                        >
                          {isFirstPage && (
                            <span className={`no-print slot-order-pill ${isStartSlot ? 'active' : ''}`}>
                              {isStartSlot ? `▶ 시작 (${slotIdx + 1}번)` : `${slotIdx + 1}번부터 시작`}
                            </span>
                          )}
                          {/* 0. 헤더: 회사명 & 연락처 */}
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #cbd5e1', paddingBottom: '1.5px', marginBottom: '1px' }}>
                            <span style={{ fontSize: '9.5px', fontWeight: '800', color: '#1e293b' }}>
                              오우션테크놀러지 Demo Device
                            </span>
                            <span style={{ fontSize: '9px', color: '#475569', fontWeight: '700' }}>
                              02-2188-7737
                            </span>
                          </div>

                          {/* 1. 상단: 장비명 + 시리얼 (가독성 유지) */}
                          <div style={{ marginBottom: '1px' }}>
                            <div style={{ fontSize: '14px', fontWeight: '900', color: '#0f172a', lineHeight: '1.15', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {name}
                            </div>
                            <div style={{ fontSize: '12px', color: '#334155', fontWeight: '700', fontFamily: "'Inter', monospace", marginTop: '1px' }}>
                              S/N: {formatSerial(serial)}
                            </div>
                          </div>

                          {/* 2. 하단: 듀얼 QR (104px로 52mm 칸 내부 안전 여백 내 완벽 수납) */}
                          <div style={{ display: 'flex', gap: '4px', alignItems: 'center', justifyContent: 'space-between', flex: 1, paddingBottom: '0' }}>
                            {/* 대여 신청 QR */}
                            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flex: 1 }}>
                              <span style={{
                                width: '92%', textAlign: 'center', boxSizing: 'border-box',
                                fontSize: '9.5px', fontWeight: '800', color: '#fff', background: '#2563eb',
                                padding: '1.5px 0', borderRadius: '3px', marginBottom: '1.5px', letterSpacing: '-0.3px'
                              }}>🔵 대여 신청</span>
                              <img src={applyQr} alt="신청" style={{ width: '104px', height: '104px', border: '1px solid #94a3b8', borderRadius: '4px', background: '#fff' }} />
                            </div>

                            {/* 반납 처리 QR */}
                            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flex: 1 }}>
                              <span style={{
                                width: '92%', textAlign: 'center', boxSizing: 'border-box',
                                fontSize: '9.5px', fontWeight: '800', color: '#fff', background: '#dc2626',
                                padding: '1.5px 0', borderRadius: '3px', marginBottom: '1.5px', letterSpacing: '-0.3px'
                              }}>🔴 반납 처리</span>
                              <img src={returnQr} alt="반납" style={{ width: '104px', height: '104px', border: '1px solid #94a3b8', borderRadius: '4px', background: '#fff' }} />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </React.Fragment>
              );
            })}

            {/* ===== [네모닉 프린터 전용: 80mm × 80mm, 1칼럼 1줄씩 연속 출력 (1.5배 확대 및 고해상도)] ===== */}
            {paperFormat === 'nemonic_80' && targetLabelList.map((slot, labelIdx) => {
              if (slot.isBlank) return null;

              const serial = (slot.serial || '').toString().trim();
              const name = slot.name || '미등록 장비';
              const applyUrl = `${domain}/?action=apply&serial=${encodeURIComponent(serial)}`;
              const returnUrl = `${domain}/?action=return&serial=${encodeURIComponent(serial)}`;
              // ⚡ 네모닉 고해상도 출력을 위한 300x300 고화질 QR 코드 생성
              const applyQr = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(applyUrl)}`;
              const returnQr = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(returnUrl)}`;

              return (
                <div key={slot.uniqueKey || labelIdx} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                  {/* 화면 전용 개별 라벨 안내 헤더 */}
                  <div className="no-print" style={{
                    fontSize: '12px',
                    fontWeight: '700',
                    color: '#334155',
                    marginBottom: '6px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    width: '80mm',
                    maxWidth: '100%'
                  }}>
                    <span>🏷️ #{labelIdx + 1} ({slot.type === 'barcode' ? '바코드' : 'QR'})</span>
                    <span style={{ fontSize: '11px', color: '#0284c7', fontWeight: '600' }}>네모닉 (80 × 80mm · 1.5배 확대)</span>
                  </div>

                  {/* 80mm x 80mm 단일 라벨 페이지 (인쇄 시 1페이지 단위 출력) */}
                  <div className="label-page-nemonic">
                    {slot.type === 'barcode' ? (
                      /* 📊 [네모닉 바코드 라벨: 글자, 로고, 바코드 1.5배 확대 & 고해상도 최적화] */
                      <div
                        className="label-card-nemonic label-barcode-card"
                        style={{
                          width: '80mm',
                          height: '80mm',
                          padding: '4mm 4mm',
                          boxSizing: 'border-box',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'flex-start',
                          fontFamily: "'Malgun Gothic', '맑은 고딕', 'Noto Sans KR', sans-serif",
                          background: '#ffffff'
                        }}
                      >
                        {/* 0. Logo and Header (13mm logo + '오우션테크놀러지 Demo' 다음 줄에 전화번호) */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: '3mm', marginBottom: '3mm' }}>
                          <img
                            src="/logo_ocean.png"
                            alt="Logo"
                            style={{ width: '15mm', height: '15mm', objectFit: 'contain' }}
                            onError={(e) => { e.target.style.display = 'none'; }}
                          />
                          <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
                            <span style={{ fontSize: '14pt', color: '#000000', fontWeight: '800', lineHeight: '1.2' }}>
                              오우션테크놀러지 Demo
                            </span>
                            <span style={{ fontSize: '14pt', color: '#1e293b', fontWeight: '700', lineHeight: '1.2', marginTop: '0.8mm' }}>
                              02-2188-7737
                            </span>
                          </div>
                        </div>

                        {/* 1. Product Name (15pt bold black: 1.5배 확대) */}
                        <div style={{
                          fontSize: '20pt',
                          fontWeight: '700',
                          color: '#000000',
                          lineHeight: '1.2',
                          marginBottom: '3mm',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis'
                        }}>
                          {name}
                        </div>

                        {/* 2. Serial Number (칸 너비 기준 자동 폰트 축소: 기본 25pt → 넘치면 자동 축소) */}
                        <AutoFitSerialLine
                          serial={serial}
                          formatSerial={formatSerial}
                          maxFontPt={25}
                          minFontPt={7}
                          highlightAlpha={highlightAlpha}
                        />

                        {/* 3. Barcode (Left-aligned, height 66px, barWidth 1.65, 여백 제거) */}
                        <div style={{ marginTop: '0', marginBottom: '1.5mm', display: 'flex', justifyContent: 'flex-start' }}>
                          <BarcodeSvg
                            value={serial}
                            width={1.65}
                            height={66}
                            displayValue={false}
                          />
                        </div>
                      </div>
                    ) : (
                      /* 📱 [네모닉 듀얼 QR 라벨: 글자, 듀얼 QR(135px) 1.5배 확대 & 고해상도 최적화] */
                      <div
                        className="label-card-nemonic label-qr-card"
                        style={{
                          width: '80mm',
                          height: '80mm',
                          padding: '3mm 3.5mm',
                          boxSizing: 'border-box',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          fontFamily: "'Noto Sans KR', 'Inter', sans-serif",
                          background: '#ffffff'
                        }}
                      >
                        {/* 0. 헤더: 회사명 & 연락처 (1.5배 확대: 11.5px / 11px) */}
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1.5px solid #cbd5e1', paddingBottom: '2.5px', marginBottom: '2.5px' }}>
                          <span style={{ fontSize: '20px', fontWeight: '800', color: '#1e293b' }}>
                            오우션테크놀러지 Demo Device
                          </span>
                          <span style={{ fontSize: '20px', fontWeight: '600', color: '#475569' }}>
                            02-2188-7737
                          </span>
                        </div>

                        {/* 1. 상단: 장비명 + 시리얼 (1.5배 확대: 16.5px / 15px) */}
                        <div style={{ marginBottom: '2px' }}>
                          <div style={{ fontSize: '20px', fontWeight: '800', color: '#0f172a', lineHeight: '1.2', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {name}
                          </div>
                          <div style={{ fontSize: '20px', color: '#334155', fontWeight: '700', fontFamily: "'Inter', monospace", marginTop: '2px' }}>
                            S/N: {formatSerial(serial)}
                          </div>
                        </div>

                        {/* 2. 하단: 듀얼 QR (1.5배 확대: 135px 고해상도 듀얼) */}
                        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', justifyContent: 'space-between', flex: 1, paddingBottom: '1mm' }}>
                          {/* 대여 신청 QR */}
                          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flex: 1 }}>
                            <span style={{
                              fontSize: '20px', fontWeight: '800', color: '#fff', background: '#2563eb',
                              padding: '2px 8px', borderRadius: '4px', marginBottom: '2px', letterSpacing: '-0.3px'
                            }}>🔵 대여 신청</span>
                            <img src={applyQr} alt="신청" style={{ width: '120px', height: '120px', border: '1px solid #94a3b8', borderRadius: '5px', background: '#fff' }} />
                          </div>

                          {/* 반납 처리 QR */}
                          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flex: 1 }}>
                            <span style={{
                              fontSize: '20px', fontWeight: '800', color: '#fff', background: '#dc2626',
                              padding: '2px 8px', borderRadius: '4px', marginBottom: '2px', letterSpacing: '-0.3px'
                            }}>🔴 반납 처리</span>
                            <img src={returnQr} alt="반납" style={{ width: '120px', height: '120px', border: '1px solid #94a3b8', borderRadius: '5px', background: '#fff' }} />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </main>
      </div>
    </div>
  );
};

export default LabelPrintPage;
