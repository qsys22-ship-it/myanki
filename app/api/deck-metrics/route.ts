import { createHmac, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "../../../lib/supabaseAdmin";

// app/api/deck-metrics/route.ts
// 공개 덱 상세 화면에서만 POST합니다. 조회·다운로드 요청은 별도로 집계합니다.
// 요청 본문 없이 x-deck-id, x-deck-event, x-deck-visit 헤더를 사용합니다.
// x-deck-visit은 같은 브라우저에서 재사용하는 임시 UUID이며 회원 ID가 아닙니다.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WINDOW_MS = { view: 30 * 60_000, download: 60_000 } as const;
const MAX_RECENT = 20_000;
const MAX_NETWORKS = 5_000;

// 중복 방지는 현재 서버 프로세스에만 적용됩니다. 새 배포 시 이 기록은 사라집니다.
const recent = new Map<string, number>();
const limits = new Map<string, { until: number; hits: number }>();
let nextSweep = 0;
let salt: string | undefined;

function reply(payload: Record<string, unknown>, status = 200) {
  return NextResponse.json(payload, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function fail(error: string, status: number) {
  return reply({ success: false, error }, status);
}

function isLocalRequest(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = request.headers.get("origin")?.toLowerCase();
  const host = (request.headers.get("x-forwarded-host") || request.headers.get("host"))
    ?.split(",")[0].trim().toLowerCase();
  if (!host || !origin) return false;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  return origin === `https://${host}` || (local && origin === `http://${host}`);
}

function sweep(now: number) {
  if (now < nextSweep) return;
  nextSweep = now + 60_000;
  recent.forEach((until, key) => {
    if (until <= now) recent.delete(key);
  });
  limits.forEach((entry, key) => {
    if (entry.until <= now) limits.delete(key);
  });
}

// Railway의 원격 주소는 과도한 요청을 제한하는 데만 사용합니다.
// 원본 주소를 저장하거나 로그에 남기지 않습니다.
function allowRequest(request: Request, now: number) {
  const address = request.headers.get("x-real-ip")?.trim();
  if (!address) return true;
  if (!salt) salt = randomBytes(32).toString("hex");
  const key = createHmac("sha256", salt).update(address).digest("hex");
  const entry = limits.get(key);
  if (entry && entry.until > now) {
    if (entry.hits >= 120) return false;
    entry.hits += 1;
    return true;
  }
  if (limits.size >= MAX_NETWORKS && !entry) return false;
  limits.set(key, { until: now + 60_000, hits: 1 });
  return true;
}

export async function POST(request: Request) {
  if (!isLocalRequest(request)) return fail("사이트에서 다시 시도해 주세요.", 403);

  const deckId = request.headers.get("x-deck-id")?.trim().toLowerCase() ?? "";
  const event = request.headers.get("x-deck-event")?.trim() ?? "";
  const visit = request.headers.get("x-deck-visit")?.trim().toLowerCase() ?? "";
  if (!UUID.test(deckId) || !UUID.test(visit) || (event !== "view" && event !== "download")) {
    return fail("집계 요청 형식을 확인해 주세요.", 400);
  }

  const now = Date.now();
  sweep(now);
  const key = `${deckId}:${event}:${visit}`;
  if ((recent.get(key) ?? 0) > now) {
    return reply({ success: true, counted: false, event });
  }
  if (!allowRequest(request, now) || (recent.size >= MAX_RECENT && !recent.has(key))) {
    return fail("집계 요청이 많아요. 잠시 후 다시 시도해 주세요.", 429);
  }

  // DB 응답을 기다리는 사이 들어오는 더블 클릭도 먼저 걸러냅니다.
  const until = now + WINDOW_MS[event];
  recent.set(key, until);
  let recorded = false;
  try {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin.rpc("myanki_record_deck_metric", {
      p_deck_id: deckId,
      p_event: event,
    }).abortSignal(AbortSignal.timeout(8000));

    if (error) {
      console.error("덱 집계 실패", error.code);
      return fail("집계 정보를 저장하지 못했어요.", 503);
    }
    if (data === null) return fail("집계할 수 있는 공개 덱을 찾지 못했어요.", 404);

    const count = typeof data === "string" && /^\d+$/.test(data) ? Number(data) : data;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) {
      return fail("집계 결과를 확인하지 못했어요.", 503);
    }
    recorded = true;
    return reply({ success: true, counted: true, event, count });
  } catch {
    return fail("집계 서버와 연결하지 못했어요.", 503);
  } finally {
    if (!recorded && recent.get(key) === until) recent.delete(key);
  }
}
