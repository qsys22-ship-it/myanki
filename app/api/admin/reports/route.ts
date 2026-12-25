import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "../../../../lib/supabaseAdmin";

// app/api/admin/reports/route.ts
// 신고 목록 조회와 처리 상태 변경은 관리자 본인만 수행할 수 있습니다.
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ALLOWED_STATUSES = new Set([
  "pending",
  "reviewing",
  "resolved",
  "dismissed",
]);

type AdminCheck =
  | { admin: ReturnType<typeof getSupabaseAdmin>; error: null }
  | { admin: null; error: NextResponse };

function reply(data: Record<string, unknown>, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

async function verifyAdmin(request: Request): Promise<AdminCheck> {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return { admin: null, error: reply({ error: "로그인이 필요합니다." }, 401) };
  }

  const token = authorization.slice(7).trim();
  if (!token || token.length > 8192) {
    return { admin: null, error: reply({ error: "인증 정보가 올바르지 않습니다." }, 401) };
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const adminUserId = process.env.ADMIN_USER_ID;

  if (!url || !anonKey || !adminUserId) {
    return { admin: null, error: reply({ error: "관리자 서버 설정을 확인해 주세요." }, 503) };
  }

  const authClient = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data, error } = await authClient.auth.getUser(token);
  if (error || !data.user) {
    return { admin: null, error: reply({ error: "로그인 정보가 만료되었습니다." }, 401) };
  }

  if (data.user.id !== adminUserId) {
    return { admin: null, error: reply({ error: "관리자만 접근할 수 있습니다." }, 403) };
  }

  return { admin: getSupabaseAdmin(), error: null };
}

export async function GET(request: Request) {
  try {
    const check = await verifyAdmin(request);
    if (check.error) return check.error;
    const admin = check.admin;

    const { data: reports, error: reportsError } = await admin
      .from("deck_reports")
      .select("id,deck_id,reason,details,status,created_at")
      .order("created_at", { ascending: false })
      .limit(100);

    if (reportsError) {
      console.error("관리자 신고 목록 조회 오류:", reportsError);
      return reply({ error: "신고 목록 조회에 실패했습니다." }, 503);
    }

    if (!reports?.length) return reply({ reports: [] });

    const deckIds = Array.from(new Set(reports.map((item) => item.deck_id)));

    const { data: decks, error: decksError } = await admin
      .from("decks")
      .select("id,title,is_published")
      .in("id", deckIds);

    if (decksError) {
      console.error("신고 덱 정보 조회 오류:", decksError);
      return reply({ error: "신고 덱 정보 조회에 실패했습니다." }, 503);
    }

    // 기존 '공개 중지' API는 업로드 ID를 사용합니다.
    const { data: uploads, error: uploadsError } = await admin
      .from("deck_uploads")
      .select("id,published_deck_id")
      .in("published_deck_id", deckIds);

    if (uploadsError) {
      console.error("신고 업로드 정보 조회 오류:", uploadsError);
      return reply({ error: "신고 업로드 정보 조회에 실패했습니다." }, 503);
    }

    const deckById = new Map((decks ?? []).map((deck) => [deck.id, deck]));
    const uploadByDeckId = new Map(
      (uploads ?? [])
        .filter((upload) => Boolean(upload.published_deck_id))
        .map((upload) => [upload.published_deck_id, upload.id])
    );

    return reply({
      reports: reports.map((report) => {
        const deck = deckById.get(report.deck_id);
        return {
          ...report,
          deck_title: deck?.title ?? "삭제되었거나 찾을 수 없는 덱",
          is_published: deck?.is_published ?? null,
          upload_id: uploadByDeckId.get(report.deck_id) ?? null,
        };
      }),
    });
  } catch (error) {
    console.error("신고 관리 조회 서버 오류:", error);
    return reply({ error: "서버에서 신고 목록을 불러오지 못했습니다." }, 503);
  }
}

// 신고 처리 상태만 변경합니다. 이 API는 덱 공개 상태를 직접 변경하지 않습니다.
export async function POST(request: Request) {
  try {
    const check = await verifyAdmin(request);
    if (check.error) return check.error;

    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      return reply({ error: "JSON 요청만 허용됩니다." }, 415);
    }

    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > 2048) {
      return reply({ error: "요청 크기가 너무 큽니다." }, 413);
    }

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return reply({ error: "잘못된 요청 형식입니다." }, 400);
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply({ error: "입력 정보를 확인해 주세요." }, 400);
    }

    const input = body as Record<string, unknown>;
    const reportId = input.reportId;
    const status = input.status;
    if (
      typeof reportId !== "string" ||
      !UUID_PATTERN.test(reportId) ||
      typeof status !== "string" ||
      !ALLOWED_STATUSES.has(status)
    ) {
      return reply({ error: "신고 ID 또는 처리 상태가 올바르지 않습니다." }, 400);
    }

    const { data: updated, error: updateError } = await check.admin
      .from("deck_reports")
      .update({ status })
      .eq("id", reportId)
      .select("id,status")
      .maybeSingle();

    if (updateError) {
      console.error("신고 처리 상태 변경 오류:", updateError);
      return reply({ error: "신고 처리 상태 변경에 실패했습니다." }, 503);
    }
    if (!updated) return reply({ error: "신고 내역을 찾지 못했습니다." }, 404);

    return reply({ success: true, report: updated });
  } catch (error) {
    console.error("신고 처리 서버 오류:", error);
    return reply({ error: "신고 처리 중 서버 오류가 발생했습니다." }, 503);
  }
}
