"use client"

import Link from "next/link"
import { ReportButton } from "./ReportDeckButton"
import { useCallback, useEffect, useRef, useState } from "react"
import { createClient, type Session } from "@supabase/supabase-js"

// app/decks/[id]/DeckComments.tsx · MyAnki 155-4-1
type CommentItem = {
  id: string
  nickname: string
  body: string
  createdAt: string
  editedAt: string | null
  isMine: boolean
}

type CommentPage = {
  page: number
  pageSize: number
  total: number
  hasMore: boolean
  comments: CommentItem[]
}

type Change =
  | { method: "POST"; body: string }
  | { method: "PATCH"; id: string; body: string }
  | { method: "DELETE"; id: string }

function makeClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { autoRefreshToken: false, detectSessionInUrl: false } }
  )
}

let client: ReturnType<typeof makeClient> | undefined
function getClient() {
  if (!client) client = makeClient()
  return client
}

function accountId(session: Session | null) {
  if (!session || ("is_anonymous" in session.user && session.user.is_anonymous)) return null
  return session.user.id
}

const dateFormat = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
})

function dateLabel(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? "" : dateFormat.format(date)
}

function valid(text: string) {
  return Array.from(text).length <= 500 && /[^\s\u200B-\u200F\u2060\uFEFF]/.test(text)
}

const secondary = "rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"

function Editor({ value, onChange, onSave, onCancel, busy, saving, original }: {
  value: string
  onChange: (text: string) => void
  onSave: () => void
  onCancel?: () => void
  busy: boolean
  saving: boolean
  original?: string
}) {
  const length = Array.from(value).length
  const allowed = valid(value) && value.trim() !== original
  return (
    <form className="rounded-xl border border-gray-200 bg-white focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-50"
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy && allowed) onSave()
      }}>
      <textarea
        aria-label={onCancel ? "댓글 수정" : "댓글 작성"}
        aria-invalid={length > 500}
        placeholder="이 덱을 써 본 소감이나 궁금한 점을 남겨주세요."
        rows={3}
        value={value}
        readOnly={busy}
        onChange={(event) => onChange(event.target.value)}
        className="block w-full resize-y rounded-t-xl bg-transparent px-4 py-3 text-base leading-6 text-gray-900 outline-none placeholder:text-gray-400 sm:text-sm"
      />
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-3">
        <span className={length > 500 ? "text-xs font-semibold text-red-600" : "text-xs tabular-nums text-gray-500"}>
          {length > 500 ? (length - 500) + "자 초과" : length + " / 500"}
        </span>
        <div className="flex gap-2">
          {onCancel && <button type="button" className={secondary} onClick={onCancel} disabled={busy}>취소</button>}
          <button type="submit" disabled={busy || !allowed}
            className="min-h-10 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-gray-100 disabled:text-gray-500">
            {saving ? "저장 중…" : onCancel ? "수정 완료" : "댓글 등록"}
          </button>
        </div>
      </div>
    </form>
  )
}

