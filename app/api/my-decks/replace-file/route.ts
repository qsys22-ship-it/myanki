import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "../../../../lib/supabaseAdmin";
import { validateApkg } from "../../../../lib/validateApkg";
import { generateApkgPreviews } from "../../../../lib/generateApkgPreviews";

// app/api/my-decks/replace-file/route.ts
// 공개 중인 본인 덱의 APKG만 교체합니다.
// 새 파일을 전부 검사한 다음 기존 공개 경로에 덮어씁니다.
// 업로더가 직접 등록한 PNG/JPG/WebP 미리보기는 보존하며,
// 자동 생성 SVG 미리보기만 새 카드 내용으로 갱신합니다.

export const runtime = "nodejs";

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MIN_FILE_BYTES = 22;
const PUBLIC_BUCKET = "apkg-files";
const PREVIEW_BUCKET = "deck-previews";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PreviewRow = {
  storage_path: string;
  display_order: number;
};

function reply(data: Record<string, unknown>, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function fail(message: string, status: number) {
  return reply({ success: false, error: message }, status);
}

// 요청 길이 헤더를 믿지 않고 스트림 자체를 제한합니다.
async function readApkg(request: Request): Promise<Buffer | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      total += value.byteLength;
      if (total > MAX_FILE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  if (total < MIN_FILE_BYTES) return null;
  return Buffer.concat(chunks, total);
}

function isAutomaticPreview(path: string, userId: string, deckId: string) {
  return path.startsWith(`${userId}/${deckId}/`) && path.toLowerCase().endsWith(".svg");
}

export async function POST(request: Request) {
  try {
    if (process.env.ENABLE_DECK_UPLOADS !== "true") {
      return fail("현재 덱 파일 교체를 사용할 수 없습니다.", 503);
    }

    const authorization = request.headers.get("authorization");
    if (!authorization?.startsWith("Bearer ")) {
      return fail("로그인이 필요합니다.", 401);
    }
    const token = authorization.slice(7).trim();
    if (!token || token.length > 8192) {
      return fail("로그인 정보가 올바르지 않습니다.", 401);
    }

    const uploadId = request.headers.get("x-upload-id")?.trim() ?? "";
    if (!UUID_PATTERN.test(uploadId)) {
      return fail("업로드 ID가 올바르지 않습니다.", 400);
    }

    const mime = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (mime !== "application/octet-stream" && mime !== "application/zip") {
      return fail("APKG 바이너리 파일만 받을 수 있습니다.", 415);
    }

    const lengthHeader = request.headers.get("content-length");
    if (lengthHeader !== null) {
      const length = Number(lengthHeader);
      if (!Number.isSafeInteger(length) || length < MIN_FILE_BYTES || length > MAX_FILE_BYTES) {
        return fail("APKG 파일은 최대 50MB까지 허용됩니다.", 413);
      }
    }

    const admin = getSupabaseAdmin();
    const { data: authData, error: authError } = await admin.auth.getUser(token);
    if (authError || !authData.user) {
      return fail("로그인 세션이 만료되었습니다. 다시 로그인해 주세요.", 401);
    }
    const userId = authData.user.id;

    // 클라이언트가 보내는 덱 ID나 파일 저장 경로는 사용하지 않습니다.
    const { data: upload, error: uploadError } = await admin
      .from("deck_uploads")
      .select("id,uploader_id,published_deck_id,storage_path,status")
      .eq("id", uploadId)
      .eq("uploader_id", userId)
      .maybeSingle();

    if (uploadError) {
      console.error("덱 파일 교체: 업로드 기록 조회 실패", uploadError);
      return fail("업로드 기록을 확인하지 못했습니다.", 503);
    }
    if (!upload || upload.status !== "published" || !upload.published_deck_id) {
      return fail("본인이 공개한 덱만 파일을 교체할 수 있습니다.", 403);
    }

    const publicPath = `${userId}/${uploadId}.apkg`;
    if (upload.storage_path !== publicPath) {
      return fail("덱 파일 경로가 예상과 다릅니다. 관리자 확인이 필요합니다.", 409);
    }

    const deckId = String(upload.published_deck_id);
    const { data: deck, error: deckError } = await admin
      .from("decks")
      .select("id,uploader_id,is_published,file_url")
      .eq("id", deckId)
      .eq("uploader_id", userId)
      .maybeSingle();

    if (deckError) {
      console.error("덱 파일 교체: 덱 조회 실패", deckError);
      return fail("덱 정보를 확인하지 못했습니다.", 503);
    }
    if (!deck || !deck.is_published) {
      return fail("공개 중지된 덱은 파일을 교체할 수 없습니다.", 409);
    }

    const publicUrl = admin.storage.from(PUBLIC_BUCKET).getPublicUrl(publicPath).data.publicUrl;
    if (
      deck.file_url !== publicUrl &&
      !(typeof deck.file_url === "string" && deck.file_url.startsWith(`${publicUrl}?v=`))
    ) {
      return fail("현재 다운로드 주소가 예상 경로와 다릅니다. 관리자 확인이 필요합니다.", 409);
    }

    const bytes = await readApkg(request);
    if (!bytes) {
      return fail("APKG 파일을 확인해 주세요. 최대 크기는 50MB입니다.", 413);
    }

    // 기존 자동 공개에 사용 중인 동일한 APKG 검증기를 재사용합니다.
    const validation = validateApkg(bytes, `${uploadId}.apkg`);
    if (!validation.valid) {
      return fail(`새 파일 검사 실패: ${validation.reason}`, 422);
    }

    // 검사 중 관리자가 공개를 중지했을 수 있으므로 다시 확인합니다.
    const { data: stillPublic, error: stateError } = await admin
      .from("decks")
      .select("id")
      .eq("id", deckId)
      .eq("uploader_id", userId)
      .eq("is_published", true)
      .maybeSingle();
    if (stateError || !stillPublic) {
      return fail("덱 공개 상태가 변경되었습니다. 다시 확인해 주세요.", 409);
    }

    // 기존 관리자 공개 중지 API가 삭제하는 파일 경로를 유지합니다.
    // 새 APKG가 검사를 통과하기 전에는 기존 파일을 변경하지 않습니다.
    const { error: replaceError } = await admin.storage
      .from(PUBLIC_BUCKET)
      .update(publicPath, bytes, {
        contentType: "application/octet-stream",
        cacheControl: "60",
      });
    if (replaceError) {
      console.error("덱 파일 교체: Storage 업데이트 실패", replaceError);
      return fail("파일 교체에 실패했습니다. 기존 파일 상태를 확인해 주세요.", 503);
    }

    // 같은 경로의 파일은 브라우저/CDN 캐시 때문에 잠시 이전 버전으로 보일 수 있습니다.
    // 새 다운로드 링크에 버전 쿼리를 붙여 새 파일을 가져오도록 합니다.
    let cacheWarning = false;
    const { data: updatedDeck, error: urlError } = await admin
      .from("decks")
      .update({ file_url: `${publicUrl}?v=${crypto.randomUUID()}` })
      .eq("id", deckId)
      .eq("uploader_id", userId)
      .eq("is_published", true)
      .select("id")
      .maybeSingle();

    if (urlError || !updatedDeck) {
      console.error("덱 파일 교체: 다운로드 링크 갱신 실패", urlError);
      cacheWarning = true;
      // 관리자가 동시에 공개를 중지했다면 공개 파일이 남지 않도록 정리합니다.
      const { data: nowVisible, error: checkError } = await admin
        .from("decks")
        .select("is_published")
        .eq("id", deckId)
        .maybeSingle();
      if (!checkError && nowVisible && !nowVisible.is_published) {
        const { error: removeError } = await admin.storage.from(PUBLIC_BUCKET).remove([publicPath]);
        if (removeError) console.error("비공개 덱 파일 정리 실패", removeError);
        return fail("덱이 공개 중지되었습니다. 파일 교체를 확인해 주세요.", 409);
      }
    }

    let previewWarning = false;
    let previewCount = 0;

    // 수동 미리보기는 그대로 두고 자동 생성 SVG만 새 카드 내용으로 교체합니다.
    try {
      const generated = generateApkgPreviews(bytes);
      const { data: currentRows, error: rowsError } = await admin
        .from("deck_preview_images")
        .select("storage_path,display_order")
        .eq("deck_id", deckId)
        .order("display_order", { ascending: true });
      if (rowsError) throw rowsError;

      const existing = new Map<number, PreviewRow>(
        ((currentRows ?? []) as PreviewRow[]).map((row) => [row.display_order, row])
      );
      const generatedSlots = new Set<number>();

      for (const preview of generated) {
        const slot = preview.displayOrder;
        generatedSlots.add(slot);
        const previous = existing.get(slot);

        // PNG/JPG/WebP 등 업로더가 올린 이미지는 변경하지 않습니다.
        if (previous && !isAutomaticPreview(previous.storage_path, userId, deckId)) {
          continue;
        }

        const newPath = `${userId}/${deckId}/auto-${slot}-${crypto.randomUUID()}.svg`;
        const { error: imageError } = await admin.storage
          .from(PREVIEW_BUCKET)
          .upload(newPath, preview.data, {
            contentType: preview.contentType,
            cacheControl: "3600",
            upsert: false,
          });
        if (imageError) {
          previewWarning = true;
          console.warn("덱 파일 교체: 자동 미리보기 업로드 실패", imageError);
          continue;
        }

        const { error: rowError } = await admin
          .from("deck_preview_images")
          .upsert(
            { deck_id: deckId, display_order: slot, storage_path: newPath },
            { onConflict: "deck_id,display_order" }
          );
        if (rowError) {
          previewWarning = true;
          console.warn("덱 파일 교체: 미리보기 DB 저장 실패", rowError);
          await admin.storage.from(PREVIEW_BUCKET).remove([newPath]);
          continue;
        }

        previewCount += 1;
        if (previous && isAutomaticPreview(previous.storage_path, userId, deckId)) {
          const { error: removeError } = await admin.storage
            .from(PREVIEW_BUCKET)
            .remove([previous.storage_path]);
          if (removeError) console.warn("이전 자동 미리보기 정리 실패", removeError);
        }
      }

      // 새 덱에서 더 이상 존재하지 않는 자동 카드 슬롯만 삭제합니다.
      for (const [slot, previous] of existing) {
        if (generatedSlots.has(slot) || !isAutomaticPreview(previous.storage_path, userId, deckId)) {
          continue;
        }
        const { error: deleteError } = await admin
          .from("deck_preview_images")
          .delete()
          .eq("deck_id", deckId)
          .eq("display_order", slot)
          .eq("storage_path", previous.storage_path);
        if (deleteError) {
          previewWarning = true;
          console.warn("오래된 자동 미리보기 DB 정리 실패", deleteError);
          continue;
        }
        const { error: removeError } = await admin.storage
          .from(PREVIEW_BUCKET)
          .remove([previous.storage_path]);
        if (removeError) console.warn("오래된 자동 미리보기 파일 정리 실패", removeError);
      }
    } catch (previewError) {
      previewWarning = true;
      console.warn("덱 파일 교체: 자동 미리보기 갱신 실패", previewError);
    }

    return reply({
      success: true,
      deckId,
      uploadId,
      fileReplaced: true,
      previewCount,
      previewWarning,
      cacheWarning,
      format: validation.format,
      fileCount: validation.fileCount,
      message: previewWarning
        ? "덱 파일은 교체됐지만 일부 미리보기를 갱신하지 못했습니다."
        : "덱 파일과 자동 미리보기가 갱신되었습니다.",
    });
  } catch (error) {
    console.error("내 덱 파일 교체 API 오류", error);
    return fail("덱 파일 교체 중 서버 오류가 발생했습니다.", 503);
  }
}
