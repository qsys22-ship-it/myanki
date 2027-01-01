import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "../../../lib/supabaseAdmin";

// app/api/deck-comments/route.ts · 152-5
// GET    ?deckId=...&page=1      최신 댓글부터 20개씩
// POST   ?deckId=...             JSON { "body": "댓글 내용" }
// PATCH  ?deckId=...&commentId=...  JSON { "body": "수정 내용" }
// DELETE ?deckId=...&commentId=...
// 조회는 비회원도 가능하며, 로그인 요청에는 Authorization 헤더를 사용합니다.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 20;
const MAX_BYTES = 8192;
const MAX_CHARS = 500;

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Row = {
  id: string;
  user_id: string;
  body: string;
  created_at: string;
  edited_at: string | null;
};

function reply(payload: Record<string, unknown>, status = 200) {
  return NextResponse.json(payload, {
    status,
    headers: { "Cache-Control": "private, no-store", Vary: "Authorization" },
  });
}

function fail(error: string, status: number) {
  return reply({ success: false, error }, status);
}

function memberClient(token: string) {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    }
  );
}

function readId(params: URLSearchParams, key: string) {
  const values = params.getAll(key);
  return values.length === 1 && UUID.test(values[0]) ? values[0].toLowerCase() : null;
}

// Content-Length가 없어도 실제로 읽는 바이트 수를 제한합니다.
async function readBody(request: Request) {
  const mime = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (mime !== "application/json") return fail("JSON 형식으로 댓글을 보내 주세요.", 415);
  const tooLarge = () => fail("댓글 요청이 너무 커요. 500자 이내로 입력해 주세요.", 413);
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return tooLarge();
  if (!request.body) return fail("댓글을 입력해 주세요.", 400);

  const reader = request.body.getReader();
  const buffer = new Uint8Array(MAX_BYTES);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return tooLarge();
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
    const input: unknown = JSON.parse(text);
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        !("body" in input) || typeof input.body !== "string" || Object.keys(input).length !== 1) {
      return fail("댓글 본문만 보내 주세요.", 400);
    }
    const body = input.body.replace(/\r\n?/g, "\n").trim();
    if (!body.replace(/[\s\u200B-\u200F\u2060\uFEFF]/g, "")) {
      return fail("댓글을 입력해 주세요.", 400);
    }
    if (body.includes("\u0000") || /[\uD800-\uDFFF]/u.test(body)) {
      return fail("입력한 문자 중 저장할 수 없는 문자가 있어요.", 400);
    }
    if (Array.from(body).length > MAX_CHARS) return fail("댓글은 500자까지 쓸 수 있어요.", 400);
    return body;
  } catch {
    return fail("댓글 내용을 다시 확인해 주세요.", 400);
  } finally {
    reader.releaseLock();
  }
}

async function listComments(deckId: string, viewerId: string | null, page: number): Promise<Response> {
  // 숨긴 댓글은 전체 개수와 페이지 범위를 계산하기 전에 제외합니다.
  const admin = getSupabaseAdmin();
  const start = (page - 1) * PAGE_SIZE;
  const { data, count, error } = await admin
    .from("deck_comments")
    .select("id,user_id,body,created_at,edited_at,decks!inner(id)", { count: "exact" })
    .eq("deck_id", deckId)
    .eq("is_hidden", false)
    .eq("decks.is_published", true)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(start, start + PAGE_SIZE - 1);

  // 마지막 페이지가 사라졌다면 현재 첫 페이지를 다시 읽습니다.
  if (page > 1 && (error?.code === "PGRST103" || (!error && data?.length === 0))) {
    return listComments(deckId, viewerId, 1);
  }
  if (error || !data || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    console.error("댓글 조회 실패", error?.code);
    return fail("댓글을 불러오지 못했어요.", 503);
  }
  const rows: Row[] = data;
  if (!rows.length) {
    // 댓글이 하나도 없는 공개 덱과 조회할 수 없는 덱을 구분합니다.
    const deck = await admin.from("decks").select("id")
      .eq("id", deckId).eq("is_published", true).maybeSingle();
    if (deck.error) return fail("덱 정보를 확인하지 못했어요.", 503);
    if (!deck.data) return fail("공개된 덱을 찾을 수 없어요.", 404);
  }

  // 프로필은 화면에 필요한 닉네임만 일괄 조회합니다.
  const names = new Map<string, string>();
  const ids = Array.from(new Set(rows.map((row) => row.user_id)));
  if (ids.length) {
    const profiles = await admin.from("profiles").select("id,nickname").in("id", ids);
    if (profiles.error) {
      console.warn("댓글 닉네임 조회 실패", profiles.error.code);
    } else {
      for (const profile of profiles.data ?? []) {
        const nickname = profile.nickname?.trim();
        if (nickname) names.set(profile.id, nickname);
      }
    }
  }

  return reply({
    success: true,
    deckId,
    signedIn: viewerId !== null,
    page,
    pageSize: PAGE_SIZE,
    total: count,
    hasMore: start + rows.length < count,
    comments: rows.map((row) => ({
      id: row.id,
      nickname: names.get(row.user_id) ?? "작성자 정보 없음",
      body: row.body,
      createdAt: row.created_at,
      editedAt: row.edited_at,
      isMine: viewerId !== null && viewerId === row.user_id,
    })),
  });
}

