import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "../../../../lib/supabaseAdmin";

function fail(message: string, status: number) {
  return NextResponse.json(
    { error: message },
    {
      status,
      headers: { "Cache-Control": "no-store" },
    }
  );
}

export async function GET(request: Request) {
  try {
    const adminUserId = process.env.ADMIN_USER_ID;

    if (!adminUserId) {
      return fail("관리자 설정이 완료되지 않았습니다.", 503);
    }

    const authorization = request.headers.get("authorization");

    if (!authorization?.startsWith("Bearer ")) {
      return fail("로그인이 필요합니다.", 401);
    }

    const token = authorization.slice(7).trim();

    if (!token || token.length > 8192) {
      return fail("인증 정보가 올바르지 않습니다.", 401);
    }

    const admin = getSupabaseAdmin();

    const { data: authData, error: authError } =
      await admin.auth.getUser(token);

    if (authError || !authData.user) {
      return fail("로그인 정보가 유효하지 않습니다.", 401);
    }

    if (authData.user.id !== adminUserId) {
      return fail("관리자만 접근할 수 있습니다.", 403);
    }

    // 최근 업로드 기록 조회
    const { data: uploads, error: queryError } = await admin
      .from("deck_uploads")
      .select(
        "id, uploader_id, title, description, category, status, published_deck_id, created_at"
      )
      .order("created_at", { ascending: false })
      .limit(50);

    if (queryError) {
      return fail("업로드 목록을 불러오지 못했습니다.", 500);
    }

    // 공개 처리된 덱의 ID 수집
    const deckIds = [
      ...new Set(
        (uploads ?? [])
          .map((upload) => upload.published_deck_id)
          .filter(
            (id): id is string =>
              typeof id === "string" && id.length > 0
          )
      ),
    ];

    const visibilityMap = new Map<string, boolean>();

    // 실제 decks 테이블에서 공개 여부 확인
    if (deckIds.length > 0) {
      const { data: decks, error: deckError } = await admin
        .from("decks")
        .select("id, is_published")
        .in("id", deckIds);

      if (deckError) {
        return fail("덱 공개 상태를 확인하지 못했습니다.", 500);
      }

      for (const deck of decks ?? []) {
        visibilityMap.set(deck.id, deck.is_published === true);
      }
    }

    // 각 업로드 기록에 실제 공개 여부 추가
    const resultUploads = (uploads ?? []).map((upload) => ({
      ...upload,
      is_published: upload.published_deck_id
        ? (visibilityMap.get(upload.published_deck_id) ?? null)
        : null,
    }));

    return NextResponse.json(
      { uploads: resultUploads },
      {
        headers: { "Cache-Control": "no-store" },
      }
    );
  } catch (error) {
    console.error("관리자 업로드 목록 오류:", error);
    return fail("서버 오류가 발생했습니다.", 500);
  }
}
