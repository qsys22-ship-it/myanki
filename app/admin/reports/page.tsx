"use client"

import Link from "next/link"
import { useCallback, useEffect, useRef, useState } from "react"
import { createClient } from "@supabase/supabase-js"

// app/admin/reports/page.tsx · 151-4
const queues = { deck: "덱 신고", community: "게시글·댓글·닉네임" }
const states = { pending: "접수 대기", reviewing: "확인 중", resolved: "처리 완료", dismissed: "기각" }
const reasons: Record<string, string> = {
  spam: "광고·도배",
  abuse: "욕설·괴롭힘",
  privacy: "개인정보 노출",
  nickname: "부적절한 닉네임",
  copyright: "저작권 침해 의심",
  malware: "악성 파일 의심",
  inappropriate: "부적절한 콘텐츠",
  other: "기타",
}
const sourceNames = { deck: "덱", deck_comment: "덱 댓글", board_post: "게시글", board_comment: "게시판 댓글" }
type Queue = keyof typeof queues
type Status = keyof typeof states
type Filter = Status | "all"
const visibilityLabels = {
  visible: "공개 중", hidden: "숨김 상태", parent_hidden: "상위 게시글 또는 덱 비공개",
  unsupported: "숨김·복구 대상 아님", unavailable: "공개 상태 확인 불가",
  missing: "원문 없음", changed: "신고 이후 원문 변경",
} as const
type Visibility = {
  state: keyof typeof visibilityLabels
  version: number | null
  action: "hide" | "restore" | null
  parentVisible: boolean | null
}
type Report = {
  visibility?: Visibility
  id: string
  status: Status
  reason: string
  details: string | null
  created_at: string
  deck_id?: string
  deck_title?: string
  upload_id?: string | null
  is_published?: boolean | null
  source_kind?: keyof typeof sourceNames
  source_id?: string
  nickname?: string | null
  parent_id?: string
  board?: "free" | "request" | null
  updated_at?: string
  title_snapshot?: string | null
  body_snapshot?: string | null
}
type Result = {
  reports: Report[]
  page: number
  total: number
  limit: number
  queue: Queue
  pending: Record<Queue, number | null>
}
const labels: Record<Filter, string> = { ...states, all: "전체" }
const pill = "rounded-lg border px-3 py-2 text-sm font-medium transition-colors disabled:opacity-50 "
const quiet = pill + "border-gray-200 bg-white text-gray-700 hover:bg-blue-50"
const primary = pill + "border-blue-600 bg-blue-600 text-white hover:bg-blue-700"
const warning = pill + "border-red-200 bg-white text-red-700 hover:bg-red-50"
const date = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "medium", timeStyle: "short" })
const create = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { autoRefreshToken: false, detectSessionInUrl: false },
  })
let client: ReturnType<typeof create> | undefined
function auth() {
  client ??= create()
  return client.auth
}

