/* eslint-disable no-restricted-globals */
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';

// 속도/오인식을 위해 실제 라벨에 쓰는 포맷만 남기는 것을 권장
const FORMATS = ['QRCode', 'DataMatrix', 'Code128', 'Code39Std', 'Code93', 'ITF', 'Codabar', 'EAN13', 'EAN8', 'UPCA', 'UPCE'];
let prepared = false;

self.onmessage = async ({ data: { id, imageData, wasmUrl, max } }) => {
  try {
    if (!prepared) {
      prepareZXingModule({
        overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) }
      });
      prepared = true;
    }
    const found = await readBarcodes(imageData, { formats: FORMATS, tryHarder: true, maxNumberOfSymbols: max });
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
