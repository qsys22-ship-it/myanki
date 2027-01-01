import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "../../../../lib/supabaseAdmin";
import { validateApkg } from "../../../../lib/validateApkg";
import { analyzeApkg } from "../../../../lib/generateApkgPreviews";

// app/api/upload/complete/route.ts · MyAnki 153-4
export const runtime = "nodejs";

const MAX_FILE_SIZE = 50 * 1024 * 1024;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function reply(data: Record<string, unknown>, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function fail(message: string, status: number) {
  return reply({ error: message }, status);
}

export async function POST(request: Request) {
  let processingUpload: { id: string; userId: string } | null = null;

  try {
    if (process.env.ENABLE_DECK_UPLOADS !== "true") {
      return fail("업로드 기능 준비 중입니다.", 503);
    }

    const authorization = request.headers.get("authorization");
    if (!authorization?.startsWith("Bearer ")) {
      return fail("로그인이 필요합니다.", 401);
    }

    const token = authorization.slice(7).trim();
    if (!token || token.length > 8192) {
      return fail("인증 정보가 올바르지 않습니다.", 401);
    }

    if (
      !request.headers
        .get("content-type")
        ?.toLowerCase()
        .startsWith("application/json")
    ) {
      return fail("JSON 요청만 허용됩니다.", 415);
    }

    const contentLength = Number(
      request.headers.get("content-length") ?? 0
    );
    if (!Number.isFinite(contentLength) || contentLength > 2048) {
      return fail("요청 크기가 너무 큽니다.", 413);
    }

    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > 2048) {
      return fail("요청 크기가 너무 큽니다.", 413);
    }

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return fail("잘못된 요청 형식입니다.", 400);
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return fail("업로드 정보를 확인해 주세요.", 400);
    }

    const uploadId = (body as Record<string, unknown>).uploadId;
    if (
      typeof uploadId !== "string" ||
      !UUID_PATTERN.test(uploadId)
    ) {
      return fail("업로드 ID가 올바르지 않습니다.", 400);
    }

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    if (!url || !anonKey) {
      return fail("서버 설정을 확인해야 합니다.", 503);
    }

    const authClient = createClient(url, anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const { data: authData, error: authError } =
      await authClient.auth.getUser(token);

    if (authError || !authData.user) {
      return fail("로그인 정보가 유효하지 않습니다.", 401);
    }

    const userId = authData.user.id;
    const admin = getSupabaseAdmin();

    const { data: upload, error: uploadError } = await admin
      .from("deck_uploads")
      .select(
        "id, uploader_id, title, description, category, storage_path, status"
      )
      .eq("id", uploadId)
      .eq("uploader_id", userId)
      .maybeSingle();

    if (uploadError) {
      return fail("업로드 기록 확인에 실패했습니다.", 503);
    }
    if (!upload) {
      return fail("업로드 기록을 찾을 수 없습니다.", 404);
    }
    if (upload.status !== "pending") {
      return fail("검사할 수 없는 업로드 상태입니다.", 409);
    }

    const expectedPath = `${userId}/${uploadId}.apkg`;
    if (upload.storage_path !== expectedPath) {
      return fail("파일 저장 경로가 일치하지 않습니다.", 409);
    }

    const { data: claimed, error: claimError } = await admin
      .from("deck_uploads")
      .update({ status: "processing" })
      .eq("id", uploadId)
      .eq("uploader_id", userId)
      .eq("status", "pending")
      .select("id")
      .maybeSingle();

    if (claimError) {
      return fail("업로드 처리 시작에 실패했습니다.", 503);
    }
    if (!claimed) {
      return fail("이미 처리 중인 업로드입니다.", 409);
    }

    processingUpload = { id: uploadId, userId };

    const { data: file, error: fileError } = await admin.storage
      .from("apkg-pending")
      .download(expectedPath);

    if (fileError || !file) {
      const { error: statusError } = await admin
        .from("deck_uploads")
        .update({ status: "failed" })
        .eq("id", uploadId)
        .eq("status", "processing");

      if (statusError) {
        return fail("업로드 상태 변경에 실패했습니다.", 503);
      }

      processingUpload = null;
      return fail("업로드된 파일을 찾지 못했습니다.", 409);
    }

    if (file.size < 22 || file.size > MAX_FILE_SIZE) {
      const { error: statusError } = await admin
        .from("deck_uploads")
        .update({ status: "failed" })
        .eq("id", uploadId)
        .eq("status", "processing");

      if (statusError) {
        return fail("업로드 상태 변경에 실패했습니다.", 503);
      }

      processingUpload = null;
      return fail("허용되지 않는 파일 크기입니다.", 422);
    }

    const bytes = Buffer.from(await file.arrayBuffer());

    // 기존 APKG 보안 및 무결성 검사 유지
    const validation = validateApkg(
      bytes,
      `${uploadId}.apkg`
    );

    if (validation.valid === false) {
      const { error: statusError } = await admin
        .from("deck_uploads")
        .update({ status: "failed" })
        .eq("id", uploadId)
        .eq("status", "processing");

      if (statusError) {
        return fail("파일 검사 상태 기록에 실패했습니다.", 503);
      }

      processingUpload = null;

      return reply(
        {
          valid: false,
          published: false,
          reason: validation.reason,
          message: "덱 파일 형식 검사에 실패했습니다.",
        },
        422
      );
    }

    // 검증된 APKG는 자동 공개합니다. 환경변수로 언제든 중지할 수 있습니다.
    // 일반 회원 공개는 staging 환경에서 먼저 테스트하세요.
    const autoPublishEnabled = process.env.ENABLE_AUTO_PUBLISH === "true";

    if (autoPublishEnabled) {
      const publicPath = expectedPath;
      let publicUploaded = false;
      let deckId: string | null = null;

      try {
        // 검사를 통과한 원본 파일에서 상세정보와 미리보기를 한 번에 만듭니다.
        // 클라이언트가 보낸 카드 수나 용량은 사용하지 않습니다.
        const { details, previews } = analyzeApkg(bytes);

        // 비공개 검사를 통과한 파일을 공개 저장소에 등록
        const { error: storageError } = await admin.storage
          .from("apkg-files")
          .upload(publicPath, bytes, {
            contentType: "application/octet-stream",
            cacheControl: "60",
            upsert: false,
          });

        if (storageError) {
          throw new Error("공개 파일 저장에 실패했습니다.");
        }

        publicUploaded = true;

        const { data: urlData } = admin.storage
          .from("apkg-files")
          .getPublicUrl(publicPath);

        const { data: profile } = await admin
          .from("profiles")
          .select("nickname")
          .eq("id", userId)
          .maybeSingle();

        // 공개 전 덱과 분석값을 한 행에 함께 저장합니다.
        // 파일에서 확인하지 못한 항목은 NULL로 두고 0장과 false는 그대로 보존합니다.
        const { data: newDeck, error: deckError } = await admin
          .from("decks")
          .insert({
            title: upload.title,
            description: upload.description,
            category: upload.category,
            file_url: urlData.publicUrl,
            author_name: profile?.nickname || "익명",
            uploader_id: userId,
            is_published: false,
            apkg_card_count: details.apkg_card_count,
            apkg_size_bytes: details.apkg_size_bytes ?? bytes.byteLength,
            apkg_has_images: details.apkg_has_images,
            apkg_has_audio: details.apkg_has_audio,
          })
          .select("id")
          .single();

        if (deckError || !newDeck) {
          console.error("덱과 상세정보 저장 실패", deckError?.code);
          throw new Error("덱 등록에 실패했습니다.");
        }

        deckId = newDeck.id;

        // 업로드 기록과 공개 덱 연결
        const { data: linked, error: linkError } = await admin
          .from("deck_uploads")
          .update({
            status: "published",
            published_deck_id: deckId,
          })
          .eq("id", uploadId)
          .eq("uploader_id", userId)
          .eq("status", "processing")
          .select("id")
          .maybeSingle();

        if (linkError || !linked) {
          throw new Error("업로드 기록 연결에 실패했습니다.");
        }

        // 마지막 단계에서만 실제 공개
        const { data: visible, error: visibleError } = await admin
          .from("decks")
          .update({ is_published: true })
          .eq("id", deckId)
          .eq("is_published", false)
          .select("id")
          .maybeSingle();

        if (visibleError || !visible) {
          throw new Error("덱 공개 처리에 실패했습니다.");
        }

        // 공개 성공 후 앞서 만든 미리보기만 저장합니다. 이미지 저장 실패로 덱 공개를 취소하지 않습니다.
        let previewCount = 0;
        try {
          for (const preview of previews) {
            // 사용자별 / 덱별로 분리하여 경로 충돌 방지
            const previewPath = `${userId}/${deckId}/${preview.fileName}`;

            const { error: previewFileError } = await admin.storage
              .from("deck-previews")
              .upload(previewPath, preview.data, {
                contentType: preview.contentType,
                cacheControl: "3600",
                upsert: false,
              });

            if (previewFileError) {
              console.warn("덱 미리보기 파일 저장 실패:", previewFileError);
              continue;
            }

            const { error: previewRowError } = await admin
              .from("deck_preview_images")
              .insert({
                deck_id: deckId,
                storage_path: previewPath,
                display_order: preview.displayOrder,
              });

            if (previewRowError) {
              console.warn("덱 미리보기 정보 저장 실패:", previewRowError);
              // DB에 기록되지 않은 이미지는 저장소에 남기지 않습니다.
              const { error: cleanupError } = await admin.storage
                .from("deck-previews")
                .remove([previewPath]);
              if (cleanupError) {
                console.error("미리보기 파일 정리 실패:", cleanupError);
              }
              continue;
            }

            previewCount += 1;
          }
        } catch (previewError) {
          console.warn(
            "미리보기 저장을 생략합니다:",
            previewError instanceof Error ? previewError.message : previewError
          );
        }

        processingUpload = null;

        return reply({
          valid: true,
          published: true,
          deckId,
          format: validation.format,
          fileCount: validation.fileCount,
          previewCount,
          message: "덱 업로드 및 자동 공개가 완료되었습니다.",
        });
      } catch (publishError) {
        console.error("덱 자동 공개 실패:", publishError);
        let cleanupOk = true;

        // 오류가 발생하면 공개 상태부터 되돌리기
        if (deckId) {
          const { error: hideError } = await admin
            .from("decks")
            .update({ is_published: false })
            .eq("id", deckId);

          if (hideError) {
            cleanupOk = false;
            console.error("공개 상태 되돌리기 실패:", hideError);
          }
        }

        // 공개 저장소에 저장된 파일 정리
        if (publicUploaded) {
          const { error: removeError } = await admin.storage
            .from("apkg-files")
            .remove([publicPath]);

          if (removeError) {
            cleanupOk = false;
            console.error("공개 파일 정리 실패:", removeError);
          }
        }

        // 수동 검토가 가능한 상태로 복구
        const { data: restored, error: restoreError } = await admin
          .from("deck_uploads")
          .update({
            status: cleanupOk ? "format_checked" : "failed",
            published_deck_id: null,
          })
          .eq("id", uploadId)
          .eq("uploader_id", userId)
          .in("status", ["processing", "published"])
          .select("id")
          .maybeSingle();

        if (restoreError || !restored) {
          cleanupOk = false;
          console.error("업로드 상태 복구 실패:", restoreError);
        }

        if (deckId && restored) {
          const { error: deleteError } = await admin
            .from("decks")
            .delete()
            .eq("id", deckId);

          if (deleteError) {
            cleanupOk = false;
            console.error("덱 기록 정리 실패:", deleteError);
          }
        }

        processingUpload = null;

        if (!cleanupOk) {
          return fail(
            "자동 공개 처리 중 오류가 발생했습니다. 운영자 확인이 필요합니다.",
            503
          );
        }

        return reply({
          valid: true,
          published: false,
          format: validation.format,
          fileCount: validation.fileCount,
          message:
            "파일 검사를 통과했지만 자동 공개는 보류되었습니다. 관리자 확인이 필요합니다.",
        });
      }
    }

    // 자동 공개가 꺼진 환경에서는 형식 검사 후 공개를 보류합니다.
    const { data: checked, error: checkedError } = await admin
      .from("deck_uploads")
      .update({ status: "format_checked" })
      .eq("id", uploadId)
      .eq("uploader_id", userId)
      .eq("status", "processing")
      .select("id")
      .maybeSingle();

    if (checkedError || !checked) {
      return fail("파일 검사 완료 상태 기록에 실패했습니다.", 503);
    }

    processingUpload = null;

    return reply({
      valid: true,
      published: false,
      format: validation.format,
      fileCount: validation.fileCount,
      message:
        "파일 형식 검사를 통과했습니다. 공개 전 추가 검토가 필요합니다.",
    });
  } catch (error) {
    console.error("업로드 완료 처리 오류:", error);

    if (processingUpload) {
      try {
        const { error: recoveryError } = await getSupabaseAdmin()
          .from("deck_uploads")
          .update({ status: "failed" })
          .eq("id", processingUpload.id)
          .eq("uploader_id", processingUpload.userId)
          .eq("status", "processing");

        if (recoveryError) {
          console.error("업로드 상태 복구 실패:", recoveryError);
        }
      } catch (recoveryError) {
        console.error("업로드 복구 중 오류:", recoveryError);
      }
    }

    return fail("파일 처리 중 서버 오류가 발생했습니다.", 503);
  }
}
