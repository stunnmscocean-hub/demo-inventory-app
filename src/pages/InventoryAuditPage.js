import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { getEquipmentData, logInventoryAudit } from '../services/api';
import useCameraCodeScanner, { extractSerialFromScannedCode } from '../hooks/useCameraCodeScanner';
import styles from './InventoryAuditPage.module.css';

// 🔊 Web Audio API 기반 효과음 생성기 (외부 파일 없이 즉시 작동)
const playSound = (type) => {
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.connect(gain);
    gain.connect(ctx.destination);

    const now = ctx.currentTime;

    if (type === 'success') {
      // 띵! (높고 경쾌한 톤)
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, now); // A5
      osc.frequency.exponentialRampToValueAtTime(1760, now + 0.15); // A6
      gain.gain.setValueAtTime(0.3, now);
      gain.gain.exponentialRampToValueAtTime(0.01, now + 0.2);
      osc.start(now);
      osc.stop(now + 0.2);
    } else if (type === 'warning') {
      // 삐-익! (경고 톤)
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.setValueAtTime(330, now + 0.1);
      gain.gain.setValueAtTime(0.4, now);
      gain.gain.exponentialRampToValueAtTime(0.01, now + 0.3);
      osc.start(now);
      osc.stop(now + 0.3);
    } else if (type === 'duplicate') {
      // 뚜둥 (중복 톤)
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(523, now); // C5
      osc.frequency.setValueAtTime(392, now + 0.08); // G4
      gain.gain.setValueAtTime(0.3, now);
      gain.gain.exponentialRampToValueAtTime(0.01, now + 0.2);
      osc.start(now);
      osc.stop(now + 0.2);
    }
  } catch (e) {
    console.warn('Audio play failed:', e);
  }
};

const EMPTY_LOC_AUDIT = {
  serials: new Set(),
  logs: [],
  timeMap: {}
};

const getExpectedEquipmentsForLocation = (equipments, location) => {
  if (!location) return [];
  const locLower = location.toLowerCase();
  return equipments.filter(eq => {
    const isLocMatch = (eq.location || '').toLowerCase() === locLower;
    const cleanStatus = (eq.status || '').replace(/\s+/g, '').toLowerCase();
    const isCheckedOut = ['대여중', '대여신청', '사용중'].some(s => cleanStatus.includes(s.toLowerCase()));
    const isUnusable = ['사용불가', '대여불가', '고장', '폐기', '불량', 'rma'].some(s => cleanStatus.includes(s.toLowerCase()));
    return isLocMatch && !isCheckedOut && !isUnusable;
  });
};

