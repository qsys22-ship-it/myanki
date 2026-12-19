import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "../../../../lib/supabaseAdmin";

const MAX_FILE_SIZE = 50 * 1024 * 1024;
const DAILY_LIMIT = 10;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(message: string, status: number) {
  return NextResponse.json(
    { error: message },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(request: Request) {
  try {
    // 기존 업로드 잠금 정책 유지
    if (process.env.ENABLE_DECK_UPLOADS !== "true") {
      return fail("업로드 기능 준비 중입니다.", 503);
    }

    // 1. 회원 인증 정보 확인
    const authorization = request.headers.get("authorization");

    if (!authorization?.startsWith("Bearer ")) {
      return fail("로그인이 필요합니다.", 401);
    }

    const token = authorization.slice(7).trim();

    if (!token || token.length > 8192) {
      return fail("인증 정보가 올바르지 않습니다.", 401);
    }

    // 2. 요청 데이터 확인
    const contentLength = Number(
      request.headers.get("content-length") ?? 0
    );

    if (contentLength > 16384) {
      return fail("요청 크기가 너무 큽니다.", 413);
    }

    if (
      !request.headers
        .get("content-type")
        ?.toLowerCase()
        .startsWith("application/json")
    ) {
      return fail("JSON 요청만 허용됩니다.", 415);
    }

    const body: unknown = await request.json().catch(() => null);

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return fail("입력 정보를 확인해 주세요.", 400);
    }

    const input = body as Record<string, unknown>;

    const title =
      typeof input.title === "string" ? input.title.trim() : "";

    const description =
      typeof input.description === "string"
        ? input.description.trim()
        : "";

    const category =
      typeof input.category === "string"
        ? input.category.trim()
        : "";

    const fileName =
      typeof input.fileName === "string"
        ? input.fileName
        : "";

    const fileSize = input.fileSize;

    if (title.length < 2 || title.length > 100) {
      return fail("덱 제목은 2~100자로 입력해 주세요.", 400);
    }

    if (description.length > 2000) {
      return fail("덱 설명은 2000자 이하로 입력해 주세요.", 400);
    }

    if (category.length < 1 || category.length > 60) {
      return fail("카테고리를 확인해 주세요.", 400);
    }

    if (
      fileName.length > 150 ||
      !fileName.toLowerCase().endsWith(".apkg") ||
      typeof fileSize !== "number" ||
      !Number.isSafeInteger(fileSize) ||
      fileSize < 1 ||
      fileSize > MAX_FILE_SIZE
    ) {
      return fail(".apkg 파일은 최대 50MB까지 허용됩니다.", 400);
    }

    if (input.copyrightConfirmed !== true) {
      return fail("저작권 확인 동의가 필요합니다.", 400);
    }

    // 122단계: 하나의 업로드 작업에 고정된 요청 ID를 선택적으로 전달.
    // 기존 업로드 화면과의 호환성을 위해 값이 없는 요청도 허용합니다.
    const clientRequestId = input.clientRequestId;

    if (
      clientRequestId !== undefined &&
      (typeof clientRequestId !== "string" ||
        !UUID_PATTERN.test(clientRequestId))
    ) {
      return fail("업로드 요청 ID가 올바르지 않습니다.", 400);
    }

    // 3. Supabase를 통해 실제 로그인 회원인지 검증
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

    const { data, error: authError } =
      await authClient.auth.getUser(token);

    if (authError || !data.user) {
      return fail("로그인 정보가 유효하지 않습니다.", 401);
    }

    const userId = data.user.id;
    const admin = getSupabaseAdmin();

    let uploadId = "";
    let storagePath = "";
    let createdNew = false;

    // 4. 같은 회원 + 같은 요청 ID가 이미 있으면 기존 기록 재사용.
    // 중복 요청은 하루 업로드 횟수에 다시 포함하지 않습니다.
    if (typeof clientRequestId === "string") {
      const { data: existing, error: lookupError } = await admin
        .from("deck_uploads")
        .select("id, uploader_id, title, description, category, storage_path, status")
        .eq("uploader_id", userId)
        .eq("client_request_id", clientRequestId)
        .maybeSingle();

      if (lookupError) {
        return fail("업로드 중복 여부 확인에 실패했습니다.", 503);
      }

      if (existing) {
        if (
          existing.title !== title ||
          (existing.description ?? "") !== description ||
          existing.category !== category ||
          existing.storage_path !== `${userId}/${existing.id}.apkg`
        ) {
          return fail("같은 요청 ID에 다른 업로드 정보가 전달되었습니다.", 409);
        }

        if (existing.status !== "pending") {
          return fail("이미 처리되었거나 진행 중인 업로드 요청입니다.", 409);
        }

        uploadId = existing.id;
        storagePath = existing.storage_path;
      }
    }

    if (!uploadId) {
      // 5. 새로운 업로드 작업에 대해서만 24시간 횟수 제한 적용
      const oneDayAgo = new Date(
        Date.now() - 24 * 60 * 60 * 1000
      ).toISOString();

      const { count, error: countError } = await admin
        .from("deck_uploads")
        .select("id", { count: "exact", head: true })
        .eq("uploader_id", userId)
        .gte("created_at", oneDayAgo);

      if (countError) {
        return fail("업로드 제한 확인에 실패했습니다.", 503);
      }

      if ((count ?? 0) >= DAILY_LIMIT) {
        return fail("24시간 동안 최대 10회까지 준비할 수 있습니다.", 429);
      }

      // 6. 새 요청 ID를 데이터베이스의 UNIQUE 인덱스로 보호
      uploadId = crypto.randomUUID();
      storagePath = `${userId}/${uploadId}.apkg`;

      const { error: insertError } = await admin
        .from("deck_uploads")
        .insert({
          id: uploadId,
          uploader_id: userId,
          title,
          description,
          category,
          storage_path: storagePath,
          status: "pending",
          client_request_id:
            typeof clientRequestId === "string" ? clientRequestId : null,
        });

      if (insertError) {
        // 동시에 같은 요청이 들어왔다면 UNIQUE 제약에서 한쪽만 성공.
        // 실패한 쪽은 이미 생성된 업로드 기록을 찾아 재사용합니다.
        if (typeof clientRequestId !== "string" || insertError.code !== "23505") {
          return fail("업로드 기록 생성에 실패했습니다.", 503);
        }

        const { data: existing, error: lookupError } = await admin
          .from("deck_uploads")
          .select("id, title, description, category, storage_path, status")
          .eq("uploader_id", userId)
          .eq("client_request_id", clientRequestId)
          .maybeSingle();

        if (lookupError || !existing) {
          return fail("중복 업로드 기록을 확인하지 못했습니다.", 503);
        }

        if (
          existing.title !== title ||
          (existing.description ?? "") !== description ||
          existing.category !== category ||
          existing.storage_path !== `${userId}/${existing.id}.apkg`
        ) {
          return fail("같은 요청 ID에 다른 업로드 정보가 전달되었습니다.", 409);
        }

        if (existing.status !== "pending") {
          return fail("이미 처리되었거나 진행 중인 업로드 요청입니다.", 409);
        }

        uploadId = existing.id;
        storagePath = existing.storage_path;
      } else {
        createdNew = true;
      }
    }

    // 7. 비공개 저장소에만 사용할 업로드 토큰 발급
    const { data: signed, error: signedError } = await admin
      .storage
      .from("apkg-pending")
      .createSignedUploadUrl(storagePath);

    if (signedError || !signed) {
      // 새로 만든 기록만 실패 처리; 재시도 중인 기존 기록은 보존
      if (createdNew) {
        await admin
          .from("deck_uploads")
          .update({ status: "failed" })
          .eq("id", uploadId)
          .eq("status", "pending");
      }

      return fail("임시 업로드 권한 발급에 실패했습니다.", 503);
    }

    return NextResponse.json(
      {
        uploadId,
        path: signed.path,
        token: signed.token,
        bucket: "apkg-pending",
        status: "pending",
        message: "비공개 업로드 준비가 완료되었습니다.",
      },
      {
        status: createdNew ? 201 : 200,
        headers: { "Cache-Control": "no-store" },
      }
    );
  } catch {
    return fail("업로드 준비 중 서버 오류가 발생했습니다.", 503);
  }
}
