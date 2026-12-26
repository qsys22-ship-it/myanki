import "server-only";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Railway의 Node 런타임은 Zstandard를 지원하지만 프로젝트의 @types/node가 구버전일 수 있습니다.
// @ts-ignore -- 런타임 API는 Node 22.15+에서 제공되며, 타입 정의만 오래된 경우를 위한 호환 처리.
import { inflateRawSync, zstdDecompressSync } from "node:zlib";
// Node 22.5+의 내장 SQLite입니다. 현재 프로젝트의 @types/node에는 선언이 없을 수 있습니다.
// @ts-ignore -- 실제 Railway Node 런타임에서 지원하는 내장 모듈입니다.
import { DatabaseSync } from "node:sqlite";

// 자동 미리보기는 카드 텍스트를 요약한 이미지입니다.
// Anki의 HTML 템플릿/미디어/클로즈 서식을 100% 재현하지 않습니다.
// 이 파일은 생성 도구일 뿐이며, 다음 단계에서 업로드 API에 연결합니다.

const MAX_DB_BYTES = 80 * 1024 * 1024;
const MAX_PREVIEWS = 5;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii");

type ZipEntry = {
  name: string;
  method: number;
  flags: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
};

export type GeneratedDeckPreview = {
  displayOrder: number;
  fileName: string;
  contentType: "image/svg+xml";
  data: Buffer;
};

function findCollectionEntry(bytes: Buffer): ZipEntry | null {
  if (bytes.length < 22) return null;

  const first = Math.max(0, bytes.length - 22 - 65535);
  let end = -1;
  for (let i = bytes.length - 22; i >= first; i--) {
    if (
      bytes.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + bytes.readUInt16LE(i + 20) === bytes.length
    ) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;

  const count = bytes.readUInt16LE(end + 10);
  const dirSize = bytes.readUInt32LE(end + 12);
  const dirOffset = bytes.readUInt32LE(end + 16);
  if (
    count === 0 || count > 10000 || count === 0xffff ||
    dirSize === 0xffffffff || dirOffset === 0xffffffff ||
    dirOffset + dirSize > end
  ) return null;

  const candidates = new Map<string, ZipEntry>();
  let offset = dirOffset;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) {
      return null;
    }
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (next > end) return null;

    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (
      name === "collection.anki21b" ||
      name === "collection.anki21" ||
      name === "collection.anki2"
    ) {
      candidates.set(name, {
        name,
        flags: bytes.readUInt16LE(offset + 8),
        method: bytes.readUInt16LE(offset + 10),
        compressedSize: bytes.readUInt32LE(offset + 20),
        uncompressedSize: bytes.readUInt32LE(offset + 24),
        localOffset: bytes.readUInt32LE(offset + 42),
      });
    }
    offset = next;
  }

  // 현대 Anki 패키지의 collection.anki2는 안내용 더미일 수 있으므로
  // 실제 데이터가 들어 있는 21b/21을 먼저 선택합니다.
  return candidates.get("collection.anki21b") ??
    candidates.get("collection.anki21") ??
    candidates.get("collection.anki2") ?? null;
}

function readCollection(bytes: Buffer, entry: ZipEntry): Buffer | null {
  const { compressedSize, uncompressedSize, localOffset, flags, method } = entry;
  if (
    (flags & 1) !== 0 || (method !== 0 && method !== 8) ||
    compressedSize > MAX_DB_BYTES || uncompressedSize > MAX_DB_BYTES ||
    localOffset + 30 > bytes.length ||
    bytes.readUInt32LE(localOffset) !== 0x04034b50
  ) return null;

  const localNameLength = bytes.readUInt16LE(localOffset + 26);
  const localExtraLength = bytes.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + localNameLength + localExtraLength;
  if (dataStart + compressedSize > bytes.length) return null;

  const localName = bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString("utf8");
  if (localName !== entry.name || bytes.readUInt16LE(localOffset + 8) !== method) return null;

  let database = method === 0
    ? Buffer.from(bytes.subarray(dataStart, dataStart + compressedSize))
    : inflateRawSync(bytes.subarray(dataStart, dataStart + compressedSize), {
        maxOutputLength: MAX_DB_BYTES + 1,
      });
  if (database.length !== uncompressedSize) return null;

  // 최신 .anki21b는 ZIP 안에서 한 번 더 Zstandard로 압축돼 있습니다.
  if (entry.name === "collection.anki21b") {
    database = zstdDecompressSync(database, { maxOutputLength: MAX_DB_BYTES + 1 });
  }
  if (database.length > MAX_DB_BYTES ||
      !database.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) return null;
  return database;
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

/**
 * 검증된 APKG에서 최대 5개의 앞면/뒷면 '텍스트 요약 SVG'를 만듭니다.
 * 실패하면 빈 배열을 반환합니다. 미리보기 실패로 덱 공개를 막지 않습니다.
 * untrusted HTML을 SVG에 직접 삽입하지 않고 모든 텍스트를 escape합니다.
 */
export function generateApkgPreviews(apkg: Buffer): GeneratedDeckPreview[] {
  let directory: string | undefined;
  let database: DatabaseSync | undefined;
  try {
    const entry = findCollectionEntry(apkg);
    if (!entry) return [];
    const databaseBytes = readCollection(apkg, entry);
    if (!databaseBytes) return [];

    directory = mkdtempSync(join(tmpdir(), "myanki-preview-"));
    const filePath = join(directory, "collection.sqlite");
    writeFileSync(filePath, databaseBytes, { mode: 0o600, flag: "wx" });
    database = new DatabaseSync(filePath, { readOnly: true, allowExtension: false });

    const rows = database.prepare(
      "SELECT n.flds AS fields FROM notes n WHERE EXISTS (SELECT 1 FROM cards c WHERE c.nid = n.id) ORDER BY n.id LIMIT 30"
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
  } catch (error) {
    console.warn("APKG 미리보기 생성을 생략합니다:", error instanceof Error ? error.message : "unknown");
    return [];
  } finally {
    try { database?.close(); } catch { /* 정리 실패 무시 */ }
    if (directory) {
      try { rmSync(directory, { recursive: true, force: true }); } catch { /* 정리 실패 무시 */ }
    }
  }
}
