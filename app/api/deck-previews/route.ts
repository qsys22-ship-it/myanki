import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "../../../lib/supabaseAdmin";

// app/api/deck-previews/route.ts
// 본인이 공개한 덱에만 수동 미리보기 이미지를 추가하거나 교체합니다.
// 1~5번 슬롯을 지정해 자동 생성된 SVG 이미지를 PNG/JPEG/WebP로 대체할 수 있습니다.

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IMAGE_BYTES = 1_900_000; // deck-previews 버킷의 2MB 제한보다 여유 있게
const MIN_IMAGE_BYTES = 32;
const BUCKET = "deck-previews";

type SupportedImageType = "image/png" | "image/jpeg" | "image/webp";

const EXTENSIONS: Record<SupportedImageType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

function reply(payload: Record<string, unknown>, status = 200) {
  return NextResponse.json(payload, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function fail(message: string, status: number) {
  return reply({ error: message }, status);
}

function looksLikeImage(bytes: Buffer, mime: SupportedImageType): boolean {
  if (bytes.length < MIN_IMAGE_BYTES) return false;

  if (mime === "image/png") {
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    return (
      bytes.subarray(0, 8).equals(signature) &&
      bytes.toString("ascii", 12, 16) === "IHDR" &&
      bytes.readUInt32BE(16) > 0 &&
      bytes.readUInt32BE(20) > 0
    );
  }

  if (mime === "image/jpeg") {
    return (
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff &&
      bytes[bytes.length - 2] === 0xff &&
      bytes[bytes.length - 1] === 0xd9
    );
  }

  return (
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP" &&
    bytes.readUInt32LE(4) + 8 <= bytes.length
  );
}

// 청크별로 실제 크기를 제한해 Content-Length를 속이거나 생략해도 대용량 요청을 차단합니다.
async function readLimitedBody(request: Request): Promise<Buffer | null> {
  if (!request.body) return null;

  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;

      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }

      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  if (total < MIN_IMAGE_BYTES) return null;
  return Buffer.concat(chunks, total);
}

export async function POST(request: Request) {
  try {
    const authorization = request.headers.get("authorization");
    if (!authorization?.startsWith("Bearer ")) {
      return fail("로그인이 필요합니다.", 401);
    }

    const token = authorization.slice(7).trim();
    if (!token || token.length > 8192) {
      return fail("로그인 정보가 올바르지 않습니다.", 401);
    }

    const deckId = request.headers.get("x-deck-id")?.trim() ?? "";
    const slotText = request.headers.get("x-preview-slot")?.trim() ?? "";
    if (!UUID_PATTERN.test(deckId) || !/^[1-5]$/.test(slotText)) {
      return fail("덱 ID 또는 미리보기 순서가 올바르지 않습니다.", 400);
    }
    const slot = Number(slotText);

    // 업로더가 제공하는 SVG/HTML은 허용하지 않습니다.
    const mime = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!mime || !(mime in EXTENSIONS)) {
      return fail("PNG, JPG, WebP 이미지만 업로드할 수 있습니다.", 415);
    }
    const imageType = mime as SupportedImageType;

    const lengthHeader = request.headers.get("content-length");
    if (lengthHeader !== null) {
      const length = Number(lengthHeader);
      if (!Number.isSafeInteger(length) || length < MIN_IMAGE_BYTES || length > MAX_IMAGE_BYTES) {
        return fail("이미지 파일은 1.9MB 이하만 허용됩니다.", 413);
      }
    }

    const admin = getSupabaseAdmin();
    const { data: authData, error: authError } = await admin.auth.getUser(token);
    if (authError || !authData.user) {
      return fail("로그인 정보가 만료되었습니다. 다시 로그인해 주세요.", 401);
    }

    const userId = authData.user.id;
    const { data: deck, error: deckError } = await admin
      .from("decks")
      .select("id,uploader_id,is_published")
      .eq("id", deckId)
      .maybeSingle();

    if (deckError) {
      console.error("수동 미리보기 덱 조회 실패:", deckError);
      return fail("덱 정보를 확인하지 못했습니다.", 503);
    }
    if (!deck || deck.uploader_id !== userId) {
      return fail("본인이 업로드한 덱만 수정할 수 있습니다.", 403);
    }
    if (!deck.is_published) {
      return fail("현재 공개 중인 덱만 미리보기를 수정할 수 있습니다.", 409);
    }

    const bytes = await readLimitedBody(request);
    if (!bytes) {
      return fail("이미지 파일을 확인해 주세요. 최대 1.9MB입니다.", 413);
    }
    if (!looksLikeImage(bytes, imageType)) {
      return fail("이미지의 실제 파일 형식이 올바르지 않습니다.", 422);
    }

    const { data: previous, error: previousError } = await admin
      .from("deck_preview_images")
      .select("storage_path")
      .eq("deck_id", deckId)
      .eq("display_order", slot)
      .maybeSingle();

    if (previousError) {
      console.error("기존 미리보기 조회 실패:", previousError);
      return fail("기존 미리보기 정보를 확인하지 못했습니다.", 503);
    }

    const newPath = `${userId}/${deckId}/manual-${slot}-${crypto.randomUUID()}.${EXTENSIONS[imageType]}`;
    const { error: storageError } = await admin.storage
      .from(BUCKET)
      .upload(newPath, bytes, {
        contentType: imageType,
        cacheControl: "3600",
        upsert: false,
      });

    if (storageError) {
      console.error("수동 미리보기 이미지 저장 실패:", storageError);
      return fail("이미지 파일 저장에 실패했습니다.", 503);
    }

    // (deck_id, display_order) 고유 인덱스를 이용해 같은 슬롯은 교체합니다.
    const { error: rowError } = await admin
      .from("deck_preview_images")
      .upsert(
        { deck_id: deckId, display_order: slot, storage_path: newPath },
        { onConflict: "deck_id,display_order" }
      );

    if (rowError) {
      console.error("수동 미리보기 기록 저장 실패:", rowError);
      const { error: cleanupError } = await admin.storage.from(BUCKET).remove([newPath]);
      if (cleanupError) console.error("새 이미지 정리 실패:", cleanupError);
      return fail("이미지 기록 저장에 실패했습니다.", 503);
    }

    // DB 연결을 바꾼 뒤 이전 이미지만 정리합니다. 경로를 검증해 다른 파일은 삭제하지 않습니다.
    let cleanupWarning = false;
    const oldPath = previous?.storage_path;
    if (oldPath && oldPath !== newPath && oldPath.startsWith(`${userId}/${deckId}/`)) {
      const { error: removeError } = await admin.storage.from(BUCKET).remove([oldPath]);
      if (removeError) {
        cleanupWarning = true;
        console.warn("이전 미리보기 파일 정리 실패:", removeError);
      }
    }

    return reply({
      success: true,
      deckId,
      slot,
      replaced: Boolean(previous),
      cleanupWarning,
      message: "미리보기 이미지가 저장되었습니다.",
    });
  } catch (error) {
    console.error("수동 미리보기 API 오류:", error);
    return fail("미리보기 처리 중 서버 오류가 발생했습니다.", 503);
  }
}
