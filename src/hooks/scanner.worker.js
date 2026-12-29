/* eslint-disable no-restricted-globals */
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';

// 일반 프레임용 핵심 포맷 (로지텍 박스 및 자체 출력 라벨 중심)
const CORE_FORMATS = ['QRCode', 'Code128', 'Code39Std', 'EAN13', 'UPCA'];
// 정밀 프레임용 전체 포맷 (회전·다운스케일·DataMatrix 등 희귀 포맷 보강)
const ALL_FORMATS = ['QRCode', 'DataMatrix', 'Code128', 'Code39Std', 'Code93', 'ITF', 'Codabar', 'EAN13', 'EAN8', 'UPCA', 'UPCE'];
let prepared = false;

self.onmessage = async ({ data: { id, imageData, wasmUrl, max, deep } }) => {
  try {
    if (!prepared) {
      prepareZXingModule({
        overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) }
      });
      prepared = true;
    }
    const found = await readBarcodes(imageData, {
      formats: deep ? ALL_FORMATS : CORE_FORMATS,
      tryHarder: Boolean(deep),
      tryRotate: Boolean(deep),
      tryInvert: false, // 흰 바탕 라벨 전용 (반전 패스 끊김 제거)
      tryDownscale: Boolean(deep),
      textMode: 'Plain',
      maxNumberOfSymbols: max
    });
    self.postMessage({ id, results: found.map((r) => ({
      // 기존(네이티브) 값과 맞추기: UPC-A는 앞의 0을 뺀 12자리
      text: r.format === 'UPCA' && r.text.length === 13 && r.text.startsWith('0') ? r.text.slice(1) : r.text,
      position: r.position
    })) });
  } catch (e) {
    prepared = false;
    self.postMessage({ id, error: String((e && e.message) || e) });
  }
};
