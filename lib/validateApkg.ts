import { inflateRawSync } from "node:zlib";
import "server-only";

const MAX_FILE_SIZE = 50 * 1024 * 1024;
const MAX_UNCOMPRESSED_SIZE = 300 * 1024 * 1024;
const MAX_ENTRIES = 10000;
const MAX_LEGACY_MEDIA_INDEX_SIZE = 8 * 1024 * 1024;

// Anki의 미디어 이름에는 실행 프로그램/스크립트 등이 들어오지 않도록 합니다.
// 이것은 유해 파일 차단 규칙이며 바이러스 백신 검사가 아닙니다.
const BLOCKED_MEDIA_EXTENSIONS = new Set([
  "exe", "dll", "sys", "msi", "msp", "scr", "com", "pif", "cpl", "ocx",
  "bat", "cmd", "ps1", "psm1", "psd1", "vbs", "vbe", "wsf", "wsh",
  "hta", "js", "jse", "mjs", "cjs", "jar", "class", "wasm",
  "sh", "bash", "zsh", "command", "py", "pyw", "rb", "pl", "php",
  "asp", "aspx", "jsp", "html", "htm", "xhtml", "svg", "svgz",
  "lnk", "url", "scf", "desktop", "reg", "webloc",
  "app", "apk", "ipa", "deb", "rpm", "dmg", "pkg", "iso",
  "zip", "7z", "rar", "tar", "gz", "bz2", "xz", "cab",
  "chm", "docm", "xlsm", "pptm", "pdf",
]);

export type ApkgValidationResult =
  | {
      valid: true;
      format: "legacy" | "modern";
      fileCount: number;
    }
  | {
      valid: false;
      reason: string;
    };

function reject(reason: string): ApkgValidationResult {
  return { valid: false, reason };
}

// ZIP 내부 CRC32를 빠르게 계산합니다. 큰 덱에서도 CPU 부담을 줄입니다.
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let value = n;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ ((value & 1) !== 0 ? 0xedb88320 : 0);
  }
  CRC_TABLE[n] = value >>> 0;
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isBlockedMediaName(name: string): boolean {
  if (
    !name ||
    name.length > 255 ||
    name !== name.trim() ||
    name.startsWith(".") ||
    name.endsWith(".") ||
    /[\\/\\\\:\x00-\x1f\x7f<>|"?*]/.test(name) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  ) {
    return true;
  }

  // 예: document.exe.jpg처럼 확장자를 위장하는 파일도 거부합니다.
  return name.toLowerCase().split(".").some((part) =>
    BLOCKED_MEDIA_EXTENSIONS.has(part)
  );
}

function looksLikeExecutableOrActiveFile(data: Buffer): boolean {
  if (data.length === 0) return false;

  // PE(Windows), ELF(Linux), Mach-O(macOS), 스크립트, ZIP 등
  if (data.length >= 2 && (
    (data[0] === 0x4d && data[1] === 0x5a) || // MZ
    (data[0] === 0x23 && data[1] === 0x21)    // #!
  )) return true;

  if (data.length >= 4) {
    const magic = data.readUInt32BE(0);
    if (
      magic === 0x7f454c46 || // ELF
      magic === 0xcafebabe || // Java class / Mach-O fat
      magic === 0xfeedface ||
      magic === 0xfeedfacf ||
      magic === 0xcefaedfe ||
      magic === 0xcffaedfe ||
      magic === 0x504b0304 || // ZIP inside media
      magic === 0x504b0506 ||
      magic === 0x504b0708
    ) return true;
    if (data[0] === 0x00 && data[1] === 0x61 && data[2] === 0x73 && data[3] === 0x6d) return true; // WASM
  }

  // 7-Zip 및 RAR 파일의 고정된 바이너리 서명
  if (data.length >= 6 && (
    (data[0] === 0x37 && data[1] === 0x7a && data[2] === 0xbc &&
      data[3] === 0xaf && data[4] === 0x27 && data[5] === 0x1c) ||
    (data[0] === 0x52 && data[1] === 0x61 && data[2] === 0x72 &&
      data[3] === 0x21 && data[4] === 0x1a && data[5] === 0x07)
  )) return true;

  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) return true; // GZIP
  if (data.length >= 5 && data.subarray(0, 5).toString("ascii") === "%PDF-") return true;

  // HTML/SVG 등 실행 가능한 문서가 미디어 파일로 위장한 경우
  const prefix = data.subarray(0, 128).toString("utf8").trimStart().toLowerCase();
  return prefix.startsWith("<svg") ||
    prefix.startsWith("<html") ||
    prefix.startsWith("<!doctype html") ||
    prefix.startsWith("<script") ||
    prefix.startsWith("<?xml");
}

