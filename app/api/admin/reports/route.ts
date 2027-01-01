import { NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { getSupabaseAdmin } from "../../../../lib/supabaseAdmin"

// app/api/admin/reports/route.ts · 151-3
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

async function authorize(request: Request): Promise<{ admin: Admin; actorId: string } | Response> {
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
  return { admin: getSupabaseAdmin(), actorId: data.user.id }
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

type ContentKind = "board_post" | "board_comment" | "deck_comment"
type CommunityReport = Row & {
  source_kind: ContentKind | "deck"
  source_id: string
  parent_id: string
  board: "free" | "request" | null
  reason: string
  title_snapshot: string | null
  body_snapshot: string | null
}
type Item = {
  id: string
  is_hidden: boolean
  visibility_version: number
  body: string
  board?: string
  title?: string
  post_id?: string
  deck_id?: string
  board_posts?: { is_hidden: boolean } | null
  decks?: { is_published: boolean } | null
}

const sources = {
  board_post: ["board_posts", "id,board,title,body,is_hidden,visibility_version"],
  board_comment: ["board_comments", "id,post_id,body,is_hidden,visibility_version,board_posts(is_hidden)"],
  deck_comment: ["deck_comments", "id,deck_id,body,is_hidden,visibility_version,decks(is_published)"],
} as const

const validVersion = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2147483646

function validTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value))
  )
}

// 신고 목록 한 페이지에 필요한 원문만 종류별로 모아서 조회합니다.
// 현재 원문은 신고 당시 내용과 대조할 때만 쓰고 응답에 추가하지 않습니다.
async function readItems(admin: Admin, reports: CommunityReport[], kind: ContentKind) {
  const ids = [
    ...new Set(
      reports.filter((r) => r.source_kind === kind && r.reason !== "nickname").map((r) => r.source_id),
    ),
  ]
  if (ids.length === 0) return new Map<string, Item>()
  const [name, fields] = sources[kind]
  try {
    const { data, error } = await admin.from(name).select(fields).in("id", ids)
    if (error || !data) return null
    return new Map((data as unknown as Item[]).map((item) => [item.id, item]))
  } catch {
    // 특정 종류의 원문을 읽지 못해도 신고 기록과 나머지 종류는 표시합니다.
    return null
  }
}

function visibility(report: CommunityReport, items: Map<string, Item> | null) {
  const off = (state: "unsupported" | "unavailable" | "missing" | "changed") => ({
    state,
    version: null,
    action: null,
    parentVisible: null,
  })
  const kind = report.source_kind
  if (report.reason === "nickname" || kind === "deck") return off("unsupported")
  if (!items) return off("unavailable")
  const item = items.get(report.source_id)
  if (!item) return off("missing")
  if (!validVersion(item.visibility_version) || typeof item.is_hidden !== "boolean") return off("unavailable")
  if (
    item.body !== report.body_snapshot ||
    (kind === "board_post" &&
      (item.title !== report.title_snapshot ||
        item.board !== report.board ||
        item.id !== report.parent_id)) ||
    (kind === "board_comment" && item.post_id !== report.parent_id) ||
    (kind === "deck_comment" && item.deck_id !== report.parent_id)
  )
    return off("changed")

  // 댓글 자체의 숨김 여부와 상위 게시글 또는 덱의 공개 상태를 구분합니다.
  let parentVisible: boolean | null = null
  if (kind === "board_comment") {
    if (typeof item.board_posts?.is_hidden !== "boolean") return off("unavailable")
    parentVisible = !item.board_posts.is_hidden
  } else if (kind === "deck_comment") {
    if (typeof item.decks?.is_published !== "boolean") return off("unavailable")
    parentVisible = item.decks.is_published
  }
  const version = item.visibility_version
  const state = item.is_hidden ? "hidden" : parentVisible === false ? "parent_hidden" : "visible"
  const action = item.is_hidden
    ? version > 0
      ? "restore"
      : null
    : report.status === "dismissed"
      ? null
      : "hide"
  return { state, version, action, parentVisible }
}

async function communityDetails(admin: Admin, reports: CommunityReport[]) {
  const [board_post, board_comment, deck_comment] = await Promise.all([
    readItems(admin, reports, "board_post"),
    readItems(admin, reports, "board_comment"),
    readItems(admin, reports, "deck_comment"),
  ])
  const groups = { board_post, board_comment, deck_comment, deck: null }
  return reports.map((r) => ({ ...r, visibility: visibility(r, groups[r.source_kind]) }))
}

// 신고 상태 변경과 원문 숨김·복구는 서로 독립적입니다.
// DB에서 신고 번호로 원문을 찾고 처리 직전의 상태와 버전을 다시 검사합니다.
async function changeVisibility(admin: Admin, actorId: string, data: Record<string, unknown>) {
  const { queue, action, reportId, version, updatedAt } = data
  if (
    Object.keys(data).some((k) => !["queue", "action", "reportId", "version", "updatedAt"].includes(k)) ||
    queue !== "community" ||
    (action !== "hide" && action !== "restore") ||
    typeof reportId !== "string" ||
    !uuid.test(reportId) ||
    !validVersion(version) ||
    !validTime(updatedAt)
  )
    return fail("신고 번호와 원문 상태를 확인해 주세요.", 400)

  const uncertain = () => fail("변경 결과를 확인하지 못했어요. 새로고침해서 원문 상태를 확인해 주세요.")
  try {
    // DB의 마이크로초 단위를 보존하기 위해 updatedAt을 원래 문자열 그대로 전달합니다.
    const { data: result, error } = await admin.rpc("myanki_set_report_visibility", {
      p_report_id: reportId,
      p_hidden: action === "hide",
      p_expected_version: version,
      p_report_updated_at: updatedAt,
      p_actor_id: actorId,
    })
    if (error) return uncertain()
    switch (result) {
      case "invalid":
        return fail("신고 번호와 원문 상태를 확인해 주세요.", 400)
      case "not_found":
        return fail("신고 또는 원문을 찾을 수 없어요.", 404)
      case "unsupported":
        return fail("게시글과 댓글의 내용 신고에만 사용할 수 있어요.", 400)
      case "dismissed":
        return fail("기각한 신고로는 원문을 숨길 수 없어요. 먼저 신고 상태를 확인해 주세요.", 409)
      case "conflict":
        return fail("신고나 원문이 바뀌었거나 이미 처리됐어요. 새로고침해서 확인해 주세요.", 409)
    }
    if (result !== (action === "hide" ? "hidden" : "restored")) return uncertain()
    return reply({ success: true, reportId, result, version: version + 1 })
  } catch {
    return uncertain()
  }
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
    const auth = await authorize(request)
    if (auth instanceof Response) return auth
    const { admin } = auth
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
    if (legacy) return reply({ reports: await addDetails(admin, rows) })
    const [reports, deck, community] = await Promise.all([
      queue === "deck" ? addDetails(admin, rows) : communityDetails(admin, rows as CommunityReport[]),
      pendingCount(admin, "deck"),
      pendingCount(admin, "community"),
    ])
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
    const auth = await authorize(request)
    if (auth instanceof Response) return auth
    const { admin } = auth
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return fail("JSON 요청만 가능해요.", 415)
    }
    const data = await input(request)
    if (!data) return fail("신고 요청을 확인해 주세요.", 400)
    if ("action" in data) return await changeVisibility(admin, auth.actorId, data)
    if (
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