export default function DeckComments({ deckId }: { deckId: string }) {
  const [account, setAccount] = useState<string | null | undefined>(undefined)
  const section = useRef<HTMLElement>(null)

  // 알림의 #comments 링크로 들어왔을 때만, 댓글과 미리보기의 초기 높이 변화를 반영합니다.
  useEffect(() => {
    const target = section.current
    if (!target || window.location.hash !== "#comments") return
    let frame = 0
    let timer = 0
    let observer: ResizeObserver | undefined
    const inputs = ["wheel", "touchstart", "pointerdown", "keydown", "hashchange", "pagehide"]

    function stop() {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(timer)
      observer?.disconnect()
      for (const event of inputs) window.removeEventListener(event, stop, true)
    }
    const align = () => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        if (!target.isConnected || window.location.hash !== "#comments") return
        target.scrollIntoView({ block: "start", behavior: "instant" })
      })
    }

    // 직접 스크롤하거나 버튼을 누르는 순간부터 사용자가 선택한 위치를 유지합니다.
    for (const event of inputs) window.addEventListener(event, stop, { capture: true, passive: true })
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(align)
      observer.observe(target)
      if (target.parentElement) observer.observe(target.parentElement)
    }
    align()
    timer = window.setTimeout(stop, 8000)
    return stop
  }, [deckId])

  useEffect(() => {
    let live = true
    const auth = getClient().auth
    const { data } = auth.onAuthStateChange((_event, session) => {
      if (live) setAccount(accountId(session))
    })
    // 뒤로 가기와 다른 탭에서의 로그인 상태 변경을 반영합니다.
    async function sync() {
      try {
        const result = await auth.getSession()
        if (live && !result.error) setAccount(accountId(result.data.session))
      } catch {
        // 일시적인 인증 오류가 나도 이미 입력한 내용은 유지합니다.
      }
    }
    const fallback = window.setTimeout(() => {
      if (live) setAccount(previous => previous === undefined ? null : previous)
    }, 4000)
    function onVisible() {
      if (document.visibilityState === "visible") void sync()
    }
    window.addEventListener("pageshow", onVisible)
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      live = false
      window.clearTimeout(fallback)
      data.subscription.unsubscribe()
      window.removeEventListener("pageshow", onVisible)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])

  // 로그인 상태를 확인하는 동안에도 같은 위치에 이동 지점을 둡니다.
  // 덱이나 계정이 바뀌면 이전 작성자의 초안과 수정 권한을 함께 초기화합니다.
  return (
    <section ref={section} id="comments" aria-label="덱 댓글"
      className="scroll-mt-4 rounded-2xl border border-gray-200 bg-white p-5 shadow-sm sm:p-8">
      {account === undefined ? (
        <p role="status" className="text-sm text-gray-500">댓글을 불러오는 중이에요…</p>
      ) : (
        <Thread key={deckId + "/" + (account ?? "guest")} deckId={deckId.toLowerCase()} account={account} onAccount={setAccount} />
      )}
    </section>
  )
}

