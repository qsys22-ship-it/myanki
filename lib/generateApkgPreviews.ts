import "server-only";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Railway의 Node 런타임은 Zstandard를 지원하지만 프로젝트의 @types/node가 구버전일 수 있습니다.
// @ts-ignore -- 런타임 API는 Node 22.15+에서 제공되며, 타입 정의만 오래된 경우를 위한 호환 처리.
import { crc32, inflateRawSync, zstdDecompressSync } from "node:zlib";
// Node 22.5+의 내장 SQLite입니다. 현재 프로젝트의 @types/node에는 선언이 없을 수 있습니다.
// @ts-ignore -- 실제 Railway Node 런타임에서 지원하는 내장 모듈입니다.
import { DatabaseSync } from "node:sqlite";

// lib/generateApkgPreviews.ts · MyAnki 153-3
// validateApkg가 통과시킨 원본 Buffer만 받습니다. 이 함수는 업로드 검사를 대신하지 않습니다.
// API에서 analyzeApkg(bytes)를 한 번 호출하면 153-2 저장값과 미리보기를 함께 얻습니다.
const MAX_APKG_BYTES = 50 * 1024 * 1024;
const MAX_DB_BYTES = 80 * 1024 * 1024;
const MAX_MEDIA_MAP_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 10000;
const MAX_PREVIEWS = 5;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii");
const numberName = /^(0|[1-9]\d*)$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export type GeneratedDeckPreview = {
  displayOrder: number;
  fileName: string;
  contentType: "image/svg+xml";
  data: Buffer;
};

export type ApkgDetails = {
  apkg_card_count: number | null;
  apkg_size_bytes: number | null;
  apkg_has_images: boolean | null;
  apkg_has_audio: boolean | null;
};

export type ApkgAnalysis = {
  details: ApkgDetails;
  previews: GeneratedDeckPreview[];
};

type Entry = {
  payload: Buffer;
  method: number;
  size: number;
  crc: number;
};

// ZIP의 중앙 디렉터리에서 필요한 위치만 찾습니다. 번호가 붙은 첨부 파일은 풀지 않습니다.
function indexPackage(bytes: Buffer) {
  if (bytes.length < 22 || bytes.length > MAX_APKG_BYTES) return null;
  const first = Math.max(0, bytes.length - 22 - 65535);
  let end = bytes.length - 22;
  while (end >= first && !(bytes.readUInt32LE(end) === 0x06054b50 &&
    end + 22 + bytes.readUInt16LE(end + 20) === bytes.length)) end--;
  if (end < first || bytes.readUInt32LE(end + 4) !== 0) return null;
  const count = bytes.readUInt16LE(end + 10);
  const directory = bytes.readUInt32LE(end + 16);
  if (!count || count > MAX_ENTRIES || bytes.readUInt16LE(end + 8) !== count ||
      directory + bytes.readUInt32LE(end + 12) !== end) return null;

  const entries = new Map<string, Entry>();
  let offset = directory;
  let files = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) return null;
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const packed = bytes.readUInt32LE(offset + 20);
    const size = bytes.readUInt32LE(offset + 24);
    const nameEnd = offset + 46 + bytes.readUInt16LE(offset + 28);
    const next = nameEnd + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    const local = bytes.readUInt32LE(offset + 42);
    if (next > end || (flags & 1) || (method !== 0 && method !== 8) ||
        local + 30 > directory || bytes.readUInt32LE(local) !== 0x04034b50 ||
        bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method) return null;
    const localEnd = local + 30 + bytes.readUInt16LE(local + 26);
    const start = localEnd + bytes.readUInt16LE(local + 28);
    const rawName = bytes.subarray(offset + 46, nameEnd);
    if (start + packed > directory || !rawName.equals(bytes.subarray(local + 30, localEnd))) return null;
    const name = utf8.decode(rawName);
    if (!name || entries.has(name)) return null;
    if (numberName.test(name)) files++;
    entries.set(name, {
      payload: bytes.subarray(start, start + packed), method, size, crc: bytes.readUInt32LE(offset + 16),
    });
    offset = next;
  }
  if (offset !== end) return null;
  // 신형 파일에 동봉되는 collection.anki2는 호환성 안내용일 수 있습니다.
  const name = ["collection.anki21b", "collection.anki21", "collection.anki2"]
    .find(key => entries.has(key));
  if (!name) return null;
  return { entries, files, collection: entries.get(name)!, modern: name === "collection.anki21b" };
}