export function validateApkg(
  bytes: Buffer,
  fileName: string
): ApkgValidationResult {
  if (
    !fileName.toLowerCase().endsWith(".apkg") ||
    fileName.toLowerCase() === "collection.apkg"
  ) {
    return reject("안키 덱(.apkg) 파일을 선택해 주세요.");
  }

  if (bytes.length < 22 || bytes.length > MAX_FILE_SIZE) {
    return reject("파일 크기가 올바르지 않습니다. 최대 50MB입니다.");
  }

  if (bytes.readUInt32LE(0) !== 0x04034b50) {
    return reject("올바른 ZIP 형식이 아닙니다.");
  }

  // ZIP 중앙 디렉터리 끝(EOCD) 확인
  let end = -1;
  const start = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= start; i--) {
    if (
      bytes.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + bytes.readUInt16LE(i + 20) === bytes.length
    ) {
      end = i;
      break;
    }
  }
  if (end === -1) return reject("ZIP 파일의 끝부분이 손상되었습니다.");

  if (bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 6) !== 0) {
    return reject("분할 ZIP 파일은 지원하지 않습니다.");
  }

  const diskCount = bytes.readUInt16LE(end + 8);
  const fileCount = bytes.readUInt16LE(end + 10);
  const directorySize = bytes.readUInt32LE(end + 12);
  const directoryOffset = bytes.readUInt32LE(end + 16);

  if (
    diskCount !== fileCount ||
    fileCount === 0 ||
    fileCount > MAX_ENTRIES ||
    fileCount === 0xffff ||
    directorySize === 0xffffffff ||
    directoryOffset === 0xffffffff
  ) {
    return reject("지원하지 않는 ZIP 구조입니다.");
  }
  if (directoryOffset + directorySize !== end) {
    return reject("ZIP 디렉터리 정보가 올바르지 않습니다.");
  }

  let position = directoryOffset;
  let totalUncompressed = 0;
  let legacyMediaIndex: Buffer | null = null;
  const names = new Set<string>();
  const sizes = new Map<string, number>();

  for (let i = 0; i < fileCount; i++) {
    if (position + 46 > end || bytes.readUInt32LE(position) !== 0x02014b50) {
      return reject("ZIP 파일 목록이 손상되었습니다.");
    }

    const flags = bytes.readUInt16LE(position + 8);
    const method = bytes.readUInt16LE(position + 10);
    const compressed = bytes.readUInt32LE(position + 20);
    const uncompressed = bytes.readUInt32LE(position + 24);
    const nameLength = bytes.readUInt16LE(position + 28);
    const extraLength = bytes.readUInt16LE(position + 30);
    const commentLength = bytes.readUInt16LE(position + 32);
    const localOffset = bytes.readUInt32LE(position + 42);
    const next = position + 46 + nameLength + extraLength + commentLength;

    if (next > end || nameLength === 0) {
      return reject("ZIP 파일 목록이 올바르지 않습니다.");
    }

    const name = bytes
      .subarray(position + 46, position + 46 + nameLength)
      .toString("utf8");

    if (
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("\0") ||
      names.has(name)
    ) {
      return reject("ZIP 내부 파일 경로가 허용되지 않습니다.");
    }

    const allowedAnkiFiles = [
      "meta", "media", "collection.anki2", "collection.anki21", "collection.anki21b",
    ];
    const isAnkiFile = allowedAnkiFiles.includes(name) || /^(0|[1-9]\d*)$/.test(name);
    if (!isAnkiFile) {
      return reject("Anki 패키지에 허용되지 않은 파일이 포함되어 있습니다.");
    }
    if ((flags & 1) !== 0 || (method !== 0 && method !== 8)) {
      return reject("암호화 또는 지원하지 않는 압축 방식입니다.");
    }
    if (
      uncompressed === 0xffffffff ||
      compressed === 0xffffffff ||
      (uncompressed > 0 && compressed === 0) ||
      (compressed > 0 && uncompressed / compressed > 1000)
    ) {
      return reject("비정상적인 압축 크기가 발견되었습니다.");
    }
    totalUncompressed += uncompressed;
    if (totalUncompressed > MAX_UNCOMPRESSED_SIZE) {
      return reject("압축 해제 예상 크기가 너무 큽니다.");
    }

    if (
      localOffset + 30 > directoryOffset ||
      bytes.readUInt32LE(localOffset) !== 0x04034b50
    ) {
      return reject("ZIP 파일 헤더가 손상되었습니다.");
    }

    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (
      dataStart + compressed > directoryOffset ||
      bytes.readUInt16LE(localOffset + 8) !== method
    ) {
      return reject("ZIP 파일 내용이 올바르지 않습니다.");
    }

    const localName = bytes
      .subarray(localOffset + 30, localOffset + 30 + localNameLength)
      .toString("utf8");
    if (localName !== name) {
      return reject("ZIP 내부 파일명이 일치하지 않습니다.");
    }

    const localFlags = bytes.readUInt16LE(localOffset + 6);
    const localCrc = bytes.readUInt32LE(localOffset + 14);
    const localCompressed = bytes.readUInt32LE(localOffset + 18);
    const localUncompressed = bytes.readUInt32LE(localOffset + 22);
    if (localFlags !== flags) {
      return reject("ZIP 압축 옵션이 일치하지 않습니다.");
    }
    if ((flags & 0x0008) === 0 && (
      localCrc !== bytes.readUInt32LE(position + 16) ||
      localCompressed !== compressed ||
      localUncompressed !== uncompressed
    )) {
      return reject("ZIP 파일 헤더 정보가 일치하지 않습니다.");
    }

    const expectedCrc = bytes.readUInt32LE(position + 16);
    const compressedData = bytes.subarray(dataStart, dataStart + compressed);
    let actualData: Buffer;
    try {
      if (method === 0) {
        if (compressed !== uncompressed) {
          return reject("ZIP 파일 크기가 일치하지 않습니다.");
        }
        actualData = compressedData;
      } else {
        actualData = inflateRawSync(compressedData, {
          maxOutputLength: uncompressed + 1,
        });
      }
    } catch {
      return reject("ZIP 압축 데이터가 손상되었습니다.");
    }

    if (actualData.length !== uncompressed || crc32(actualData) !== expectedCrc) {
      return reject("ZIP 데이터 무결성 검사에 실패했습니다.");
    }

    // 미디어 파일은 ZIP 안에서 0, 1, 2 ... 같은 번호로 저장됩니다.
    // 번호만 보고 안전하다고 판단하지 않고 파일 내용도 확인합니다.
    if (/^(0|[1-9]\d*)$/.test(name) && looksLikeExecutableOrActiveFile(actualData)) {
      return reject("실행 파일 또는 위험한 형식의 미디어가 포함되어 있습니다.");
    }
    if (name === "media") legacyMediaIndex = actualData;

    names.add(name);
    sizes.set(name, uncompressed);
    position = next;
  }

  if (position !== end) {
    return reject("ZIP 파일 목록의 크기가 일치하지 않습니다.");
  }

  const collectionNames = ["collection.anki21b", "collection.anki21", "collection.anki2"];
  const collection = collectionNames.find((name) => names.has(name) && (sizes.get(name) ?? 0) > 0);
  if (!collection || !names.has("media")) {
    return reject("Anki 덱에 필요한 데이터 파일이 없습니다.");
  }

  // 구형 APKG의 'media' 파일은 번호 → 실제 미디어 파일명 JSON입니다.
  // 최신 APKG의 'media'는 zstd/protobuf이므로 이 단계에서 JSON으로 오인하지 않습니다.
  if (collection !== "collection.anki21b") {
    if (!legacyMediaIndex || legacyMediaIndex.length > MAX_LEGACY_MEDIA_INDEX_SIZE) {
      return reject("미디어 목록의 크기가 올바르지 않습니다.");
    }
    let mediaMap: unknown;
    try {
      mediaMap = JSON.parse(legacyMediaIndex.toString("utf8"));
    } catch {
      return reject("Anki 미디어 목록을 읽을 수 없습니다.");
    }
    if (!mediaMap || typeof mediaMap !== "object" || Array.isArray(mediaMap)) {
      return reject("Anki 미디어 목록 형식이 올바르지 않습니다.");
    }

    for (const [index, mediaName] of Object.entries(mediaMap)) {
      if (!/^(0|[1-9]\d*)$/.test(index) || !names.has(index)) {
        return reject("미디어 목록에 존재하지 않는 파일이 포함되어 있습니다.");
      }
      if (typeof mediaName !== "string" || isBlockedMediaName(mediaName)) {
        return reject("미디어에 위험한 파일명 또는 지원하지 않는 첨부파일이 포함되어 있습니다.");
      }
    }
    for (const name of names) {
      if (/^(0|[1-9]\d*)$/.test(name) && !Object.hasOwn(mediaMap, name)) {
        return reject("목록에 등록되지 않은 미디어 파일이 포함되어 있습니다.");
      }
    }
  }

  return {
    valid: true,
    format: collection === "collection.anki21b" ? "modern" : "legacy",
    fileCount,
  };
}