const InventoryAuditPage = () => {
  const navigate = useNavigate();
  const inputRef = useRef(null);

  const [allEquipments, setAllEquipments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // 실사 상태
  const [selectedLocation, setSelectedLocation] = useState('2층 창고');
  const [isAuditing, setIsAuditing] = useState(false);
  const [isCameraActive, setIsCameraActive] = useState(false);
  const [isCameraMirrored, setIsCameraMirrored] = useState(() => {
    if (typeof navigator === 'undefined') return false;
    return !/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent || '');
  });
  const [cameraFlashBoxes, setCameraFlashBoxes] = useState([]); // [{ id, label, rect, videoWidth, videoHeight, expiresAt }]
  const [recentMatchedSerials, setRecentMatchedSerials] = useState(new Set());
  const [scanInputText, setScanInputText] = useState('');
  // 📍 장소(1~N)별 실사 스캔 데이터 저장소: { [location]: { serials: Set, logs: Array, timeMap: Object } }
  const [auditDataByLocation, setAuditDataByLocation] = useState({});
  const [activeTab, setActiveTab] = useState('checklist'); // 'checklist' | 'unexpected'
  const [isSaving, setIsSaving] = useState(false);
  const cameraContainerRef = useRef(null);
  const auditDataByLocationRef = useRef(auditDataByLocation);
  const selectedLocationRef = useRef(selectedLocation);

  useEffect(() => {
    selectedLocationRef.current = selectedLocation;
  }, [selectedLocation]);

  const currentLocAudit = auditDataByLocation[selectedLocation] || EMPTY_LOC_AUDIT;
  const scannedSerialsSet = currentLocAudit.serials;
  const scannedLogs = currentLocAudit.logs;
  const scannedTimeMap = currentLocAudit.timeMap;

  // 장비 데이터 수신
  useEffect(() => {
    const fetchEquipments = async () => {
      try {
        setLoading(true);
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

        console.log('📦 [재고실사] API 장비 수:', rawList.length);

        // 최근 입력 데이터 기준으로 장비 시리얼 중복제거 (모든 컬럼명 변종 지원)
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
            item['시리얼 번호'] || 
            ''
          ).toString().trim();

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
            '본사'
          ).toString().trim();

          const status = (
            item.status || 
            item['대여가능여부'] || 
            item['상태'] || 
            item['대여상태'] || 
            ''
          ).toString().trim();

          const assignee = (
            item.assignee || 
            item['대여담당자'] || 
            item['담당자'] || 
            ''
          ).toString().trim();

          if (serial) {
            const cleanS = serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
            if (cleanS) {
              if (!serialMap.has(cleanS)) {
                // 최신 행 (가장 아래 행) 데이터를 최우선 등록
                serialMap.set(cleanS, {
                  id: item.id || serial,
                  name: name,
                  serial: serial,
                  location: location,
                  status: status,
                  assignee: assignee
                });
              } else {
                // 최신 행의 보관위치/상태가 누락된 경우 이전 행에서 보완
                const existing = serialMap.get(cleanS);
                if ((!existing.location || existing.location === '-') && location) {
                  existing.location = location;
                }
                if ((!existing.status || existing.status === '-') && status) {
                  existing.status = status;
                }
                if ((!existing.name || existing.name === '이름 없음') && name && name !== '이름 없음') {
                  existing.name = name;
                }
              }
            }
          }
        });

        setAllEquipments(Array.from(serialMap.values()));
      } catch (err) {
        console.error('장비 로드 실패:', err);
        setError(err.message);
      } finally {
        setLoading(false);
      }
    };

    fetchEquipments();
  }, []);

  // 수동 추가된 보관 장소 목록 (localStorage 보존)
  const [customLocations, setCustomLocations] = useState(() => {
    try {
      const saved = localStorage.getItem('custom_audit_locations');
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      return [];
    }
  });

  // 구글 시트에 존재하는 위치 + 수동 추가된 위치 100% 동적 합성
  const availableLocations = useMemo(() => {
    const locSet = new Set();
    allEquipments.forEach(eq => {
      const loc = (eq.location || '').toString().trim();
      if (loc && loc !== '-' && loc !== 'undefined') {
        locSet.add(loc);
      }
    });

    customLocations.forEach(cLoc => {
      if (cLoc && cLoc.trim()) {
        locSet.add(cLoc.trim());
      }
    });

    const list = Array.from(locSet);
    if (list.length === 0) {
      return ['2층 창고', '본사', '1층 전시장'];
    }
    return list;
  }, [allEquipments, customLocations]);

  // 장소 수동 추가 핸들러
  const handleAddCustomLocation = () => {
    const input = window.prompt('➕ 새로 추가할 보관 장소명을 입력하세요:\n(예: 3층 창고, 지하 보관소, 외부 전시장 등)');
    if (!input) return;
    const trimmed = input.trim();
    if (!trimmed) return;

    if (!customLocations.includes(trimmed)) {
      const updated = [...customLocations, trimmed];
      setCustomLocations(updated);
      try {
        localStorage.setItem('custom_audit_locations', JSON.stringify(updated));
      } catch (e) {}
    }
    setSelectedLocation(trimmed);
  };

  // 구글 시트에서 위치 목록이 로드되면 첫 번째 위치를 자동 선택
  useEffect(() => {
    if (availableLocations.length > 0 && !availableLocations.includes(selectedLocation)) {
      setSelectedLocation(availableLocations[0]);
    }
  }, [availableLocations, selectedLocation]);

  // 실사 대상 위치에 보관 중이어야 하는 기준 장비 목록 (Expected List)
  const expectedEquipments = useMemo(
    () => getExpectedEquipmentsForLocation(allEquipments, selectedLocation),
    [allEquipments, selectedLocation]
  );

  // 장소 1 ~ N 전체별 스캔 현황 집계 (찍힌 개수 / 예상 개수)
  const locationSummaryList = useMemo(() => {
    return availableLocations.map((loc, idx) => {
      const expected = getExpectedEquipmentsForLocation(allEquipments, loc);
      const locAudit = auditDataByLocation[loc] || EMPTY_LOC_AUDIT;
      const scannedCleanSet = new Set(
        Array.from(locAudit.serials).map(s => s.replace(/[^a-zA-Z0-9]/g, '').toLowerCase())
      );
      let matchedCount = 0;
      expected.forEach(eq => {
        const cleanS = eq.serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
        if (scannedCleanSet.has(cleanS)) matchedCount++;
      });
      const scannedCount = locAudit.serials.size;
      const expectedCount = expected.length;
      const isComplete = expectedCount > 0 && matchedCount === expectedCount;

      return {
        index: idx + 1,
        location: loc,
        expectedCount,
        matchedCount,
        scannedCount,
        isComplete
      };
    });
  }, [availableLocations, allEquipments, auditDataByLocation]);

  const totalAuditStats = useMemo(() => {
    return locationSummaryList.reduce(
      (acc, cur) => ({
        totalExpected: acc.totalExpected + cur.expectedCount,
        totalMatched: acc.totalMatched + cur.matchedCount,
        totalScanned: acc.totalScanned + cur.scannedCount,
        completedLocations: acc.completedLocations + (cur.isComplete ? 1 : 0)
      }),
      { totalExpected: 0, totalMatched: 0, totalScanned: 0, completedLocations: 0 }
    );
  }, [locationSummaryList]);

  const currentLocationIdx = availableLocations.indexOf(selectedLocation);

  // 실사 자동 대조 분류 (Matched, Missing, Unexpected)
  const auditAnalysis = useMemo(() => {
    const matchedList = [];
    const missingList = [];
    const unexpectedList = [];

    // 기준 장비 목록 대조
    const expectedSerialMap = new Map();
    expectedEquipments.forEach(eq => {
      const cleanS = eq.serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      expectedSerialMap.set(cleanS, eq);
    });

    // 스캔된 시리얼 목록 대조
    const scannedCleanSet = new Set(
      Array.from(scannedSerialsSet).map(s => s.replace(/[^a-zA-Z0-9]/g, '').toLowerCase())
    );

    // 1. Expected 장비 중 스캔 여부 판단 (확인 완료는 최근 스캔 순으로 정렬)
    expectedEquipments.forEach(eq => {
      const cleanS = eq.serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      if (scannedCleanSet.has(cleanS)) {
        matchedList.push(eq);
      } else {
        missingList.push(eq);
      }
    });

    matchedList.sort((a, b) => {
      const cleanA = a.serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      const cleanB = b.serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      const idxA = scannedLogs.findIndex(l => l.cleanSerial === cleanA);
      const idxB = scannedLogs.findIndex(l => l.cleanSerial === cleanB);
      if (idxA === -1 && idxB === -1) return 0;
      if (idxA === -1) return 1;
      if (idxB === -1) return -1;
      return idxA - idxB;
    });

    // 2. 스캔된 장비 중 Expected에 없었던 장비 판단 (위치 불일치 / 초과 장비)
    scannedSerialsSet.forEach(rawScanned => {
      const cleanS = rawScanned.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      if (!expectedSerialMap.has(cleanS)) {
        // 전체 장비에서 검색
        const foundInMaster = allEquipments.find(eq => eq.serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() === cleanS);
        if (foundInMaster) {
          unexpectedList.push({
            ...foundInMaster,
            reason: foundInMaster.location !== selectedLocation ? `타 위치 등록 (${foundInMaster.location})` : `상태 불일치 (${foundInMaster.status})`
          });
        } else {
          unexpectedList.push({
            id: rawScanned,
            name: '미등록 장비',
            serial: rawScanned,
            location: '미등록',
            status: '-',
            reason: '구글 시트 미등록 장비'
          });
        }
      }
    });

    return { matchedList, missingList, unexpectedList };
  }, [expectedEquipments, scannedSerialsSet, scannedLogs, allEquipments, selectedLocation]);

  // 만료된 초록색 카메라 스캔 하이라이트 박스 정리
  useEffect(() => {
    if (cameraFlashBoxes.length === 0) return;
    const timer = setInterval(() => {
      const now = Date.now();
      setCameraFlashBoxes(prev => prev.filter(b => b.expiresAt > now));
    }, 200);
    return () => clearInterval(timer);
  }, [cameraFlashBoxes.length]);

  // 실사 시작 (기존 장소별 스캔 데이터 유지, 필요 시 초기화 버튼 별도 제공)
  const handleStartAudit = (openCamera = false) => {
    setIsAuditing(true);
    setIsCameraActive(Boolean(openCamera));
    setCameraFlashBoxes([]);
    setScanInputText('');
    setActiveTab('checklist');
    if (!openCamera) {
      setTimeout(() => {
        if (inputRef.current) inputRef.current.focus();
      }, 100);
    }
  };

  // 전체/현재 장소 실사 기록 초기화
  const handleResetAuditData = (onlyCurrent = false) => {
    if (onlyCurrent) {
      const loc = selectedLocationRef.current;
      const nextMap = { ...auditDataByLocationRef.current };
      delete nextMap[loc];
      auditDataByLocationRef.current = nextMap;
      setAuditDataByLocation(nextMap);
    } else {
      auditDataByLocationRef.current = {};
      setAuditDataByLocation({});
    }
    setCameraFlashBoxes([]);
    setRecentMatchedSerials(new Set());
  };

  // 장소 1 ~ N 전환 (실사 진행 중에도 끊김 없이 즉시 전환)
  const handleSelectLocation = (loc) => {
    selectedLocationRef.current = loc;
    setSelectedLocation(loc);
    setCameraFlashBoxes([]);
    if (isAuditing && !isCameraActive && inputRef.current) {
      setTimeout(() => {
        if (inputRef.current) inputRef.current.focus();
      }, 50);
    }
  };

  // 실사 종료
  const handleStopAudit = () => {
    setIsCameraActive(false);
    setIsAuditing(false);
    setCameraFlashBoxes([]);
  };

  // 스캔 시리얼 처리 (현재 선택된 장소 기준 저장, URL QR 코드 & 일반 바코드 모두 호환, 배치 다중 스캔 안전)
  const processScannedSerial = useCallback((inputSerial, { silentDuplicate = false } = {}) => {
    const activeLoc = selectedLocationRef.current;
    const activeExpected = getExpectedEquipmentsForLocation(allEquipments, activeLoc);
    const extracted = extractSerialFromScannedCode(inputSerial);
    const trimmed = (extracted || '').trim();
    if (!trimmed) return null;

    const cleanInput = trimmed.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    if (!cleanInput) return null;

    const prevLocAudit = auditDataByLocationRef.current[activeLoc] || EMPTY_LOC_AUDIT;

    // 현재 장소 내 중복 체크 (ref 기반으로 한 프레임 다중 감지 시에도 정합성 유지)
    let isAlreadyScanned = false;
    prevLocAudit.serials.forEach(s => {
      if (s.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() === cleanInput) {
        isAlreadyScanned = true;
      }
    });

    const foundEquipment = allEquipments.find(eq => eq.serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() === cleanInput);

    if (isAlreadyScanned) {
      if (!silentDuplicate) {
        playSound('duplicate');
        setScanInputText('');
      }
      return {
        status: 'duplicate',
        serial: foundEquipment ? foundEquipment.serial : trimmed,
        name: foundEquipment ? foundEquipment.name : trimmed
      };
    }

    // 신규 스캔 성공
    const isExpected = activeExpected.some(eq => eq.serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() === cleanInput);
    const displaySerial = foundEquipment ? foundEquipment.serial : trimmed;
    const nowTimeStr = new Date().toLocaleTimeString();

    let logMsg = '';
    let logStatus = 'expected';

    if (isExpected) {
      logMsg = `✅ [정상 일치] ${foundEquipment ? foundEquipment.name : displaySerial} (${displaySerial})`;
      logStatus = 'expected';
    } else if (foundEquipment) {
      const reason = foundEquipment.location !== activeLoc
        ? `타 위치 등록 (${foundEquipment.location})`
        : `상태 불일치 (${foundEquipment.status})`;
      logMsg = `⚠️ [위치 불일치/초과] ${foundEquipment.name} (${displaySerial}) - ${reason}`;
      logStatus = 'unexpected';
    } else {
      logMsg = `⚠️ [미등록 장비 스캔됨] S/N: ${displaySerial} (구글 시트 미등록)`;
      logStatus = 'unexpected';
    }

    playSound(isExpected ? 'success' : 'warning');

    const nextSerials = new Set(prevLocAudit.serials);
    nextSerials.add(displaySerial);
    const nextLocAudit = {
      serials: nextSerials,
      logs: [
        { serial: displaySerial, cleanSerial: cleanInput, isExpected, logMsg, logStatus, time: nowTimeStr },
        ...prevLocAudit.logs
      ],
      timeMap: { ...prevLocAudit.timeMap, [cleanInput]: nowTimeStr }
    };

    const nextByLocation = {
      ...auditDataByLocationRef.current,
      [activeLoc]: nextLocAudit
    };
    auditDataByLocationRef.current = nextByLocation;
    setAuditDataByLocation(nextByLocation);

    if (isExpected) {
      setRecentMatchedSerials(prev => new Set([...prev, cleanInput]));
      setTimeout(() => {
        setRecentMatchedSerials(prev => {
          const updated = new Set(prev);
          updated.delete(cleanInput);
          return updated;
        });
      }, 1800);
    }

    if (!silentDuplicate) {
      setScanInputText('');
    }

    return {
      status: isExpected ? 'matched' : 'unexpected',
      serial: displaySerial,
      name: foundEquipment ? foundEquipment.name : displaySerial
    };
  }, [allEquipments]);

  // 📷 한 프레임에서 여러 바코드/QR 동시 스캔 콜백 + 화면 초록색 하이라이트
  const handleCameraMultiDecode = useCallback((detections) => {
    if (!detections || detections.length === 0) return;

    const now = Date.now();
    const newFlashes = [];

    detections.forEach((det, idx) => {
      const res = processScannedSerial(det.rawText, { silentDuplicate: true });
      if (!res) return;

      newFlashes.push({
        id: `${now}_${idx}_${res.serial}`,
        label: res.status === 'duplicate' ? `✓ ${res.serial} (완료)` : `✓ ${res.serial}`,
        status: res.status,
        rect: det.rect,
        videoWidth: det.videoWidth,
        videoHeight: det.videoHeight,
        expiresAt: now + 1400
      });
    });

    if (newFlashes.length > 0) {
      setCameraFlashBoxes(prev => [
        ...prev.filter(b => b.expiresAt > now).slice(-12),
        ...newFlashes
      ]);
    }
  }, [processScannedSerial]);

  const {
    videoRef: auditVideoRef,
    canvasRef: auditCanvasRef,
    barcodeCanvasRef: auditBarcodeCanvasRef,
    cameraReady: auditCameraReady,
    cameraError: auditCameraError
  } = useCameraCodeScanner({
    isOpen: isAuditing && isCameraActive,
    multiScan: true,
    onMultiDecode: handleCameraMultiDecode,
    cooldownMs: 2200
  });

  // 비디오 좌표를 실제 화면 오버레이 픽셀 좌표로 변환
  const computeOverlayBoxStyle = (box) => {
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
    const left = isCameraMirrored ? (cW - dispX - dispW) : dispX;

    return {
      left: `${Math.max(4, Math.min(cW - dispW - 4, left))}px`,
      top: `${Math.max(26, Math.min(cH - dispH - 4, dispY))}px`,
      width: `${Math.min(cW - 8, dispW)}px`,
      height: `${Math.min(cH - 30, dispH)}px`
    };
  };

  // 키보드 엔터 입력 처리
  const handleKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      processScannedSerial(scanInputText);
    }
  };

  // 수동 스캔 추가 버튼
  const handleManualAdd = () => {
    processScannedSerial(scanInputText);
  };

  // 실사 결과 보고서 CSV 다운로드
  const handleDownloadReport = () => {
    const rows = [
      ['구분', '장비명', '시리얼넘버', '등록위치', '현재상태', '비고'],
      ...auditAnalysis.matchedList.map(item => ['✅ 일치', item.name, item.serial, item.location, item.status, '정상 보관 확인']),
      ...auditAnalysis.missingList.map(item => ['❌ 미발견(분실)', item.name, item.serial, item.location, item.status, '실사 시 발견되지 않음']),
      ...auditAnalysis.unexpectedList.map(item => ['⚠️ 위치불일치(초과)', item.name, item.serial, item.location, item.status, item.reason || ''])
    ];

    const csvContent = '\uFEFF' + rows.map(e => e.map(val => `"${val}"`).join(',')).join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `재고실사보고서_${selectedLocation}_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // 구글 시트에 실사 결과 기록 (이슈 장비 한 줄씩 개별 저장)
  const handleSaveToSheet = async () => {
    try {
      setIsSaving(true);

      const missingItems = auditAnalysis.missingList.map(item => ({
        name: item.name || '미발견 장비',
        serial: item.serial || '-',
        location: item.location || selectedLocation,
        status: item.status || '보관중',
        reason: '실사 시 현장에서 발견되지 않음 (분실 의심)'
      }));

      const unexpectedItems = auditAnalysis.unexpectedList.map(item => ({
        name: item.name || '초과 스캔 장비',
        serial: item.serial || '-',
        location: item.location || '미등록',
        status: item.status || '-',
        reason: item.reason || '목록에 없는데 스캔됨 (위치 이탈)'
      }));

      const auditSummary = {
        location: selectedLocation,
        auditor: '재고담당자',
        totalExpected: expectedEquipments.length,
        matchedCount: auditAnalysis.matchedList.length,
        missingCount: auditAnalysis.missingList.length,
        unexpectedCount: auditAnalysis.unexpectedList.length,
        scannedCount: scannedSerialsSet.size,
        missingItems: missingItems,
        unexpectedItems: unexpectedItems,
        timestamp: new Date().toLocaleString()
      };

      await logInventoryAudit(auditSummary);
      alert(`✅ [실사 이력 구글 시트 저장 완료]\n\n📍 위치: ${selectedLocation}\n❌ 미발견: ${auditSummary.missingCount}개\n⚠️ 위치 불일치/초과: ${auditSummary.unexpectedCount}개\n\n이슈 장비들이 구글 시트에 한 줄씩 깔끔하게 기록되었습니다.`);
    } catch (err) {
      alert(`저장 실패: ${err.message}`);
    } finally {
      setIsSaving(false);
    }
  };

  const progressPercent = expectedEquipments.length > 0
    ? Math.min(100, Math.round((auditAnalysis.matchedList.length / expectedEquipments.length) * 100))
    : 0;

  return (
    <div className={styles.auditContainer}>
      {/* 헤더 */}
      <div className={styles.header}>
        <div className={styles.headerTitleGroup}>
          <h1>📦 스마트 장비 재고 실사 시스템</h1>
          <p>위치별 실시간 바코드/QR 스캔 및 재고 3원 대조 검증</p>
        </div>
        <div className={styles.headerActions}>
          <button 
            className={styles.backBtn} 
            onClick={() => navigate('/finder')}
            style={{ backgroundColor: '#0f766e', color: '#ffffff', border: 'none' }}
          >
            🔍 제품 찾기
          </button>
          <button 
            className={styles.backBtn} 
            onClick={() => window.open('/label-print', '_blank')}
            style={{ backgroundColor: '#4f46e5', color: '#ffffff', border: 'none' }}
          >
            🏷️ 바코드/QR 라벨 출력
          </button>
          <button className={styles.backBtn} onClick={() => navigate('/')}>
            🏠 메인 화면으로 돌아가기
          </button>
        </div>
      </div>

      <div className={styles.contentWrapper}>
        {/* 컨트롤 카드 */}
        <div className={styles.controlCard}>
          <div className={styles.controlRow}>
            <div className={styles.locationSelectGroup}>
              <span className={styles.selectLabel}>📍 현재 실사 장소:</span>
              <select
                className={styles.locationSelect}
                value={selectedLocation}
                onChange={(e) => {
                  if (e.target.value === '__ADD_NEW__') {
                    handleAddCustomLocation();
                  } else {
                    handleSelectLocation(e.target.value);
                  }
                }}
              >
                {availableLocations.map((loc, idx) => (
                  <option key={idx} value={loc}>
                    {idx + 1}. {loc}
                  </option>
                ))}
                <option value="__ADD_NEW__">➕ 새 장소 직접 추가...</option>
              </select>

              <button
                onClick={handleAddCustomLocation}
                style={{
                  backgroundColor: '#3b82f6',
                  color: '#ffffff',
                  border: 'none',
                  padding: '8px 14px',
                  borderRadius: '8px',
                  fontSize: '13px',
                  fontWeight: '700',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '4px',
                  boxShadow: '0 2px 4px rgba(59, 130, 246, 0.2)'
                }}
              >
                ➕ 장소 추가
              </button>
            </div>

            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              {!isAuditing ? (
                <>
                  <button
                    className={styles.startAuditBtn}
                    onClick={() => handleStartAudit(true)}
                    style={{ background: 'linear-gradient(135deg, #0f766e 0%, #0d9488 100%)', boxShadow: '0 4px 12px rgba(15, 118, 110, 0.3)' }}
                  >
                    📷 카메라 멀티 실사 시작
                  </button>
                  <button className={styles.startAuditBtn} onClick={() => handleStartAudit(false)}>
                    🚀 바코드 스캐너로 시작
                  </button>
                </>
              ) : (
                <>
                  <button
                    className={styles.startAuditBtn}
                    onClick={() => setIsCameraActive(prev => !prev)}
                    style={{
                      background: isCameraActive
                        ? 'linear-gradient(135deg, #334155 0%, #1e293b 100%)'
                        : 'linear-gradient(135deg, #0f766e 0%, #0d9488 100%)',
                      boxShadow: '0 4px 12px rgba(15, 23, 42, 0.2)'
                    }}
                  >
                    {isCameraActive ? '📷 카메라 끄기' : '📷 멀티 바코드 카메라 켜기'}
                  </button>
                  <button className={styles.stopAuditBtn} onClick={handleStopAudit}>
                    ⏹️ 실사 완료 및 분석 종료
                  </button>
                </>
              )}
              {totalAuditStats.totalScanned > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    if (window.confirm('모든 장소의 스캔 기록을 초기화하시겠습니까?')) {
                      handleResetAuditData(false);
                    }
                  }}
                  style={{
                    border: '1px solid #cbd5e1',
                    background: '#f8fafc',
                    color: '#475569',
                    padding: '8px 12px',
                    borderRadius: '8px',
                    fontSize: '12.5px',
                    fontWeight: '700',
                    cursor: 'pointer'
                  }}
                >
                  🧹 전체 초기화
                </button>
              )}
            </div>
          </div>

          {/* 📍 장소 1 ~ N 빠른 전환 버튼 + 각 장소별 찍힌 개수 표시 */}
          <div className={styles.locationSwitcherWrap}>
            <div className={styles.locationSwitcherHeader}>
              <div style={{ fontSize: '12.5px', fontWeight: '800', color: '#334155' }}>
                🧭 장소 1 ~ {availableLocations.length} 선택 (전체 찍힘:{' '}
                <span style={{ color: '#2563eb' }}>{totalAuditStats.totalScanned}개</span> · 확인{' '}
                <span style={{ color: '#16a34a' }}>{totalAuditStats.totalMatched} / {totalAuditStats.totalExpected}대</span>)
              </div>
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                <button
                  type="button"
                  className={styles.locationNavBtn}
                  disabled={currentLocationIdx <= 0}
                  onClick={() => handleSelectLocation(availableLocations[currentLocationIdx - 1])}
                >
                  ◀ 이전 장소
                </button>
                <span style={{ fontSize: '12px', fontWeight: '800', color: '#1e293b' }}>
                  {currentLocationIdx + 1} / {availableLocations.length}
                </span>
                <button
                  type="button"
                  className={styles.locationNavBtn}
                  disabled={currentLocationIdx < 0 || currentLocationIdx >= availableLocations.length - 1}
                  onClick={() => handleSelectLocation(availableLocations[currentLocationIdx + 1])}
                >
                  다음 장소 ▶
                </button>
              </div>
            </div>

            <div className={styles.locationButtonsGrid}>
              {locationSummaryList.map((locInfo) => {
                const isActive = locInfo.location === selectedLocation;
                const btnClasses = [
                  styles.locationNumBtn,
                  isActive ? styles.locationNumBtnActive : '',
                  locInfo.isComplete ? styles.locationNumBtnDone : ''
                ].filter(Boolean).join(' ');

                return (
                  <button
                    key={locInfo.location}
                    type="button"
                    onClick={() => handleSelectLocation(locInfo.location)}
                    className={btnClasses}
                    title={`${locInfo.index}. ${locInfo.location} - 총 ${locInfo.scannedCount}개 찍힘 (${locInfo.matchedCount}/${locInfo.expectedCount}대 확인)`}
                  >
                    <span className={styles.locationNumIndex}>{locInfo.index}</span>
                    <span>{locInfo.location}</span>
                    <span className={styles.locationCountBadge}>
                      찍힘 {locInfo.scannedCount}개 ({locInfo.matchedCount}/{locInfo.expectedCount})
                      {locInfo.isComplete ? ' ✓' : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* 로딩/에러 표시 */}
        {loading && (
          <div style={{ textAlign: 'center', padding: '30px', color: '#64748b', fontWeight: 'bold' }}>
            ⏳ 시트 장비 데이터 로딩 중...
          </div>
        )}
        {error && (
          <div style={{ textAlign: 'center', padding: '20px', color: '#dc2626', background: '#fef2f2', borderRadius: '8px', marginBottom: '20px', fontWeight: 'bold' }}>
            ❌ 데이터 로드 실패: {error}
          </div>
        )}

        {/* 스캐너 입력 카운터 */}
        {isAuditing && (
          <div className={styles.scannerCard}>
            <div className={styles.scannerHeader}>
              <div className={styles.scannerTitle}>
                <div className={styles.livePulse} />
                <span>실시간 스캐너 입력 대기 중... [{currentLocationIdx + 1}. {selectedLocation}]</span>
              </div>
              <span style={{ fontSize: '13px', color: '#38bdf8', fontWeight: '800' }}>
                이 장소에서 총 {scannedSerialsSet.size}개 찍힘 (확인 {auditAnalysis.matchedList.length}/{expectedEquipments.length}대)
              </span>
            </div>

            <div className={styles.scannerInputGroup}>
              <input
                ref={inputRef}
                type="text"
                className={styles.scannerInput}
                placeholder="스캐너로 장비 QR/바코드를 찍으세요..."
                value={scanInputText}
                onChange={(e) => setScanInputText(e.target.value)}
                onKeyDown={handleKeyDown}
                autoFocus
              />
              <button className={styles.manualAddBtn} onClick={handleManualAdd}>
                스캔 등록
              </button>
            </div>
            <p className={styles.scannerTip}>
              💡 무선 바코드 스캐너 또는 상단 <strong>[📷 멀티 바코드 카메라]</strong>로 여러 바코드/QR을 한 번에 비추면 동시에 스캔되어 아래 목록이 실시간 정리됩니다.
            </p>

            {/* 📷 한 화면 멀티 바코드/QR 동시 스캔 카메라 뷰포트 */}
            {isCameraActive && (
              <div className={styles.cameraSection}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
                  <span style={{ fontSize: '13px', fontWeight: '700', color: '#86efac' }}>
                    📷 멀티 바코드 카메라 가동 중 (한 화면에 여러 바코드/QR 동시 인식 가능)
                  </span>
                  <button
                    type="button"
                    onClick={() => setIsCameraMirrored(prev => !prev)}
                    style={{
                      border: '1px solid #475569',
                      background: isCameraMirrored ? '#0f766e' : '#1e293b',
                      color: '#ffffff',
                      fontSize: '12px',
                      fontWeight: '700',
                      padding: '5px 10px',
                      borderRadius: '6px',
                      cursor: 'pointer'
                    }}
                  >
                    🪞 {isCameraMirrored ? '좌우반전 ON' : '좌우반전 OFF'}
                  </button>
                </div>

                <div ref={cameraContainerRef} className={styles.cameraViewport}>
                  <video
                    ref={auditVideoRef}
                    playsInline
                    muted
                    autoPlay
                    style={{
                      width: '100%',
                      height: '100%',
                      objectFit: 'cover',
                      transform: isCameraMirrored ? 'scaleX(-1)' : 'none',
                      display: auditCameraError ? 'none' : 'block'
                    }}
                  />
                  <canvas ref={auditCanvasRef} style={{ display: 'none' }} />
                  <canvas ref={auditBarcodeCanvasRef} style={{ display: 'none' }} />

                  {!auditCameraReady && !auditCameraError && (
                    <div style={{ position: 'absolute', color: '#e2e8f0', fontSize: '13px', fontWeight: '700' }}>
                      📷 멀티 바코드 카메라를 준비 중입니다...
                    </div>
                  )}

                  {auditCameraError && (
                    <div style={{ padding: '20px', color: '#fecaca', fontSize: '13px', textAlign: 'center', lineHeight: '1.5' }}>
                      ⚠️ {auditCameraError}
                    </div>
                  )}

                  {/* 스캔된 바코드 위치에 초록색 박스 잠깐 표시 */}
                  {cameraFlashBoxes.map((box) => {
                    const boxStyle = computeOverlayBoxStyle(box);
                    if (!boxStyle) return null;
                    return (
                      <div key={box.id} className={styles.cameraOverlayBox} style={boxStyle}>
                        <span className={styles.cameraOverlayTag}>{box.label}</span>
                      </div>
                    );
                  })}

                  {/* 하단 초록색 인식 배지 피드 */}
                  {cameraFlashBoxes.length > 0 && (
                    <div style={{
                      position: 'absolute',
                      bottom: '10px',
                      left: '10px',
                      right: '10px',
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '6px',
                      zIndex: 7,
                      pointerEvents: 'none'
                    }}>
                      {cameraFlashBoxes.map((box) => (
                        <span
                          key={`chip_${box.id}`}
                          style={{
                            background: 'rgba(22, 163, 74, 0.94)',
                            color: '#ffffff',
                            padding: '4px 10px',
                            borderRadius: '999px',
                            fontSize: '12px',
                            fontWeight: '800',
                            boxShadow: '0 2px 8px rgba(0, 0, 0, 0.35)',
                            border: '1px solid #86efac'
                          }}
                        >
                          {box.label}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* ⚡ 실시간 스캔 피드 (초과/타위치 장비 즉시 하이라이트) */}
            {scannedLogs.length > 0 && (
              <div style={{ marginTop: '14px', borderTop: '1px solid #334155', paddingTop: '10px' }}>
                <div style={{ fontSize: '12px', fontWeight: 'bold', color: '#94a3b8', marginBottom: '6px' }}>⚡ 최근 스캔 현황:</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {scannedLogs.slice(0, 3).map((log, idx) => (
                    <div key={idx} style={{
                      fontSize: '13px',
                      padding: '8px 12px',
                      borderRadius: '6px',
                      fontWeight: 'bold',
                      background: log.logStatus === 'expected' ? '#14532d' : '#7c2d12',
                      color: log.logStatus === 'expected' ? '#86efac' : '#fdba74',
                      border: log.logStatus === 'expected' ? '1px solid #22c55e' : '1px solid #f97316',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center'
                    }}>
                      <span>{log.logMsg}</span>
                      <span style={{ fontSize: '11px', opacity: 0.85 }}>{log.time}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 진척도 및 현황 통계 카드 */}
        <div className={styles.statsGrid}>
          <div className={styles.statCard} style={{ borderLeft: '5px solid #2563eb' }}>
            <div className={styles.statLabel}>📷 현재 장소 총 찍힌 개수</div>
            <div className={styles.statVal} style={{ color: '#2563eb' }}>
              {scannedSerialsSet.size} <span style={{ fontSize: '14px', color: '#64748b' }}>개 찍힘</span>
            </div>
            <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px', fontWeight: '600' }}>
              {currentLocationIdx + 1}. {selectedLocation}
            </div>
          </div>

          <div className={`${styles.statCard} ${styles.matchedCard}`}>
            <div className={styles.statLabel}>✅ 정상 일치 (Matched)</div>
            <div className={styles.statVal} style={{ color: '#16a34a' }}>
              {auditAnalysis.matchedList.length} <span style={{ fontSize: '14px', color: '#64748b' }}>/ {expectedEquipments.length}대</span>
            </div>
            <div className={styles.progressBarBg}>
              <div className={styles.progressBarFill} style={{ width: `${progressPercent}%` }} />
            </div>
          </div>

          <div className={`${styles.statCard} ${styles.missingCard}`}>
            <div className={styles.statLabel}>❌ 미확인 / 미발견 (Missing)</div>
            <div className={styles.statVal} style={{ color: '#dc2626' }}>
              {auditAnalysis.missingList.length} <span style={{ fontSize: '14px', color: '#64748b' }}>대</span>
            </div>
          </div>

          <div className={`${styles.statCard} ${styles.unexpectedCard}`}>
            <div className={styles.statLabel}>⚠️ 위치 불일치 / 초과 (Unexpected)</div>
            <div className={styles.statVal} style={{ color: '#d97706' }}>
              {auditAnalysis.unexpectedList.length} <span style={{ fontSize: '14px', color: '#64748b' }}>대</span>
            </div>
          </div>
        </div>

        {/* 실사 대조 리포트 탭 테이블 (미확인 상단 / 구분선 / 확인완료 하단) */}
        <div className={styles.reportCard}>
          <div className={styles.tabHeader}>
            <button
              className={`${styles.tabBtn} ${activeTab === 'checklist' ? styles.activeTabMatched : ''}`}
              onClick={() => setActiveTab('checklist')}
            >
              <span>📋 창고 실사 목록 (미확인 {auditAnalysis.missingList.length} ↑ · 확인완료 {auditAnalysis.matchedList.length} ↓)</span>
              <span className={`${styles.badge} ${styles.badgeMatched}`}>{auditAnalysis.matchedList.length} / {expectedEquipments.length}</span>
            </button>
            <button
              className={`${styles.tabBtn} ${activeTab === 'unexpected' ? styles.activeTabUnexpected : ''}`}
              onClick={() => setActiveTab('unexpected')}
            >
              <span>⚠️ 위치 불일치 / 초과</span>
              <span className={`${styles.badge} ${styles.badgeUnexpected}`}>{auditAnalysis.unexpectedList.length}</span>
            </button>
          </div>

          <div className={styles.tableContainer}>
            {activeTab === 'checklist' && (
              <table className={styles.auditTable}>
                <thead>
                  <tr>
                    <th>실사 상태</th>
                    <th>장비명</th>
                    <th>시리얼 넘버</th>
                    <th>보관 위치</th>
                    <th>시트 현황 / 처리</th>
                  </tr>
                </thead>
                <tbody>
                  {expectedEquipments.length === 0 ? (
                    <tr><td colSpan="5" className={styles.emptyMsg}>선택한 위치({selectedLocation})에 보관 예정으로 등록된 장비가 없습니다.</td></tr>
                  ) : (
                    <>
                      {/* 1️⃣ 상단: 아직 스캔되지 않은 장비 목록 */}
                      <tr className={styles.sectionHeaderRowPending}>
                        <td colSpan="5">
                          ⏳ 미확인 장비 — 아직 스캔되지 않음 ({auditAnalysis.missingList.length}대)
                        </td>
                      </tr>

                      {auditAnalysis.missingList.length === 0 ? (
                        <tr>
                          <td colSpan="5" style={{ textAlign: 'center', padding: '18px', color: '#16a34a', fontWeight: '700', background: '#f8fafc' }}>
                            🎉 [{selectedLocation}]의 모든 장비({expectedEquipments.length}대)가 스캔 확인되었습니다!
                          </td>
                        </tr>
                      ) : (
                        auditAnalysis.missingList.map((item) => (
                          <tr key={`pending_${item.serial}`}>
                            <td>
                              <span className={`${styles.badge} ${styles.badgeMissing}`}>
                                {isAuditing ? '⏳ 미스캔' : (scannedSerialsSet.size > 0 ? '❌ 미발견' : '⏳ 대기중')}
                              </span>
                            </td>
                            <td style={{ fontWeight: '700', color: '#0f172a' }}>{item.name}</td>
                            <td style={{ fontFamily: 'monospace', fontWeight: '600' }}>{item.serial}</td>
                            <td>{item.location}</td>
                            <td>
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                                <span>{item.status || '-'}</span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (!isAuditing) setIsAuditing(true);
                                    processScannedSerial(item.serial);
                                  }}
                                  style={{
                                    border: '1px solid #cbd5e1',
                                    background: '#ffffff',
                                    color: '#334155',
                                    borderRadius: '6px',
                                    padding: '3px 8px',
                                    fontSize: '11px',
                                    fontWeight: '700',
                                    cursor: 'pointer'
                                  }}
                                  title="바코드 훼손 시 수동으로 확인 처리"
                                >
                                  ✓ 수동 확인
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))
                      )}

                      {/* ➖ 구분선 */}
                      <tr className={styles.sectionDividerRow}>
                        <td colSpan="5">
                          ⬇️ 스캔 확인 완료 ({auditAnalysis.matchedList.length} / {expectedEquipments.length}대) ⬇️
                        </td>
                      </tr>

                      {/* 2️⃣ 하단: 스캔 확인되어 구분선 아래로 이동한 장비 목록 */}
                      {auditAnalysis.matchedList.length === 0 ? (
                        <tr>
                          <td colSpan="5" style={{ textAlign: 'center', padding: '24px', color: '#94a3b8', fontSize: '13px' }}>
                            아직 스캔된 장비가 없습니다. 위 목록의 장비 바코드/QR을 스캔하면 즉시 이 구분선 아래로 이동합니다.
                          </td>
                        </tr>
                      ) : (
                        auditAnalysis.matchedList.map((item) => {
                          const cleanS = item.serial.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
                          const isJustConfirmed = recentMatchedSerials.has(cleanS);
                          const confirmedTime = scannedTimeMap[cleanS];

                          return (
                            <tr
                              key={`matched_${item.serial}`}
                              className={`${styles.confirmedRow} ${isJustConfirmed ? styles.justConfirmedRow : ''}`}
                            >
                              <td><span className={`${styles.badge} ${styles.badgeMatched}`}>✅ 확인 완료</span></td>
                              <td style={{ fontWeight: '700', color: '#166534' }}>{item.name}</td>
                              <td style={{ fontFamily: 'monospace', fontWeight: '600', color: '#15803d' }}>{item.serial}</td>
                              <td>{item.location}</td>
                              <td style={{ color: '#15803d', fontWeight: '600' }}>
                                {item.status || '-'}{confirmedTime ? ` · 스캔 ${confirmedTime}` : ''}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </>
                  )}
                </tbody>
              </table>
            )}

            {activeTab === 'unexpected' && (
              <table className={styles.auditTable}>
                <thead>
                  <tr>
                    <th>상태</th>
                    <th>장비명</th>
                    <th>시리얼 넘버</th>
                    <th>등록된 위치/상태</th>
                    <th>불일치 사유</th>
                  </tr>
                </thead>
                <tbody>
                  {auditAnalysis.unexpectedList.length === 0 ? (
                    <tr><td colSpan="5" className={styles.emptyMsg}>위치 불일치 또는 미등록 초과 장비가 없습니다.</td></tr>
                  ) : (
                    auditAnalysis.unexpectedList.map((item, idx) => (
                      <tr key={idx}>
                        <td><span className={`${styles.badge} ${styles.badgeUnexpected}`}>⚠️ 초과/이탈</span></td>
                        <td style={{ fontWeight: '700', color: '#d97706' }}>{item.name}</td>
                        <td style={{ fontFamily: 'monospace' }}>{item.serial}</td>
                        <td>{item.location} ({item.status})</td>
                        <td style={{ color: '#b45309', fontWeight: '600' }}>{item.reason}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}
          </div>

          <div className={styles.actionFooter}>
            <button className={styles.downloadReportBtn} onClick={handleDownloadReport}>
              📥 실사 보고서 다운로드 (CSV)
            </button>
            <button className={styles.saveSheetBtn} onClick={handleSaveToSheet} disabled={isSaving}>
              {isSaving ? '⏳ 시트 저장 중...' : '📋 구글 시트에 실사 이력 저장'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default InventoryAuditPage;