function writeResult(
  deckId: string,
  method: Method,
  result: { data: { id: string }[] | null; error: { code: string; message?: string } | null }
) {
  if (result.error) {
    const code = result.error.code;
    // 152-4에서 게시판과 덱 댓글에 함께 적용하는 작성 제한입니다.
    if (method === "POST" && code === "PT429") {
      switch (result.error.message) {
        case "작성 간격 제한":
          return fail("게시판과 덱을 통틀어 댓글은 10초에 한 번 등록할 수 있어요.", 429);
        case "일일 작성 제한":
          return fail("오늘 댓글 작성 한도(게시판·덱 합산 100개)에 도달했어요. 한국 시간 자정 이후에 다시 작성해 주세요.", 429);
        case "동일 내용 반복 등록 제한":
          return fail("직전에 쓴 댓글과 같은 내용을 연달아 등록할 수 없어요.", 429);
        default:
          return fail("댓글 작성이 제한됐어요. 잠시 후 다시 시도해 주세요.", 429);
      }
    }
    if (code === "23514") return fail("댓글은 1~500자로 입력해 주세요. 공백만 쓸 수는 없어요.", 400);
    if (code === "23503") return fail("공개된 덱을 찾을 수 없어요.", 404);
    if (code === "42501") return fail("이 덱에 댓글을 작성하거나 변경할 권한이 없어요.", 403);
    if (code === "PGRST301" || code === "PGRST303") return fail("다시 로그인해 주세요.", 401);
    console.error("댓글 저장 실패", method, code);
    return fail("댓글 처리를 완료하지 못했어요. 목록을 새로고침해 주세요.", 503);
  }
  const commentId = result.data?.[0]?.id;
  if (!commentId) {
    if (method === "POST") return fail("저장 여부를 확인하지 못했어요. 목록을 새로고침해 주세요.", 503);
    return fail("변경할 수 있는 댓글을 찾지 못했어요.", 404);
  }
  return reply({ success: true, deckId, commentId }, method === "POST" ? 201 : 200);
}

async function handle(request: Request, method: Method) {
  const params = new URL(request.url).searchParams;
  const authorization = request.headers.get("authorization");
  try {
    const deckId = readId(params, "deckId");
    if (!deckId) return fail("덱 ID가 올바르지 않아요.", 400);

    if ((method === "GET" || method === "POST") && params.has("commentId")) {
      return fail("댓글 ID를 확인해 주세요.", 400);
    }
    const pageText = params.get("page") ?? "1";
    if ((method !== "GET" && params.has("page")) ||
        params.getAll("page").length > 1 || !/^[1-9][0-9]{0,5}$/.test(pageText)) {
      return fail("페이지 번호가 올바르지 않아요.", 400);
    }
    const page = Number(pageText);
    if (method === "GET" && authorization === null) {
      return await listComments(deckId, null, page);
    }

    const token = authorization?.match(/^Bearer ([^\s,]+)$/i)?.[1];
    if (!token || token.length > 8192) return fail("로그인이 필요해요.", 401);
    const member = memberClient(token);
    const { data, error } = await member.auth.getUser(token);
    if (error || !data.user || ("is_anonymous" in data.user && data.user.is_anonymous)) {
      if (error?.status === 429 || (error?.status ?? 0) >= 500) {
        return fail("로그인 확인이 지연되고 있어요. 잠시 후 다시 시도해 주세요.", 503);
      }
      return fail("로그인 정보를 확인할 수 없어요. 다시 로그인해 주세요.", 401);
    }
    const userId = data.user.id;
    if (method === "GET") return await listComments(deckId, userId, page);

    // 작성자 권한으로만 저장합니다. 숨긴 댓글은 DB 정책과 아래 두 변경 요청에서 제외합니다.
    if (method === "POST") {
      const body = await readBody(request);
      if (typeof body !== "string") return body;
      const result = await member.from("deck_comments").insert({ deck_id: deckId, body }).select("id");
      return writeResult(deckId, method, result);
    }

    const commentId = readId(params, "commentId");
    if (!commentId) return fail("댓글 ID를 확인해 주세요.", 400);
    if (method === "DELETE") {
      const result = await member.from("deck_comments").delete()
        .eq("id", commentId).eq("deck_id", deckId).eq("user_id", userId).eq("is_hidden", false).select("id");
      return writeResult(deckId, method, result);
    }

    const body = await readBody(request);
    if (typeof body !== "string") return body;
    const result = await member.from("deck_comments").update({ body })
      .eq("id", commentId).eq("deck_id", deckId).eq("user_id", userId).eq("is_hidden", false).select("id");
    return writeResult(deckId, method, result);
  } catch {
    return fail("댓글 처리 중 오류가 발생했어요. 목록을 새로고침해 주세요.", 503);
  }
}

export async function GET(request: Request) {
  return handle(request, "GET");
}

export async function POST(request: Request) {
  return handle(request, "POST");
}

export async function PATCH(request: Request) {
  return handle(request, "PATCH");
}

export async function DELETE(request: Request) {
  return handle(request, "DELETE");
}