async function call(url: string, signal?: AbortSignal, payload?: Record<string, unknown>) {
  const { data, error } = await auth().getSession()
  if (error || !data.session) throw new Error("관리자 계정으로 로그인해 주세요.")
  const res = await fetch(url, {
    method: payload ? "POST" : "GET",
    cache: "no-store",
    signal,
    mode: "same-origin",
    headers: {
      Authorization: "Bearer " + data.session.access_token,
      ...(payload ? { "Content-Type": "application/json" } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
  })
  const result = await res.json()
  if (res.status === 416 && !payload) return null
  if (!res.ok || (payload && !result?.success)) throw new Error(result?.error || "요청을 처리할 수 없어요.")
  return result
}

function Original({ report: r, community }: { report: Report; community: boolean }) {
  if (!community)
    return (
      <>
        <h2 className="mt-3 text-lg font-bold">{r.deck_title}</h2>
        <p className="mt-2 text-sm text-gray-600">
          {r.is_published === true ? "공개 중" : r.is_published === false ? "비공개" : "공개 상태 확인 필요"}
        </p>
        {r.is_published && r.deck_id && (
          <Link
            href={"/decks/" + r.deck_id}
            prefetch={false}
            className="text-sm font-semibold text-blue-700 underline"
          >
            덱 확인하기
          </Link>
        )}
        {r.is_published && !r.upload_id && (
          <p className="text-xs text-amber-700">업로드 기록을 찾을 수 없어요. 업로드 관리에서 확인해 주세요.</p>
        )}
      </>
    )
  const context = r.board === "request" ? "자료 요청게시판" : r.board === "free" ? "자유게시판" : "덱 상세"
  const href = r.board ? "/boards?board=" + r.board + "&postId=" + r.parent_id : "/decks/" + r.parent_id
  return (
    <>
      <p className="mt-3 text-sm text-gray-600">
        {context} · {r.source_kind && sourceNames[r.source_kind]}
      </p>
      <h2 className="mt-1 text-lg font-bold">
        {r.reason === "nickname" ? "신고 당시 닉네임" : "신고 당시 작성자"} ·{" "}
        <bdi>{r.nickname || "작성자 정보 없음"}</bdi>
      </h2>
      {(r.title_snapshot || r.body_snapshot) && (
        <div className="mt-3 rounded-lg border border-gray-200 px-4 py-3">
          <p className="text-xs font-medium text-gray-500">신고 당시 내용</p>
          {r.title_snapshot && <h3 className="mt-2 font-semibold">{r.title_snapshot}</h3>}
          {r.body_snapshot && (
            <p className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap text-sm leading-6">
              {r.body_snapshot}
            </p>
          )}
        </div>
      )}
      <p className="mt-2 text-xs text-gray-500">
        원문이 수정되거나 삭제됐을 수 있어요. 신고 당시 기록과 함께 확인해 주세요.
      </p>
      <p className="mt-2 text-sm font-semibold text-gray-700">
        원문 상태: {r.visibility ? visibilityLabels[r.visibility.state] ?? "확인 불가" : "확인 불가"}
      </p>
      {r.visibility?.state === "changed" && <p className="text-xs text-amber-700">신고 당시와 원문이 달라 숨김·복구할 수 없어요.</p>}
      {r.visibility?.state === "hidden" && r.visibility.parentVisible === false && <p className="text-xs text-gray-500">댓글을 복구해도 상위 콘텐츠가 비공개이면 표시되지 않아요.</p>}
      <p className="mt-1 text-xs text-gray-500">대상 번호 {r.source_id}</p>
      {r.parent_id && (
        <Link
          href={href}
          prefetch={false}
          className="mt-2 inline-block text-sm font-semibold text-blue-700 underline"
        >
          {r.board ? "게시글 열기" : "덱 열기"}
        </Link>
      )}
    </>
  )
}

export default function AdminReportsPage() {
  const [queue, setQueue] = useState<Queue>("deck")
  const [status, setStatus] = useState<Filter>("pending")
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<Result | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const sessionRevision = useRef(0)
  const refresh = useCallback(() => {
    setResult(null)
    setError("")
    setRevision((n) => n + 1)
  }, [])
  useEffect(() => {
    let lastUser: string | null | undefined
    const { data } = auth().onAuthStateChange((event, session) => {
      const user = session?.user.id ?? null
      if (event === "SIGNED_OUT" || (lastUser !== undefined && lastUser !== user)) {
        sessionRevision.current++
        setNotice("")
        refresh()
      }
      lastUser = user
    })
    const restore = (e: PageTransitionEvent) => {
      if (e.persisted) refresh()
    }
    window.addEventListener("pageshow", restore)
    return () => {
      data.subscription.unsubscribe()
      window.removeEventListener("pageshow", restore)
    }
  }, [refresh])
  useEffect(() => {
    const controller = new AbortController()
    const version = sessionRevision.current
    const run = async () => {
      try {
        const r: Result | null = await call(
          "/api/admin/reports?queue=" + queue + "&status=" + status + "&page=" + page,
          controller.signal,
        )
        if (controller.signal.aborted || version !== sessionRevision.current) return
        if (page > 1 && (!r || r.reports?.length === 0)) {
          setPage(1)
          return
        }
        if (!r || r.queue !== queue || !Array.isArray(r.reports))
          throw new Error("신고 관리 API 배포를 확인해 주세요.")
        setResult(r)
      } catch (err) {
        if (!controller.signal.aborted && version === sessionRevision.current) {
          setError(err instanceof Error ? err.message : "목록을 열 수 없어요.")
        }
      }
    }
    void run()
    return () => controller.abort()
  }, [queue, status, page, revision])

  async function act(row: Report, next: Status | "hide") {
    if (lock.current) return
    const hide = next === "hide"
    if (
      hide &&
      (queue !== "deck" ||
        !row.upload_id ||
        !row.is_published ||
        !window.confirm("‘" + row.deck_title + "’ 덱의 공개를 중지할까요?"))
    )
      return
    if (next === "dismissed" && !window.confirm("이 신고를 기각할까요?")) return
    lock.current = true
    setBusy(true)
    setNotice("")
    setError("")
    const version = sessionRevision.current
    try {
      if (hide) {
        await call("/api/admin/uploads/hide", undefined, { uploadId: row.upload_id })
      } else {
        await call("/api/admin/reports", undefined, {
          queue,
          reportId: row.id,
          status: next,
          previous: row.status,
          ...(queue === "community" ? { updatedAt: row.updated_at } : {}),
        })
      }
      if (sessionRevision.current === version) {
        setNotice(
          hide
            ? "덱 공개 중지를 요청했어요. 다운로드 차단도 확인해 주세요."
            : "신고 상태를 변경했어요. 현재 상태는 ‘" + states[next] + "’예요.",
        )
        refresh()
      }
    } catch (err) {
      if (sessionRevision.current === version)
        setError(err instanceof Error ? err.message : "처리 중 오류가 발생했어요.")
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  async function moderate(row: Report, action: "hide" | "restore") {
    const v = row.visibility
    if (lock.current || queue !== "community" || !v || v.action !== action ||
        typeof v.version !== "number" || !Number.isSafeInteger(v.version) || !row.updated_at) return
    if (!window.confirm(action === "hide" ? "신고된 원문을 숨길까요? 신고 처리 상태는 유지돼요." : "숨긴 원문을 복구할까요? 상위 콘텐츠가 비공개이면 표시되지 않을 수 있어요.")) return
    lock.current = true
    setBusy(true)
    setNotice("")
    setError("")
    const session = sessionRevision.current
    try {
      await call("/api/admin/reports", undefined, {
        queue: "community", action, reportId: row.id, version: v.version, updatedAt: row.updated_at,
      })
      if (sessionRevision.current === session) {
        setNotice(action === "hide" ? "원문을 숨겼어요." : "원문의 숨김을 해제했어요.")
        refresh()
      }
    } catch (err) {
      if (sessionRevision.current === session) {
        setResult(null)
        setError(err instanceof Error ? err.message : "처리 중 오류가 발생했어요. 새로고침해 주세요.")
      }
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const pages = result ? Math.ceil(result.total / result.limit) : 1
  return (
    <main className="min-h-screen bg-gray-100 px-4 py-10 text-gray-900">
      <div className="mx-auto max-w-5xl">
        <Link href="/admin/uploads" className="text-sm font-semibold text-blue-700">
          ← 업로드 관리
        </Link>
        <div className="mt-4 flex items-center justify-between gap-3">
          <h1 className="text-3xl font-extrabold">신고 관리</h1>
          <button
            type="button"
            disabled={busy}
            className={quiet}
            onClick={() => {
              setNotice("")
              refresh()
            }}
          >
            새로고침
          </button>
        </div>
        <p className="mt-3 text-sm leading-6 text-gray-600">
          신고 처리 상태와 원문 공개 상태는 별개예요. 게시글·댓글 숨김 및 복구, 덱 공개 중지는 별도 버튼으로 진행해 주세요.
        </p>
        <div className="mt-6 flex flex-wrap gap-2" role="group" aria-label="신고 종류">
          {(Object.keys(queues) as Queue[]).map((q) => (
            <button
              key={q}
              type="button"
              aria-pressed={queue === q}
              disabled={busy}
              className={queue === q ? primary : quiet}
              onClick={() => {
                setQueue(q)
                setPage(1)
                setStatus("pending")
                setNotice("")
                refresh()
              }}
            >
              {queues[q]}
              {result?.pending[q] != null ? " · 대기 " + result.pending[q] + "건" : ""}
            </button>
          ))}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2" role="group" aria-label="처리 상태">
          {(Object.keys(labels) as Filter[]).map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={status === s}
              disabled={busy}
              className={status === s ? primary : quiet}
              onClick={() => {
                setStatus(s)
                setPage(1)
                setNotice("")
                refresh()
              }}
            >
              {labels[s]}
            </button>
          ))}
          {result && <span className="ml-auto text-sm text-gray-500">{result.total}건</span>}
        </div>
        {notice && (
          <p role="status" className="mt-4 rounded-xl bg-blue-50 p-4 text-sm text-blue-900">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-4 rounded-xl bg-red-50 p-4 text-sm text-red-700">
            {error}
          </p>
        )}
        {!result && !error && (
          <p className="py-10 text-center" role="status">
            신고 내역을 불러오고 있어요…
          </p>
        )}
        {result?.reports.length === 0 && (
          <p className="mt-5 rounded-xl bg-white p-10 text-center text-gray-600">해당하는 신고가 없어요.</p>
        )}
        {result?.reports.map((r) => (
          <article
            key={r.id}
            className="mt-5 rounded-2xl border border-gray-200 bg-white p-5 shadow-sm [overflow-wrap:anywhere] sm:p-7"
          >
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <strong className="rounded-md bg-amber-50 px-2 py-1.5 text-amber-800">
                {reasons[r.reason] ?? r.reason}
              </strong>
              <time className="text-gray-500" dateTime={r.created_at}>
                {date.format(new Date(r.created_at))}
              </time>
              <span className="ml-auto font-semibold text-blue-700">{states[r.status]}</span>
            </div>
            <Original report={r} community={queue === "community"} />
            <div className="my-4 rounded-xl bg-gray-50 p-4">
              <h3 className="text-xs font-bold text-gray-600">신고자 설명</h3>
              <p className="mt-2 whitespace-pre-wrap text-sm leading-6">{r.details || "추가 설명이 없어요."}</p>
            </div>
            <p className="text-xs text-gray-500">신고 번호 {r.id}</p>
            <div className="mt-4 flex flex-wrap gap-2 border-t border-gray-100 pt-4">
              {queue === "deck" && r.is_published && r.upload_id && (
                <button disabled={busy} className={warning} type="button" onClick={() => void act(r, "hide")}>
                  덱 공개 중지
                </button>
              )}
              {queue === "community" && r.visibility?.action && typeof r.visibility.version === "number" && r.updated_at && (
                <button type="button" disabled={busy}
                  className={r.visibility.action === "hide" ? warning : quiet}
                  onClick={() => { const action = r.visibility?.action; if (action) void moderate(r, action) }}>
                  {r.visibility.action === "hide" ? "원문 숨기기" : "원문 복구"}
                </button>
              )}
              {(["reviewing", "resolved", "dismissed", "pending"] as Status[])
                .filter((s) => s !== r.status)
                .map((s) => (
                  <button
                    type="button"
                    key={s}
                    className={s === "resolved" ? primary : quiet}
                    disabled={busy}
                    onClick={() => void act(r, s)}
                  >
                    {s === "pending" ? "접수 대기로 복구" : s === "reviewing" ? "확인 시작" : states[s]}
                  </button>
                ))}
            </div>
          </article>
        ))}
        {pages > 1 && (
          <nav className="mt-6 flex items-center justify-center gap-4" aria-label="신고 목록 페이지">
            <button
              type="button"
              disabled={busy || page === 1}
              className={quiet}
              onClick={() => {
                setPage(page - 1)
                refresh()
                window.scrollTo(0, 0)
              }}
            >
              이전
            </button>
            <span>
              {page} / {pages}
            </span>
            <button
              type="button"
              disabled={busy || page >= pages}
              className={quiet}
              onClick={() => {
                setPage(page + 1)
                refresh()
                window.scrollTo(0, 0)
              }}
            >
              다음
            </button>
          </nav>
        )}
      </div>
    </main>
  )
}
