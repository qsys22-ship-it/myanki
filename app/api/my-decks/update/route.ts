import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "../../../../lib/supabaseAdmin";

// app/api/my-decks/update/route.ts
// 내 덱의 제목, 설명, 카테고리만 수정합니다.
// 인증/소유권을 서버에서 확인하며 공개 상태와 APKG 파일은 변경하지 않습니다.

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 12_000;
const CATEGORIES = new Set([
  "영어·외국어",
  "일본어·JLPT",
  "중국어",
  "기타어학",
  "공무원",
  "경찰·소방",
  "한국사",
  "기사·산업기사",
  "기능사·실무",
  "전문자격",
  "수능·내신",
  "초중등",
  "의학·간호",
  "대학 전공",
  "취업·IT",
  "교양·생활",
  "기타",
]);

function respond(payload: Record<string, unknown>, status = 200) {
  return NextResponse.json(payload, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function fail(message: string, status: number) {
  return respond({ success: false, error: message }, status);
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

    if (
      !request.headers
        .get("content-type")
        ?.toLowerCase()
        .startsWith("application/json")
    ) {
      return fail("JSON 요청만 허용됩니다.", 415);
    }

    const lengthHeader = request.headers.get("content-length");
    if (lengthHeader !== null) {
      const length = Number(lengthHeader);
      if (!Number.isSafeInteger(length) || length < 0 || length > MAX_BODY_BYTES) {
        return fail("요청 내용이 너무 큽니다.", 413);
      }
    }

    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
      return fail("요청 내용이 너무 큽니다.", 413);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return fail("요청 형식이 올바르지 않습니다.", 400);
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fail("수정할 덱 정보를 확인해 주세요.", 400);
    }

    const body = parsed as Record<string, unknown>;
    const { uploadId, title, description, category } = body;

    // 업로드 ID를 기준으로 조회하여 서로 다른 업로더의 덱을 수정하지 못하게 합니다.
    if (typeof uploadId !== "string" || !UUID_PATTERN.test(uploadId)) {
      return fail("업로드 ID가 올바르지 않습니다.", 400);
    }
    if (typeof title !== "string" || title.trim().length < 2 || title.trim().length > 100) {
      return fail("덱 제목은 2~100자로 입력해 주세요.", 400);
    }
    if (typeof description !== "string" || description.trim().length > 2000) {
      return fail("덱 설명은 2000자 이하로 입력해 주세요.", 400);
    }
    if (typeof category !== "string" || !CATEGORIES.has(category)) {
      return fail("카테고리를 다시 선택해 주세요.", 400);
    }

    const nextTitle = title.trim();
    const nextDescription = description.trim();

    const admin = getSupabaseAdmin();
    const { data: authData, error: authError } = await admin.auth.getUser(token);
    if (authError || !authData.user) {
      return fail("로그인이 만료되었습니다. 다시 로그인해 주세요.", 401);
    }
    const userId = authData.user.id;

    // 클라이언트가 전달한 덱 ID를 신뢰하지 않고 DB의 업로드 기록으로 연결합니다.
    const { data: upload, error: uploadError } = await admin
      .from("deck_uploads")
      .select("id,uploader_id,published_deck_id,status,title,description,category")
      .eq("id", uploadId)
      .eq("uploader_id", userId)
      .maybeSingle();

    if (uploadError) {
      console.error("내 덱 수정: 업로드 기록 조회 실패", uploadError);
      return fail("업로드 기록을 확인할 수 없습니다.", 503);
    }
    if (!upload) {
      return fail("본인이 올린 덱을 찾을 수 없습니다.", 404);
    }
    if (upload.status !== "published" || !upload.published_deck_id) {
      return fail("현재는 공개 완료된 덱만 수정할 수 있습니다.", 409);
    }

    const deckId = upload.published_deck_id;
    const { data: deck, error: deckError } = await admin
      .from("decks")
      .select("id,uploader_id,title,description,category")
      .eq("id", deckId)
      .eq("uploader_id", userId)
      .maybeSingle();

    if (deckError) {
      console.error("내 덱 수정: 공개 덱 조회 실패", deckError);
      return fail("덱 정보를 확인할 수 없습니다.", 503);
    }
    if (!deck) {
      return fail("수정할 덱이 없거나 수정 권한이 없습니다.", 403);
    }

    // 마이페이지는 deck_uploads, 덱 상세 페이지는 decks를 조회합니다.
    // 먼저 두 데이터의 현재 값을 보관해 일부 저장 실패 시 되돌리기를 시도합니다.
    const originalUpload = {
      title: upload.title,
      description: upload.description,
      category: upload.category,
    };

    const { data: savedUpload, error: uploadSaveError } = await admin
      .from("deck_uploads")
      .update({
        title: nextTitle,
        description: nextDescription,
        category,
      })
      .eq("id", uploadId)
      .eq("uploader_id", userId)
      .eq("status", "published")
      .eq("published_deck_id", deckId)
      .select("id")
      .maybeSingle();

    if (uploadSaveError || !savedUpload) {
      console.error("내 덱 수정: 업로드 기록 저장 실패", uploadSaveError);
      return fail("업로드 정보 저장에 실패했습니다.", 503);
    }

    const { data: savedDeck, error: deckSaveError } = await admin
      .from("decks")
      .update({
        title: nextTitle,
        description: nextDescription,
        category,
      })
      .eq("id", deckId)
      .eq("uploader_id", userId)
      .select("id,title,description,category")
      .maybeSingle();

    if (deckSaveError || !savedDeck) {
      console.error("내 덱 수정: 공개 덱 저장 실패", deckSaveError);
      const { data: restored, error: rollbackError } = await admin
        .from("deck_uploads")
        .update(originalUpload)
        .eq("id", uploadId)
        .eq("uploader_id", userId)
        .select("id")
        .maybeSingle();
      if (rollbackError || !restored) {
        console.error("내 덱 수정: 업로드 기록 복구 실패", rollbackError);
        return fail("일부 정보 저장에 실패했습니다. 관리자 확인이 필요합니다.", 503);
      }
      return fail("덱 수정에 실패했습니다. 다시 시도해 주세요.", 503);
    }

    return respond({
      success: true,
      deckId,
      uploadId,
      title: savedDeck.title,
      description: savedDeck.description,
      category: savedDeck.category,
      message: "덱 정보가 수정되었습니다.",
    });
  } catch (error) {
    console.error("내 덱 수정 API 오류", error);
    return fail("덱 수정 중 서버 오류가 발생했습니다.", 503);
  }
}
