import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "../../../lib/supabaseAdmin";

// app/api/deck-likes/route.ts
// 상세 페이지는 GET / POST / DELETE 모두 ?deckId=덱ID 로 요청합니다.
// 목록은 GET ?ids=덱ID,덱ID 로 공개 덱의 합계만 조회합니다.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BATCH = 50;

function reply(payload: Record<string, unknown>, status = 200) {
  return NextResponse.json(payload, {
    status,
    headers: { "Cache-Control": "private, no-store", Vary: "Authorization" },
  });
}

function fail(error: string, status: number) {
  return reply({ success: false, error }, status);
}

// 관리자 권한은 공개 덱 합계 조회에만 사용합니다.
async function readCounts(ids: string[]) {
  const { data, error } = await getSupabaseAdmin().rpc("myanki_deck_like_counts", {
    p_deck_ids: ids,
  });
  if (error || !Array.isArray(data)) {
    console.error("덱 좋아요 집계 실패", error?.code);
    throw new Error("count_failed");
  }

  const counts: Record<string, number> = {};
  for (const row of data) {
    const value = row?.like_count;
    const count = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    if (!ids.includes(row?.deck_id) || !Number.isSafeInteger(count) || count < 0) {
      throw new Error("invalid_count");
    }
    counts[row.deck_id] = count;
  }
  return counts;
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

async function handle(request: Request, action: "read" | "like" | "unlike") {
  const params = new URL(request.url).searchParams;
  const authorization = request.headers.get("authorization");

  try {
    if (params.has("ids")) {
      if (action !== "read" || params.has("deckId") || params.getAll("ids").length !== 1) {
        return fail("한 번에 한 덱만 변경할 수 있어요. 조회할 때는 ID 형식을 확인해 주세요.", 400);
      }
      const ids = (params.get("ids") ?? "").toLowerCase().split(",");
      if (ids.length > MAX_BATCH || ids.some((id) => !UUID.test(id))) {
        return fail("올바른 덱 ID를 1~50개 보내 주세요.", 400);
      }
      const counts = await readCounts(Array.from(new Set(ids)));
      return reply({ success: true, counts });
    }

    const deckId = (params.get("deckId") ?? "").toLowerCase();
    if (params.getAll("deckId").length !== 1 || !UUID.test(deckId)) {
      return fail("덱 ID가 올바르지 않아요.", 400);
    }
    const notFound = () => fail("공개된 덱을 찾을 수 없어요.", 404);

    if (action === "read" && authorization === null) {
      const likeCount = (await readCounts([deckId]))[deckId];
      if (likeCount === undefined) return notFound();
      return reply({ success: true, deckId, likeCount, liked: null });
    }

    const token = authorization?.match(/^Bearer ([^\s,]+)$/i)?.[1];
    if (!token || token.length > 8192) return fail("로그인이 필요해요.", 401);

    // 요청마다 로그인한 회원의 권한으로 접근합니다. 회원 ID는 입력받지 않습니다.
    const member = memberClient(token);
    const { data, error: authError } = await member.auth.getUser(token);
    if (authError || !data.user) {
      if (authError?.status === 429 || (authError?.status ?? 0) >= 500) {
        return fail("로그인 확인이 지연되고 있어요. 잠시 후 다시 시도해 주세요.", 503);
      }
      return fail("로그인 정보를 확인할 수 없어요. 다시 로그인해 주세요.", 401);
    }
    const userId = data.user.id;

    if (action === "read") {
      const [counts, mine] = await Promise.all([
        readCounts([deckId]),
        member.from("deck_likes").select("deck_id")
          .eq("deck_id", deckId).eq("user_id", userId).maybeSingle(),
      ]);
      if (counts[deckId] === undefined) return notFound();
      if (mine.error) return fail("내 좋아요 상태를 확인하지 못했어요.", 503);
      return reply({ success: true, deckId, likeCount: counts[deckId], liked: Boolean(mine.data) });
    }

    const { data: deck, error: deckError } = await member.from("decks")
      .select("id").eq("id", deckId).eq("is_published", true).maybeSingle();
    if (deckError) return fail("덱 정보를 확인하지 못했어요.", 503);
    if (!deck) return notFound();

    // 147-2의 기본값이 회원 ID와 시각을 채웁니다. 중복 등록과 반복 취소는 그대로 둡니다.
    const liked = action === "like";
    const { error } = liked
      ? await member.from("deck_likes").insert({ deck_id: deckId })
      : await member.from("deck_likes").delete().eq("deck_id", deckId).eq("user_id", userId);

    if (error && !(liked && error.code === "23505")) {
      if (error.code === "23503") return notFound();
      if (error.code === "42501") return fail("이 덱의 좋아요를 변경할 권한이 없어요.", 403);
      console.error("덱 좋아요 변경 실패", error.code);
      return fail("좋아요를 변경하지 못했어요. 잠시 후 다시 시도해 주세요.", 503);
    }

    // 저장 뒤 집계만 실패하면 0으로 표시하지 않고 화면에 재조회를 요청합니다.
    const counts = await readCounts([deckId]).catch(() => null);
    const likeCount = counts?.[deckId] ?? null;
    return reply({ success: true, deckId, liked, likeCount, refreshRequired: likeCount === null });
  } catch {
    return fail("좋아요 처리 중 오류가 발생했어요. 잠시 후 다시 시도해 주세요.", 503);
  }
}

export async function GET(request: Request) {
  return handle(request, "read");
}

export async function POST(request: Request) {
  return handle(request, "like");
}

export async function DELETE(request: Request) {
  return handle(request, "unlike");
}