type PackageIndex = NonNullable<ReturnType<typeof indexPackage>>;

function unpack(entry: Entry, limit: number, modern: boolean): Buffer {
  if (entry.size > limit) throw new Error("항목 크기 초과");
  const bytes = entry.method === 0
    ? entry.payload
    : inflateRawSync(entry.payload, { maxOutputLength: Math.max(1, entry.size) });
  if (bytes.length !== entry.size || crc32(bytes) !== entry.crc) throw new Error("항목 손상");
  return modern ? zstdDecompressSync(bytes, { maxOutputLength: limit }) : bytes;
}

// 최신 APKG의 media는 압축된 MediaEntries입니다. 필요한 파일명만 읽습니다.
// 크기와 인덱스는 uint32 범위에서 확인하고 낯선 필드는 길이에 따라 건너뜁니다.
class MediaReader {
  private pos = 0;
  constructor(private readonly bytes: Buffer) {}

  get more() { return this.pos < this.bytes.length; }

  uint(): number {
    let n = 0;
    for (let shift = 0; shift <= 28 && this.more; shift += 7) {
      const byte = this.bytes[this.pos++];
      if (shift === 28 && byte > 15) break;
      n += (byte & 127) * 2 ** shift;
      if (byte < 128) return n;
    }
    throw new Error("미디어 목록 번호 오류");
  }

  block(length = this.uint()): Buffer {
    const start = this.pos;
    this.pos += length;
    if (this.pos > this.bytes.length) throw new Error("미디어 목록 길이 오류");
    return this.bytes.subarray(start, this.pos);
  }

  skip(tag: number) {
    if (tag < 8) throw new Error("미디어 필드 오류");
    switch (tag & 7) {
      case 0: this.uint(); break;
      case 1: this.block(8); break;
      case 2: this.block(); break;
      case 5: this.block(4); break;
      default: throw new Error("지원하지 않는 미디어 필드");
    }
  }
}

function modernNames(bytes: Buffer): [string, string][] {
  const list = new MediaReader(bytes);
  const result: [string, string][] = [];
  let fields = 0;
  while (list.more) {
    if (++fields > MAX_ENTRIES * 8) throw new Error("미디어 목록 한도 초과");
    const tag = list.uint();
    if (tag !== 10) { list.skip(tag); continue; }
    if (result.length >= MAX_ENTRIES) throw new Error("미디어 수 초과");
    const item = new MediaReader(list.block());
    let name = "";
    let index = result.length;
    while (item.more) {
      if (++fields > MAX_ENTRIES * 8) throw new Error("미디어 목록 한도 초과");
      const key = item.uint();
      if (key === 10) name = utf8.decode(item.block());
      else if (key === 255 * 8) index = item.uint();
      else item.skip(key);
    }
    result.push([String(index), name]);
  }
  return result;
}

function legacyNames(bytes: Buffer): [string, unknown][] {
  const map: unknown = JSON.parse(utf8.decode(bytes));
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("미디어 목록 오류");
  return Object.entries(map);
}

// 파일명과 ZIP 안의 실제 항목이 대응할 때만 판단합니다.
// 외부 URL과 기기의 TTS는 첨부 파일이 아닙니다. 오디오 재생이나 음성 인식은 하지 않습니다.
function inspectMedia(pack: PackageIndex, details: ApkgDetails) {
  const index = pack.entries.get("media");
  if (!index) return;
  const bytes = unpack(index, MAX_MEDIA_MAP_BYTES, pack.modern);
  const names = pack.modern ? modernNames(bytes) : legacyNames(bytes);
  if (names.length !== pack.files) return;
  const seen = new Set<string>();
  let image = false, audio = false, unknown = false;
  for (const [key, name] of names) {
    const file = pack.entries.get(key);
    if (!numberName.test(key) || !file?.size || !file.payload.length || seen.has(key) ||
        typeof name !== "string" || !name.trim() || name.length > 1024 || name.includes("\0")) return;
    seen.add(key);
    if (/\.(?:png|apng|jpe?g|jfif|gif|webp|avif|bmp|tiff?|svgz?|heic|heif|ico)$/i.test(name)) image = true;
    else if (/\.(?:mp3|m4a|wav|wave|ogg|oga|opus|aac|flac|aiff?|wma|amr|caf|weba|midi?)$/i.test(name)) audio = true;
    else if (!/\.(?:otf|ttf|woff2?|eot|ttc|css|txt|json|mp4|webm|mkv|avi|mov|m4v|ogv)$/i.test(name)) unknown = true;
  }
  details.apkg_has_images = image || (unknown ? null : false);
  details.apkg_has_audio = audio || (unknown ? null : false);
}

