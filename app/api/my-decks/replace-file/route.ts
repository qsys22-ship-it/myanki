import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "../../../../lib/supabaseAdmin";
import { validateApkg } from "../../../../lib/validateApkg";
import { analyzeApkg } from "../../../../lib/generateApkgPreviews";

// app/api/my-decks/replace-file/route.ts · MyAnki 153-5
// 공개 중인 본인 덱의 APKG만 교체합니다.
// 새 파일을 전부 검사한 다음 기존 공개 경로에 덮어씁니다.
// 업로더가 직접 등록한 PNG/JPG/WebP 미리보기는 보존하며,
// 자동 생성 SVG 미리보기만 새 카드 내용으로 갱신합니다.

// 같은 서버에서 하나의 덱에 교체 요청이 겹치지 않도록 합니다.
const replacing = new Set<string>();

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

function partialFailure(error: string) {
  return reply({ success: false, fileReplaced: true, error }, 503);
}

export async function POST(request: Request) {
  let lockedId: string | undefined;
  let fileReplaced = false;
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

    const uploadId = request.headers.get("x-upload-id")?.trim().toLowerCase() ?? "";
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

    if (replacing.has(deckId)) {
      return fail("이미 이 덱의 파일을 교체하고 있습니다. 잠시 후 다시 확인해 주세요.", 409);
    }
    replacing.add(deckId);
    lockedId = deckId;

    const bytes = await readApkg(request);
    if (!bytes) {
      return fail("APKG 파일을 확인해 주세요. 최대 크기는 50MB입니다.", 413);
    }

    // 기존 자동 공개에 사용 중인 동일한 APKG 검증기를 재사용합니다.
    const validation = validateApkg(bytes, `${uploadId}.apkg`);
    if (validation.valid === false) {
      return fail(`새 파일 검사 실패: ${validation.reason}`, 422);
    }

    // 새 파일에서 상세정보와 미리보기를 한 번만 추출합니다.
    const { details, previews } = analyzeApkg(bytes);

    // 검사 중 주소가 바뀌거나 공개가 중지된 경우 기존 파일을 덮어쓰지 않습니다.
    const { data: stillPublic, error: stateError } = await admin
      .from("decks")
      .select("id")
      .eq("id", deckId)
      .eq("uploader_id", userId)
      .eq("is_published", true)
      .eq("file_url", deck.file_url)
      .maybeSingle();
    if (stateError) return fail("덱 상태를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.", 503);
    if (!stillPublic) {
      return fail("덱의 파일 버전 또는 공개 상태가 바뀌었습니다. 새로고침해 주세요.", 409);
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

    fileReplaced = true;

    // 153-2 트리거가 URL 변경 시 이전 분석값을 비우고 교체일을 기록합니다.
    // 같은 요청의 재시도에는 같은 URL을 사용합니다. 다른 버전의 행은 수정하지 않습니다.
    const nextUrl = `${publicUrl}?v=${crypto.randomUUID()}`;
    const confirmCurrent = async () => {
      const { data, error } = await admin.from("decks")
        .select("is_published,file_url")
        .eq("id", deckId)
        .eq("uploader_id", userId)
        .maybeSingle();
      if (error || !data) return "unknown";
      if (!data.is_published) {
        if (data.file_url === deck.file_url || data.file_url === nextUrl) {
          const { error: cleanup } = await admin.storage.from(PUBLIC_BUCKET).remove([publicPath]);
          if (cleanup) console.error("비공개 덱 파일 정리 실패");
        }
        return "hidden";
      }
      if (data.file_url === nextUrl) return "current";
      return data.file_url === deck.file_url ? "previous" : "other";
    };

    let linked = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { data, error } = await admin.from("decks")
        .update({ file_url: nextUrl })
        .eq("id", deckId)
        .eq("uploader_id", userId)
        .eq("is_published", true)
        .eq("file_url", deck.file_url)
        .select("id")
        .maybeSingle();
      if (!error && data) {
        linked = true;
        break;
      }
      // 응답만 유실된 경우 실제 반영 여부를 확인합니다.
      const state = await confirmCurrent();
      if (state === "current") {
        linked = true;
        break;
      }
      if (state === "other" || state === "hidden") {
        return fail("덱의 파일 버전 또는 공개 상태가 바뀌었습니다. 새로고침해 주세요.", 409);
      }
      if (error) console.warn("덱 파일 주소 갱신 확인 실패", error.code);
    }
    if (!linked) {
      return partialFailure("파일은 교체됐지만 다운로드 주소와 상세정보를 갱신하지 못했습니다. 새로고침 후 확인해 주세요.");
    }

    // 새 주소가 확정된 다음 별도 요청으로 저장합니다. 0, false, NULL을 구분합니다.
    // 난이도, 최초 등록일, 집계값과 제작자가 입력한 정보는 건드리지 않습니다.
    let detailsSaved = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { data, error } = await admin.from("decks")
        .update({
          apkg_card_count: details.apkg_card_count,
          apkg_size_bytes: details.apkg_size_bytes ?? bytes.byteLength,
          apkg_has_images: details.apkg_has_images,
          apkg_has_audio: details.apkg_has_audio,
        })
        .eq("id", deckId)
        .eq("uploader_id", userId)
        .eq("is_published", true)
        .eq("file_url", nextUrl)
        .select("id")
        .maybeSingle();
      if (!error && data) {
        detailsSaved = true;
        break;
      }
      if (!error) break;
      console.warn("덱 파일 상세정보 저장 실패", error.code);
    }
    if (!detailsSaved) {
      const state = await confirmCurrent();
      if (state === "other" || state === "hidden") {
        return fail("덱의 파일 버전 또는 공개 상태가 바뀌었습니다. 새로고침해 주세요.", 409);
      }
      if (state !== "current") return partialFailure("파일은 교체됐지만 상세정보 저장 여부를 확인하지 못했습니다.");
    }

    let previewWarning = details.apkg_card_count === null;
    let previewCount = 0;

    // 수동 미리보기는 그대로 두고 자동 생성 SVG만 새 카드 내용으로 교체합니다.
    try {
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

      for (const preview of previews) {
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

        // 조회 이후 수동 이미지가 들어왔으면 해당 슬롯을 건드리지 않습니다.
        // 빈 슬롯은 INSERT, 기존 슬롯은 조회했던 자동 파일 경로까지 일치할 때만 UPDATE합니다.
        const row = previous
          ? await admin.from("deck_preview_images")
              .update({ storage_path: newPath })
              .eq("deck_id", deckId)
              .eq("display_order", slot)
              .eq("storage_path", previous.storage_path)
              .select("storage_path")
              .maybeSingle()
          : await admin.from("deck_preview_images")
              .insert({ deck_id: deckId, display_order: slot, storage_path: newPath })
              .select("storage_path")
              .maybeSingle();
        if (row.error || !row.data) {
          previewWarning = true;
          // 응답이 끊겨도 이미 DB에 연결된 파일은 지우지 않습니다.
          const ref = await admin.from("deck_preview_images")
            .select("storage_path").eq("storage_path", newPath).maybeSingle();
          if (!ref.error && !ref.data) {
            await admin.storage.from(PREVIEW_BUCKET).remove([newPath]);
          }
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
        const { data: removed, error: deleteError } = await admin
          .from("deck_preview_images")
          .delete()
          .eq("deck_id", deckId)
          .eq("display_order", slot)
          .eq("storage_path", previous.storage_path)
          .select("storage_path")
          .maybeSingle();
        if (deleteError) {
          previewWarning = true;
          console.warn("오래된 자동 미리보기 DB 정리 실패", deleteError);
          continue;
        }
        if (!removed) continue;
        const { error: removeError } = await admin.storage
          .from(PREVIEW_BUCKET)
          .remove([previous.storage_path]);
        if (removeError) console.warn("오래된 자동 미리보기 파일 정리 실패", removeError);
      }
    } catch (previewError) {
      previewWarning = true;
      console.warn("덱 파일 교체: 자동 미리보기 갱신 실패", previewError);
    }

    if (!detailsSaved) {
      return partialFailure("파일은 교체됐지만 카드 수 등 상세정보 저장을 확인하지 못했습니다. 새로고침 후 확인해 주세요.");
    }

    return reply({
      success: true,
      deckId,
      uploadId,
      fileReplaced: true,
      previewCount,
      previewWarning,
      cacheWarning: false,
      format: validation.format,
      fileCount: validation.fileCount,
      message: previewWarning
        ? "덱 파일은 교체됐지만 일부 미리보기를 갱신하지 못했습니다."
        : "덱 파일과 상세정보, 자동 미리보기가 갱신되었습니다.",
    });
  } catch (error) {
    console.error("내 덱 파일 교체 API 오류", error);
    if (fileReplaced) return partialFailure("파일은 교체됐지만 후속 처리를 확인하지 못했습니다. 새로고침해 주세요.");
    return fail("덱 파일 교체 중 서버 오류가 발생했습니다.", 503);
  } finally {
    if (lockedId) replacing.delete(lockedId);
  }
}
