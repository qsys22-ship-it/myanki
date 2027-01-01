import { NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { getSupabaseAdmin } from "../../../../lib/supabaseAdmin"

// app/api/admin/reports/route.ts · 150-2
// 기존 요청은 덱 신고만 반환합니다. 새 관리 화면은 queue와 status, page를 지정합니다.
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const statuses = new Set(["pending", "reviewing", "resolved", "dismissed"])
type Admin = ReturnType<typeof getSupabaseAdmin>
type Queue = "deck" | "community"
type Row = { id: string; deck_id?: string; status: string; created_at: string }
const table = (q: Queue) => (q === "deck" ? "deck_reports" : "community_reports")
const deckFields = "id,deck_id,reason,details,status,created_at"
const communityFields =
  "id,source_kind,source_id,parent_id,board,nickname,reason,title_snapshot,body_snapshot,details,status,created_at,updated_at"

function reply(value: Record<string, unknown>, status = 200) {
  return NextResponse.json(value, {
    status,
    headers: { "Cache-Control": "private, no-store", Vary: "Authorization" },
  })
}
const fail = (error: string, status = 503) => reply({ error }, status)
const unavailable = () => fail("신고 정보를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.")

async function authorize(request: Request): Promise<Admin | Response> {
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s,]+)$/i)?.[1]
  if (!token || token.length > 8192) return fail("로그인해 주세요.", 401)
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  const adminId = process.env.ADMIN_USER_ID?.trim()
  if (!url || !anon || !adminId || !uuid.test(adminId)) return fail("관리자 설정을 확인해 주세요.")
  const auth = createClient(url, anon, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  })
  const { data, error } = await auth.auth.getUser(token)
  if (error || !data.user) {
    if (error?.status === 429 || (error?.status ?? 0) >= 500) return unavailable()
    return fail("다시 로그인해 주세요.", 401)
  }
  if (data.user.id !== adminId.toLowerCase() || ("is_anonymous" in data.user && data.user.is_anonymous)) {
    return fail("관리자 계정으로만 확인할 수 있어요.", 403)
  }
  return getSupabaseAdmin()
}

async function addDetails(admin: Admin, rows: Row[]) {
  const ids = Array.from(new Set(rows.flatMap((r) => (r.deck_id ? [r.deck_id] : []))))
  if (!ids.length) return rows
  const [decks, uploads] = await Promise.all([
    admin.from("decks").select("id,title,is_published").in("id", ids),
    admin.from("deck_uploads").select("id,published_deck_id").in("published_deck_id", ids),
  ])
  if (decks.error || uploads.error) throw new Error("deck")
  return rows.map((row) => {
    const deck = decks.data?.find((d) => d.id === row.deck_id)
    return {
      ...row,
      deck_title: deck?.title ?? "삭제되었거나 찾을 수 없는 덱",
      is_published: deck?.is_published ?? null,
      upload_id: uploads.data?.find((u) => u.published_deck_id === row.deck_id)?.id ?? null,
    }
  })
}

async function pendingCount(admin: Admin, queue: Queue) {
  const { count, error } = await admin
    .from(table(queue))
    .select("id", { count: "exact", head: true })
    .eq("status", "pending")
  if (error) return null
  return count
}

export async function GET(request: Request) {
  try {
    const admin = await authorize(request)
    if (admin instanceof Response) return admin
    const params = new URL(request.url).searchParams
    const queue = params.get("queue") ?? "deck"
    const status = params.get("status") ?? "all"
    const rawPage = params.get("page") ?? "1"
    if (
      (queue !== "deck" && queue !== "community") ||
      (status !== "all" && !statuses.has(status)) ||
      !/^[1-9]\d{0,5}$/.test(rawPage)
    )
      return fail("조회 조건을 확인해 주세요.", 400)
    const legacy = !params.has("queue")
    const page = Number(rawPage)
    const limit = legacy ? 100 : 20
    const start = (page - 1) * limit
    let query = admin
      .from(table(queue))
      .select(queue === "deck" ? deckFields : communityFields, { count: "exact" })
    if (status !== "all") query = query.eq("status", status)
    const result = await query
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(start, start + limit - 1)
    if (result.error?.code === "PGRST103" && page > 1) return fail("마지막 페이지가 바뀌었어요.", 416)
    if (result.error || result.count === null || !result.data) return unavailable()
    const rows = result.data as unknown as Row[]
    const reports = queue === "deck" ? await addDetails(admin, rows) : rows
    if (legacy) return reply({ reports })
    const [deck, community] = await Promise.all([pendingCount(admin, "deck"), pendingCount(admin, "community")])
    return reply({ reports, queue, total: result.count, page, limit, pending: { deck, community } })
  } catch {
    return unavailable()
  }
}

async function input(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.body || Number(request.headers.get("content-length")) > 2048) return null
  const reader = request.body.getReader()
  const bytes = new Uint8Array(2048)
  let length = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.length + length > bytes.length) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      bytes.set(value, length)
      length += value.length
    }
    const obj = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)))
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
}

export async function POST(request: Request) {
  try {
    const admin = await authorize(request)
    if (admin instanceof Response) return admin
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return fail("JSON 요청만 가능해요.", 415)
    }
    const data = await input(request)
    if (
      !data ||
      Object.keys(data).some((k) => !["queue", "reportId", "status", "previous", "updatedAt"].includes(k))
    ) {
      return fail("신고 요청을 확인해 주세요.", 400)
    }
    const { queue = "deck", reportId, status, previous, updatedAt } = data
    if (
      (queue !== "community" && queue !== "deck") ||
      typeof reportId !== "string" ||
      !uuid.test(reportId) ||
      typeof status !== "string" ||
      !statuses.has(status) ||
      (previous !== undefined && (typeof previous !== "string" || !statuses.has(previous))) ||
      (queue === "community" &&
        (typeof previous !== "string" ||
          typeof updatedAt !== "string" ||
          !/^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)$/.test(updatedAt) ||
          !Number.isFinite(Date.parse(updatedAt))))
    ) {
      return fail("처리 상태와 신고 번호를 확인해 주세요.", 400)
    }
    let change = admin.from(table(queue)).update({ status }).eq("id", reportId)
    if (typeof previous === "string") change = change.eq("status", previous)
    if (queue === "community" && typeof updatedAt === "string") change = change.eq("updated_at", updatedAt)
    const { data: row, error } = await change.select("id,status").maybeSingle()
    if (error?.code === "23505") return fail("같은 대상에 처리 중인 신고가 있어요.", 409)
    if (error) return fail("신고 상태를 저장하지 못했어요.")
    if (!row) return fail("다른 화면에서 변경되었거나 사라진 신고예요. 새로고침해 주세요.", 409)
    return reply({ success: true, report: row })
  } catch {
    return fail("신고 상태를 저장하지 못했어요.")
  }
}