function decodeEntity(entity: string): string {
  const key = entity.toLowerCase();
  const named: Record<string, string> = {
    "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"',
    "&apos;": "'", "&nbsp;": " ", "&hellip;": "…",
  };
  if (named[key]) return named[key];
  if (!key.startsWith("&#")) return entity;
  const hex = key.startsWith("&#x");
  const number = parseInt(key.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
  return Number.isInteger(number) && number > 0 && number <= 0x10ffff &&
    !(number >= 0xd800 && number <= 0xdfff)
    ? String.fromCodePoint(number) : "";
}

function plainText(input: string): string {
  return input
    .replace(/<\s*(script|style|svg|iframe)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, "")
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/(p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/\[sound:[^\]]+\]/gi, "[음성]")
    .replace(/\{\{c\d+::([^}:]+)(?:::[^}]*)?\}\}/gi, "$1")
    .replace(/&(?:#x[0-9a-f]+|#\d+|[a-z]+);/gi, decodeEntity)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[^\S\n]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim()
    .slice(0, 500);
}

function xmlEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function charWidth(char: string): number {
  return /[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/.test(char) ? 2 : 1;
}

function wrapLines(text: string, maxUnits: number, maxLines: number): string[] {
  const lines: string[] = [];
  for (const original of text.split("\n")) {
    let line = "";
    let width = 0;
    for (const char of original) {
      const w = charWidth(char);
      if (width + w > maxUnits && line) {
        lines.push(line);
        line = "";
        width = 0;
        if (lines.length >= maxLines) break;
      }
      line += char;
      width += w;
    }
    if (lines.length >= maxLines) break;
    if (line) lines.push(line);
    if (lines.length >= maxLines) break;
  }
  if (lines.length === 0) lines.push("(텍스트 없음)");
  if (lines.length >= maxLines && text.length > lines.join("").length) {
    const last = lines.length - 1;
    lines[last] = lines[last].slice(0, -1) + "…";
  }
  return lines;
}

function renderLines(text: string, y: number, maxLines: number): string {
  return wrapLines(text, 53, maxLines).map((line, index) =>
    `<text x="78" y="${y + index * 38}" fill="#172334" font-size="26" font-weight="500">${xmlEscape(line)}</text>`
  ).join("");
}

function createSvg(front: string, back: string, order: number): Buffer {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="650" viewBox="0 0 1000 650">
<rect width="1000" height="650" fill="#f3f6fb"/>
<rect x="28" y="28" width="944" height="594" rx="24" fill="white" stroke="#dbe3ef" stroke-width="2"/>
<rect x="28" y="28" width="944" height="12" rx="6" fill="#2563eb"/>
<g font-family="Malgun Gothic, Apple SD Gothic Neo, Noto Sans CJK KR, sans-serif">
<text x="70" y="83" fill="#2563eb" font-size="21" font-weight="700">MyAnki · 샘플 카드 ${order}</text>
<text x="72" y="138" fill="#64748b" font-size="19" font-weight="700">앞면</text>
${renderLines(front, 178, 5)}
<line x1="68" y1="374" x2="931" y2="374" stroke="#e2e8f0" stroke-width="2"/>
<text x="72" y="423" fill="#64748b" font-size="19" font-weight="700">뒷면</text>
${renderLines(back, 463, 3)}
<text x="70" y="604" fill="#94a3b8" font-size="16">실제 카드 템플릿과 다르게 표시될 수 있습니다.</text>
</g></svg>`;
  return Buffer.from(svg, "utf8");
}

function readPreviews(database: DatabaseSync): GeneratedDeckPreview[] {
  // 긴 텍스트를 통째로 메모리에 가져오지 않고 기존처럼 앞쪽 노트 30개에서 샘플을 고릅니다.
  const rows = database.prepare(
    "SELECT substr(n.flds, 1, 16384) AS fields FROM main.notes n " +
    "WHERE EXISTS (SELECT 1 FROM main.cards c WHERE c.nid = n.id) ORDER BY n.id LIMIT 30"
  ).all() as { fields: unknown }[];

  const previews: GeneratedDeckPreview[] = [];
  for (const row of rows) {
    if (previews.length >= MAX_PREVIEWS) break;
    if (typeof row.fields !== "string") continue;
    const fields = row.fields.split("\x1f");
    const first = fields[0] ?? "";
    let front = plainText(first);
    let back = plainText(fields[1] ?? "");
    // Cloze 노트는 추가 설명 필드가 비어 있어도 앞면/뒷면이 있습니다.
    if (!back && /\{\{c\d+::/i.test(first)) {
      front = plainText(first.replace(/\{\{c\d+::[^}]+\}\}/gi, "[…]") );
      back = plainText(first);
    }
    if (!front || !back) continue;
    const order = previews.length + 1;
    previews.push({
      displayOrder: order,
      fileName: `preview-${order}.svg`,
      contentType: "image/svg+xml",
      data: createSvg(front, back, order),
    });
  }
  return previews;
}

// 미리보기와 카드 수를 같은 읽기 전용 DB에서 확인합니다.
// SQLite 조회와 미디어 목록 읽기는 독립적으로 처리합니다. 실패한 값만 미확인으로 둡니다.
export function analyzeApkg(apkg: Buffer): ApkgAnalysis {
  const details: ApkgDetails = {
    apkg_size_bytes: apkg.length > 0 ? apkg.length : null,
    apkg_card_count: null,
    apkg_has_images: null,
    apkg_has_audio: null,
  };
  const result: ApkgAnalysis = { details, previews: [] };
  let directory: string | undefined;
  let database: DatabaseSync | undefined;
  try {
    const pack = indexPackage(apkg);
    if (!pack) return result;
    try {
      inspectMedia(pack, details);
    } catch {
      // 읽을 수 없는 목록은 '없음'으로 기록하지 않습니다.
    }

    const content = unpack(pack.collection, MAX_DB_BYTES, pack.modern);
    if (!content.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) return result;
    directory = mkdtempSync(join(tmpdir(), "myanki-preview-"));
    const filePath = join(directory, "collection.sqlite");
    writeFileSync(filePath, content, { mode: 0o600, flag: "wx" });
    database = new DatabaseSync(filePath, { readOnly: true, allowExtension: false });
    database.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=FILE;");

    // 실제 테이블만 읽습니다. 첨부 DB 안에 정의된 뷰나 가상 테이블은 실행하지 않습니다.
    const tables = database.prepare(
      "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name IN ('cards','notes')"
    ).all() as { name: string }[];
    if (!tables.some(t => t.name === "cards")) return result;
    const row = database.prepare("SELECT count(*) AS total FROM main.cards").get();
    const n = row?.total;
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 2147483647) {
      details.apkg_card_count = n;
    }
    if (tables.some(t => t.name === "notes")) result.previews = readPreviews(database);
  } catch {
    console.warn("APKG에서 일부 카드 정보 또는 미리보기를 가져오지 못했습니다.");
  } finally {
    try { database?.close(); } catch { /* 임시 파일 정리는 계속합니다. */ }
    if (directory) {
      try { rmSync(directory, { recursive: true, force: true }); }
      catch { console.warn("APKG 임시 파일을 정리하지 못했습니다."); }
    }
  }
  return result;
}

// 기존 업로드 완료 API와 파일 교체 API의 반환 형식을 그대로 유지합니다.
export function generateApkgPreviews(apkg: Buffer): GeneratedDeckPreview[] {
  return analyzeApkg(apkg).previews;
}