function Thread({ deckId, account, onAccount }: {
  deckId: string
  account: string | null
  onAccount: (value: string | null) => void
}) {
  const [list, setList] = useState<CommentPage | null>(null)
  const [draft, setDraft] = useState("")
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [pending, setPending] = useState<Change["method"] | "GET" | null>("GET")
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const active = useRef<AbortController | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  const run = useCallback(async (page: number, change?: Change, scroll = false) => {
    if (active.current || (change && !account)) return
    if (change && "body" in change && !valid(change.body)) return
    const controller = new AbortController()
    active.current = controller
    const current = () => active.current === controller
    const timer = window.setTimeout(() => controller.abort(), 20000)
    setPending(change?.method ?? "GET")
    setError("")
    setNotice("")
    let saved = false
    try {
      const headers = new Headers()
      if (account) {
        const { data, error: authError } = await getClient().auth.getSession()
        if (!current()) return
        if (authError) {
          setError("로그인 정보를 확인하지 못했어요. 잠시 후 다시 시도해 주세요.")
          return
        }
        const session = data.session
        if (!session || accountId(session) !== account) {
          onAccount(accountId(session))
          return
        }
        headers.set("Authorization", "Bearer " + session.access_token)
      }
      const url = "/api/deck-comments?deckId=" + encodeURIComponent(deckId)
      const options = { headers, signal: controller.signal, cache: "no-store" as const, mode: "same-origin" as const }

      if (change) {
        const target = "id" in change ? "&commentId=" + encodeURIComponent(change.id) : ""
        const payload = "body" in change ? JSON.stringify({ body: change.body.trim() }) : undefined
        if (payload) headers.set("Content-Type", "application/json")
        const response = await fetch(url + target, { ...options, method: change.method, body: payload })
        if (!current()) return
        if (response.status === 401) {
          onAccount(null)
          return
        }
        const result = await response.json()
        if (!current()) return
        if (!response.ok || result?.success !== true || result.deckId !== deckId ||
            !result.commentId || ("id" in change && result.commentId !== change.id)) {
          setError(typeof result?.error === "string" ? result.error : "처리 결과를 확인하지 못했어요. 댓글 목록을 새로고침해 주세요.")
          return
        }
        saved = true
        if (change.method === "POST") setDraft("")
        setEditing(null)
        setDeleting(null)
        setNotice(change.method === "DELETE" ? "댓글을 삭제했어요." : change.method === "PATCH" ? "댓글을 수정했어요." : "댓글을 등록했어요.")
        setPending("GET")
        headers.delete("Content-Type")
      }

      // 저장한 뒤에는 목록만 다시 요청합니다. 등록 요청은 자동으로 재시도하지 않습니다.
      const response = await fetch(url + "&page=" + page, options)
      if (!current()) return
      if (response.status === 401 && account) {
        onAccount(null)
        return
      }
      const result = await response.json()
      if (!current()) return
      if (!response.ok || result?.success !== true || result.deckId !== deckId ||
          result.signedIn !== Boolean(account) || !Array.isArray(result.comments) ||
          !Number.isSafeInteger(result.total) || result.total < 0 ||
          !Number.isSafeInteger(result.page) || result.page < 1 ||
          !Number.isSafeInteger(result.pageSize) || result.pageSize < 1) {
        if (saved || response.status === 404) setList(null)
        setError(typeof result?.error === "string" ? result.error : "댓글을 불러오지 못했어요.")
        return
      }
      setList(result)
      if (scroll) {
        heading.current?.focus({ preventScroll: true })
        heading.current?.scrollIntoView({ block: "start" })
      }
    } catch {
      if (!current()) return
      if (saved) setList(null)
      setError(change && !saved
        ? "처리 결과를 확인하지 못했어요. 다시 보내기 전에 댓글 목록을 확인해 주세요."
        : "댓글을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.")
    } finally {
      window.clearTimeout(timer)
      if (current()) {
        active.current = null
        setPending(null)
      }
    }
  }, [account, deckId, onAccount])

  useEffect(() => {
    const timer = window.setTimeout(() => { void run(1) }, 0)
    return () => {
      window.clearTimeout(timer)
      active.current?.abort()
      active.current = null
    }
  }, [run])

  const busy = pending !== null
  const choosing = editing !== null || deleting !== null
  const page = list?.page ?? 1
  function cancelAction() {
    setEditing(null)
    setDeleting(null)
    setError("")
    setNotice("")
  }
  const errorMessage = error && (
    <div role="alert" className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm leading-6 text-red-700">
      {error}
      {!choosing && (
        <button type="button" onClick={() => void run(page)} disabled={busy}
          className="ml-2 font-semibold underline underline-offset-2">다시 불러오기</button>
      )}
    </div>
  )

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 ref={heading} tabIndex={-1} className="flex scroll-mt-6 items-center gap-2 text-lg font-bold text-gray-900">
          댓글
          {list && <span className="text-blue-600 tabular-nums">{list.total.toLocaleString("ko-KR")}</span>}
        </h2>
        <div className="flex items-center gap-3 text-xs text-gray-500">
          {list && list.total > 1 && <span>최신순</span>}
          <button type="button" onClick={() => void run(page)} disabled={busy || choosing}
            className="inline-flex min-h-10 items-center gap-1 rounded-lg px-2 font-medium text-gray-600 hover:bg-gray-50 hover:text-blue-700 disabled:opacity-50">
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M20 11a8 8 0 1 0-2.3 6.7M20 5v6h-6" />
            </svg>
            새로고침
          </button>
        </div>
      </div>

      {list && (account ? (
        <Editor value={draft} onChange={setDraft} busy={busy || choosing} saving={pending === "POST"}
          onSave={() => void run(1, { method: "POST", body: draft })} />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-gray-50 px-4 py-3">
          <p className="text-sm text-gray-600">로그인하면 댓글을 남길 수 있어요.</p>
          <Link href="/login" className="rounded-lg border border-blue-200 bg-white px-4 py-2 text-sm font-semibold text-blue-700 hover:bg-blue-50">
            로그인
          </Link>
        </div>
      ))}

      <div role="status" aria-live="polite" className="text-sm text-gray-600">
        {notice && <p className="mt-3 text-blue-700">{notice}</p>}
        {pending === "GET" && <p className={list ? "sr-only" : "py-5 text-center"}>댓글을 불러오는 중이에요…</p>}
      </div>
      {!choosing && errorMessage}

      {list && list.total === 0 && (
        <p className="pt-7 pb-2 text-center text-sm text-gray-500">아직 댓글이 없어요.</p>
      )}
      {list && list.comments.length > 0 && (
        <ol aria-label="댓글 목록" aria-busy={busy} className="mt-3 divide-y divide-gray-100">
          {list.comments.map(item => {
            const mine = Boolean(account) && item.isMine === true
            const edit = mine && editing?.id === item.id ? editing : null
            const confirm = mine && deleting === item.id
            return (
              <li key={item.id} className="py-4 last:pb-0">
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <bdi className="text-sm font-bold text-gray-900 [overflow-wrap:anywhere]">{item.nickname}</bdi>
                    {mine && <span className="rounded bg-blue-50 px-1.5 py-0.5 text-xs font-semibold text-blue-700">내 댓글</span>}
                    <time dateTime={item.createdAt} className="text-xs text-gray-500">{dateLabel(item.createdAt)}</time>
                    {item.editedAt && <span className="text-xs text-gray-500" title={dateLabel(item.editedAt)}>수정됨</span>}
                  </div>
                  {!mine && !choosing && (
                    <ReportButton source="deck_comment" id={item.id} nickname={item.nickname} viewer={account} />
                  )}
                  {mine && !edit && !confirm && (
                    <div className="flex items-center text-xs font-medium text-gray-600">
                      <button type="button" disabled={busy || choosing}
                        onClick={() => { cancelAction(); setEditing({ id: item.id, body: item.body }) }}
                        className="min-h-10 rounded-lg px-2 hover:bg-blue-50 hover:text-blue-700 disabled:opacity-40">수정</button>
                      <button type="button" disabled={busy || choosing}
                        onClick={() => { cancelAction(); setDeleting(item.id) }}
                        className="min-h-10 rounded-lg px-2 hover:bg-red-50 hover:text-red-700 disabled:opacity-40">삭제</button>
                    </div>
                  )}
                </div>
                {edit ? (
                  <div className="mt-3">
                    <Editor value={edit.body} original={item.body} busy={busy} saving={pending === "PATCH"}
                      onChange={body => setEditing({ id: item.id, body })}
                      onSave={() => void run(page, { method: "PATCH", id: item.id, body: edit.body })}
                      onCancel={cancelAction} />
                  </div>
                ) : (
                  <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-gray-800 [overflow-wrap:anywhere]">{item.body}</p>
                )}
                {confirm && (
                  <div role="group" aria-label="댓글 삭제 확인" className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-red-50 p-3">
                    <p className="text-sm text-red-800">이 댓글을 삭제할까요? 삭제하면 되돌릴 수 없어요.</p>
                    <div className="flex gap-2">
                      <button type="button" disabled={busy} onClick={cancelAction} className={secondary}>취소</button>
                      <button type="button" disabled={busy}
                        className="rounded-lg bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                        onClick={() => void run(page > 1 && list.comments.length === 1 ? page - 1 : page,
                          { method: "DELETE", id: item.id })}>
                        {pending === "DELETE" ? "삭제 중…" : "삭제 확인"}
                      </button>
                    </div>
                  </div>
                )}
                {(edit || confirm) && errorMessage}
              </li>
            )
          })}
        </ol>
      )}

      {list && (page > 1 || list.hasMore) && (
        <nav aria-label="댓글 페이지" className="mt-6 flex items-center justify-center gap-4 border-t border-gray-100 pt-5">
          <button type="button" disabled={busy || choosing || page <= 1} className={secondary}
            onClick={() => void run(page - 1, undefined, true)}>이전</button>
          <span className="text-sm tabular-nums text-gray-600">{page} / {Math.ceil(list.total / list.pageSize)}</span>
          <button type="button" disabled={busy || choosing || !list.hasMore} className={secondary}
            onClick={() => void run(page + 1, undefined, true)}>다음</button>
        </nav>
      )}
    </>
  )
}
