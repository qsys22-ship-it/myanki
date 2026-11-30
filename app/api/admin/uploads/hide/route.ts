import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "../../../../../lib/supabaseAdmin";

export const runtime = "nodejs";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(message: string, status: number) {
  return NextResponse.json(
    { error: message },
    {
      status,
      headers: { "Cache-Control": "no-store" },
    }
  );
}

export async function POST(request: Request) {
  try {
    const adminUserId = process.env.ADMIN_USER_ID;

    if (!adminUserId) {
      return fail("관리자 설정이 없습니다.", 503);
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

    if (authError || authData.user?.id !== adminUserId) {
      return fail("관리자 권한이 없습니다.", 403);
    }

    if (
      !request.headers
        .get("content-type")
        ?.toLowerCase()
        .startsWith("application/json")
    ) {
      return fail("JSON 요청만 허용됩니다.", 415);
    }

    const raw = await request.text();

    if (Buffer.byteLength(raw, "utf8") > 2048) {
      return fail("요청 크기가 너무 큽니다.", 413);
    }

    let body: unknown;

    try {
      body = JSON.parse(raw);
    } catch {
      return fail("요청 형식이 올바르지 않습니다.", 400);
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return fail("요청 내용이 올바르지 않습니다.", 400);
    }

    const uploadId = (body as Record<string, unknown>).uploadId;

    if (
      typeof uploadId !== "string" ||
      !UUID_PATTERN.test(uploadId)
    ) {
      return fail("업로드 ID가 올바르지 않습니다.", 400);
    }

    const { data: upload, error: uploadError } = await admin
      .from("deck_uploads")
      .select(
        "id, uploader_id, storage_path, status, published_deck_id"
      )
      .eq("id", uploadId)
      .maybeSingle();

    if (uploadError) {
      return fail("업로드 기록 조회에 실패했습니다.", 500);
    }

    if (
      !upload ||
      upload.status !== "published" ||
      !upload.published_deck_id
    ) {
      return fail("공개된 덱을 찾을 수 없습니다.", 409);
    }

    const publicPath = `${upload.uploader_id}/${upload.id}.apkg`;

    if (upload.storage_path !== publicPath) {
      return fail("파일 저장 경로가 일치하지 않습니다.", 409);
    }

    const { data: deck, error: deckError } = await admin
      .from("decks")
      .select("id, uploader_id, is_published")
      .eq("id", upload.published_deck_id)
      .maybeSingle();

    if (
      deckError ||
      !deck ||
      deck.uploader_id !== upload.uploader_id
    ) {
      return fail("공개 덱 연결 정보를 확인할 수 없습니다.", 409);
    }

    // 먼저 사이트에서 덱을 비공개 처리
    if (deck.is_published) {
      const { data: hidden, error: hideError } = await admin
        .from("decks")
        .update({ is_published: false })
        .eq("id", deck.id)
        .eq("is_published", true)
        .select("id")
        .maybeSingle();

      if (hideError || !hidden) {
        return fail("덱 비공개 처리에 실패했습니다.", 500);
      }
    }

    // 이전 공개 URL을 통한 다운로드도 차단하도록 파일 제거
    const { error: removeError } = await admin.storage
      .from("apkg-files")
      .remove([publicPath]);

    if (removeError) {
      console.error("공개 파일 제거 실패:", removeError);

      return fail(
        "덱은 비공개 처리되었지만 공개 파일 제거에 실패했습니다. 다시 시도해 주세요.",
        500
      );
    }

    return NextResponse.json(
      {
        success: true,
        message: "덱 공개가 중지되었습니다.",
      },
      {
        headers: { "Cache-Control": "no-store" },
      }
    );
  } catch (error) {
    console.error("덱 공개 중지 API 오류:", error);
    return fail("서버 오류가 발생했습니다.", 500);
  }
}
