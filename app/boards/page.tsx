"use client"

import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect, useRef, useState } from "react"
import { createClient, type Session } from "@supabase/supabase-js"
import AuthNav from "../AuthNav"
import { ReportButton } from "../decks/[id]/ReportDeckButton"

// app/boards/page.tsx | MyAnki 150-5
// 목록, 검색, 상세 화면은 주소로 공유할 수 있습니다. 사용자 입력은 텍스트로만 표시합니다.
const names = { free: "자유게시판", request: "자료 요청게시판" }
type Board = keyof typeof names
type Viewer = string | null
type Author = {
  id: string
  nickname: string
  createdAt: string
  editedAt: string | null
  isMine: boolean
}
type Summary = Author & { title: string; commentCount: number | null }
type Post = Summary & { body: string }
type Reply = Author & { body: string }
type Pages = { page: number; pageSize: number; total: number; hasMore: boolean }
type List = Pages & { posts: Summary[] }
type Replies = Pages & { comments: Reply[] }
type Context = { board: Board; viewer: Viewer; page: number; q: string }
type Action = {
  target: "post" | "comment"
  method: "POST" | "PATCH" | "DELETE"
  postId?: string
  commentId?: string
  payload?: { title?: string; body: string }
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const lengthOf = (s: string) => Array.from(s).length
const valid = (s: string, max: number) => lengthOf(s) <= max && /[^\s\u200B-\u200F\u2060\uFEFF]/.test(s)
const dateOnly = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
})
const timeOnly = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
})
function dateText(raw: string, full = false) {
  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) return "—"
  return dateOnly.format(d) + (full ? " " + timeOnly.format(d) : "")
}

function listUrl(board: Board, q = "", page = 1) {
  const params = new URLSearchParams({ board })
  if (q) params.set("q", q)
  if (page > 1) params.set("page", String(page))
  return "/boards?" + params.toString()
}

function makeClient() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { autoRefreshToken: false, detectSessionInUrl: false },
  })
}
let client: ReturnType<typeof makeClient> | undefined
function auth() {
  if (!client) client = makeClient()
  return client.auth
}
function account(session: Session | null): Viewer {
  if (!session || ("is_anonymous" in session.user && session.user.is_anonymous)) return null
  return session.user.id
}
function useViewer() {
  const [viewer, setViewer] = useState<Viewer | undefined>(undefined)
  useEffect(() => {
    let active = true
    let revision = 0
    const { data } = auth().onAuthStateChange((_event, session) => {
      revision++
      if (active) setViewer(account(session))
    })
    async function sync() {
      const version = ++revision
      try {
        const result = await auth().getSession()
        if (active && version === revision && !result.error) setViewer(account(result.data.session))
      } catch {
        // 인증을 일시적으로 확인할 수 없어도 공개 글은 읽을 수 있습니다.
      }
    }
    function visible() { if (document.visibilityState === "visible") void sync() }
    void sync()
    const timer = window.setTimeout(() => setViewer(v => v === undefined ? null : v), 4000)
    window.addEventListener("pageshow", visible)
    document.addEventListener("visibilitychange", visible)
    return () => {
      active = false
      window.clearTimeout(timer)
      data.subscription.unsubscribe()
      window.removeEventListener("pageshow", visible)
      document.removeEventListener("visibilitychange", visible)
    }
  }, [])
  return viewer
}

class BoardError extends Error {}

async function api(board: Board, viewer: Viewer, params: string, control: AbortController, action?: Action) {
  const timer = window.setTimeout(() => control.abort(), 20000)
  try {
    const headers = new Headers()
    if (action && !viewer) throw new BoardError("로그인 후 다시 시도해 주세요.")
    if (viewer) {
      const { data, error } = await auth().getSession()
      if (error || !data.session || account(data.session) !== viewer) {
        throw new BoardError("로그인 상태가 바뀌었어요. 새로고침 후 다시 시도해 주세요.")
      }
      headers.set("Authorization", "Bearer " + data.session.access_token)
    }
    if (action?.payload) headers.set("Content-Type", "application/json")
    const url = new URLSearchParams(params)
    url.set("board", board)
    if (action) {
      url.set("target", action.target)
      if (action.postId) url.set("postId", action.postId)
      if (action.commentId) url.set("commentId", action.commentId)
    }
    const response = await fetch("/api/boards?" + url, {
      method: action?.method ?? "GET", mode: "same-origin", cache: "no-store",
      headers, signal: control.signal, body: action?.payload ? JSON.stringify(action.payload) : undefined,
    })
    const result = await response.json()
    if (!response.ok) {
      if (typeof result?.error === "string") throw new BoardError(result.error)
      throw new Error()
    }
    if (result?.success !== true || result.board !== board) throw new Error()
    if (action) {
      if (action.target !== result.target || !uuid.test(result.postId) ||
          (action.postId && action.postId !== result.postId) ||
          (action.target === "comment" && !uuid.test(result.commentId)) ||
          (action.commentId && action.commentId !== result.commentId)) throw new Error()
    } else {
      const postId = url.get("postId")
      const comments = url.get("target") === "comment"
      if (result.signedIn !== Boolean(viewer)) throw new Error()
      if (postId && !comments) {
        if (result.post?.id !== postId || typeof result.post.body !== "string") throw new Error()
      } else if (!Number.isSafeInteger(result.total) || result.total < 0 || !(result.pageSize > 0) ||
          !(result.page > 0) || (comments ? result.postId !== postId || !Array.isArray(result.comments)
                                         : !Array.isArray(result.posts))) throw new Error()
    }
    return result
  } catch (e) {
    if (e instanceof BoardError) throw e
    throw new BoardError(action
      ? "처리 결과를 확인할 수 없어요. 다시 등록하기 전에 목록을 확인해 주세요."
      : "게시판을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.")
  } finally {
    window.clearTimeout(timer)
  }
}

// 게시판, 페이지 또는 계정이 바뀌면 이전 요청의 응답을 버립니다.
function useRead<T>(board: Board, viewer: Viewer, params: string) {
  const [version, setVersion] = useState(0)
  const [result, setResult] = useState<{ key: string; data?: T; error?: string } | null>(null)
  const key = JSON.stringify([board, viewer, params, version])
  useEffect(() => {
    let active = true
    const control = new AbortController()
    api(board, viewer, params, control).then(data => {
      if (active) setResult({ key, data })
    }).catch(e => {
      if (active) setResult({ key, error: e.message })
    })
    return () => { active = false; control.abort() }
  }, [board, viewer, params, key])
  const current = result?.key === key ? result : null
  return { data: current?.data, error: current?.error, retry: () => setVersion(n => n + 1) }
}

function useWrite(board: Board, viewer: Viewer) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const running = useRef<AbortController | null>(null)
  useEffect(() => () => {
    running.current?.abort()
    running.current = null
  }, [])
  async function send(action: Action, done: (postId: string) => void) {
    if (running.current || !viewer) return
    const control = new AbortController()
    running.current = control
    setBusy(true)
    setError("")
    try {
      const result = await api(board, viewer, "", control, action)
      if (running.current === control) done(result.postId)
    } catch (e) {
      if (running.current === control) setError(e instanceof Error ? e.message : "다시 시도해 주세요.")
    } finally {
      if (running.current === control) {
        running.current = null
        setBusy(false)
      }
    }
  }
  return { busy, error, send, clear: () => setError("") }
}

const checkedLinks = new WeakSet<Event>()
function useDraftGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return
    function leave(event: BeforeUnloadEvent) {
      event.preventDefault()
      event.returnValue = true
    }
    function follow(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey ||
          event.shiftKey || event.altKey || !(event.target instanceof Element)) return
      const link = event.target.closest("a[href]")
      if (!link || link.getAttribute("target") === "_blank" || checkedLinks.has(event)) return
      checkedLinks.add(event)
      if (!window.confirm("작성 중인 내용이 사라져요. 이동할까요?")) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    window.addEventListener("beforeunload", leave)
    document.addEventListener("click", follow, true)
    return () => {
      window.removeEventListener("beforeunload", leave)
      document.removeEventListener("click", follow, true)
    }
  }, [dirty])
}

function Icon({ name }: { name: "search" | "write" | "chat" | "file" | "back" }) {
  const paths = {
    search: "M17 17l4.5 4.5 M19 11a8 8 0 1 1-16 0 8 8 0 1 1 16 0Z",
    write: "M14 5l5 5 M4 15L16 3q1-1 2 0l3 3q1 1 0 2L9 20l-6 1 1-6ZM13 21h8",
    chat: "M5 4h14a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-9l-6 4v-4a3 3 0 0 1-2-3V7a3 3 0 0 1 3-3ZM7 11h.1m4.8 0h.1m4.8 0h.1",
    file: "M5 2h10l5 5v15H5z M14 2v6h6M9 12h7m-7 4h5",
    back: "M10 5l-7 7 7 7M3 12h18",
  }
  return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>
}

function Art() {
  return (
    <svg className="mb-art" aria-hidden="true" viewBox="0 0 170 100" fill="none">
      <ellipse cx="84" cy="90" rx="60" ry="5" fill="#e2e8f3"/>
      <g transform="rotate(-12 62 48)">
        <rect x="25" y="22" width="81" height="56" rx="10" fill="#b9d4ff" stroke="#94bbfc" strokeWidth="2"/>
        <rect x="33" y="17" width="81" height="56" rx="10" fill="white" stroke="#80acfa" strokeWidth="2"/>
        <path d="M48 33h35M48 44h47M48 55h25" stroke="#9fc2fd" strokeWidth="5" strokeLinecap="round"/>
      </g>
      <path d="M93 39h41a12 12 0 0 1 12 12v17a12 12 0 0 1-12 12h-2l2 10-16-10H93a12 12 0 0 1-12-12V51a12 12 0 0 1 12-12" fill="#2563eb"/>
      {[100,114,128].map(x => <circle key={x} cx={x} cy="60" r="3.4" fill="white"/>)}
      <path d="M136 9l2.6 7.4L146 19l-7.4 2.6L136 29l-2.6-7.4L126 19l7.4-2.6Z" fill="#f6b94c"/>
      <path d="M14 30v9M9.5 34.5h9M151 29l4-4" stroke="#729ff7" strokeWidth="3" strokeLinecap="round"/>
    </svg>
  )
}

function Wait({ error, retry }: { error?: string; retry?: () => void }) {
  return <div className="mb-wait" role={error ? "alert" : "status"}>
    {error || "불러오는 중…"}
    {error && retry && <button type="button" className="mb-btn" onClick={retry}>다시 시도</button>}
  </div>
}

function Count({ text, limit }: { text: string; limit: number }) {
  const n = lengthOf(text)
  return <span className={n > limit ? "mb-over" : "mb-count"}>{n > limit ? (n - limit) + "자 초과" : n + " / " + limit.toLocaleString("ko-KR")}</span>
}

function Byline({ item }: { item: Author }) {
  return <div className="mb-by">
    <bdi>{item.nickname}</bdi>
    <time dateTime={item.createdAt}>{dateText(item.createdAt, true)}</time>
    {item.editedAt && <span title={dateText(item.editedAt, true)}>수정됨</span>}
  </div>
}

function Pager({ data, href, change }: { data: Pages; href?: (n: number) => string; change?: (n: number) => void }) {
  const last = Math.ceil(data.total / data.pageSize)
  if (last < 2) return null
  const step = (n: number, label: string) => n < 1 || n > last
    ? <button type="button" className="mb-btn" disabled>{label}</button>
    : href ? <Link className="mb-btn" prefetch={false} href={href(n)}>{label}</Link>
           : <button type="button" className="mb-btn" onClick={() => change?.(n)}>{label}</button>
  return <nav className="mb-pages" aria-label={href ? "글 목록 페이지" : "댓글 페이지"}>
    {step(data.page - 1, "이전")}<span>{data.page} / {last}</span>{step(data.page + 1, "다음")}
  </nav>
}

function BoardList({ board, viewer, page, q }: Context) {
  const router = useRouter()
  const [keyword, setKeyword] = useState(q)
  const [warning, setWarning] = useState("")
  const { data, error, retry } = useRead<List>(board, viewer, new URLSearchParams({ page: String(page), q }).toString())
  const asking = board === "request"
  const list = listUrl(board, q, data?.page ?? page)
  return (
    <>
      <section className="mb-intro">
        <div>
          <h1>커뮤니티</h1>
          <p>{asking ? "찾는 덱이 있다면 과목과 필요한 내용을 적어 주세요." : "안키 사용법부터 나만의 공부 팁까지, 자유롭게 이야기해요."}</p>
        </div>
        <Art />
      </section>
      <section className="mb-panel" aria-label={names[board]}>
        <div className="mb-top">
          <nav className="mb-tabs" aria-label="게시판 선택">
            {(["free", "request"] as const).map(b =>
              <Link key={b} href={listUrl(b)} aria-current={board === b ? "page" : undefined}>
                <Icon name={b === "free" ? "chat" : "file"} />{names[b]}
              </Link>
            )}
          </nav>
          <Link className="mb-btn mb-primary" href={viewer ? list + "&write=1" : "/login"} title={viewer ? undefined : "로그인 후 작성할 수 있어요"}>
            <Icon name="write" />{asking ? "자료 요청하기" : "글쓰기"}
          </Link>
        </div>
        <div className="mb-tools">
          <div className="mb-total">
            {data && <span role="status">{q ? "검색 결과" : "전체 글"} <strong>{data.total.toLocaleString("ko-KR")}</strong>개</span>}
            {q && <Link href={listUrl(board)}>전체 보기</Link>}
          </div>
          <form role="search" className="mb-search" onSubmit={e => {
            e.preventDefault()
            const term = keyword.trim()
            if (term.includes("*") || lengthOf(term) > 80) {
              setWarning("별표(*) 없이 80자 이내로 검색해 주세요.")
              return
            }
            setWarning("")
            if (term === q && page === 1) retry()
            else router.push(listUrl(board, term))
          }}>
            <input type="search" aria-label="게시글 제목 검색" placeholder="제목으로 검색" value={keyword}
              onChange={e => { setKeyword(e.target.value); setWarning("") }} />
            <button type="submit" aria-label="검색"><Icon name="search" /></button>
          </form>
        </div>
        {warning && <p className="mb-search-error" role="alert">{warning}</p>}
        {!data ? <Wait error={error} retry={retry} /> : data.posts.length === 0 ? (
          <div className="mb-empty">
            <Icon name={q ? "search" : asking ? "file" : "chat"} />
            <h2>{q ? "검색 결과가 없어요." : asking ? "아직 올라온 자료 요청이 없어요." : "아직 게시글이 없어요."}</h2>
            <p>{q ? "다른 제목이나 짧은 단어로 검색해 보세요." : asking ? "어떤 덱으로 공부하고 싶은지 알려 주세요." : "첫 글로 공부 중인 과목을 소개해 보세요."}</p>
            {!viewer && !q && <Link href="/login">로그인하고 글쓰기 →</Link>}
          </div>
        ) : (
          <>
            <div className="mb-grid mb-head" aria-hidden="true">
              <span>제목</span><span>작성자</span><span>등록일</span><span>댓글</span>
            </div>
            <ul className="mb-rows">
              {data.posts.map(item => (
                <li key={item.id}>
                  <Link prefetch={false} className="mb-grid mb-row" href={list + "&postId=" + encodeURIComponent(item.id)}>
                    <span className="mb-title" title={item.title}>{item.title}</span>
                    <bdi title={item.nickname}>{item.nickname}</bdi>
                    <time dateTime={item.createdAt}>{dateText(item.createdAt)}</time>
                    <span className="mb-bubble" aria-label={"댓글 " + (item.commentCount ?? "집계 중")}><Icon name="chat" />{item.commentCount ?? "—"}</span>
                  </Link>
                </li>
              ))}
            </ul>
            <Pager data={data} href={n => listUrl(board, q, n)} />
          </>
        )}
      </section>
    </>
  )
}

function PostEditor({ board, viewer, post, cancel, saved }: {
  board: Board; viewer: Viewer; post?: Post; cancel: () => void; saved: (id: string) => void
}) {
  const [title, setTitle] = useState(post?.title ?? "")
  const [body, setBody] = useState(post?.body ?? "")
  const [finished, setFinished] = useState(false)
  const write = useWrite(board, viewer)
  const dirty = title !== (post?.title ?? "") || body !== (post?.body ?? "")
  const allowed = valid(title, 80) && valid(body, 5000) && (title.trim() !== post?.title || body.trim() !== post?.body)
  const busy = write.busy || finished
  const asking = board === "request"
  useDraftGuard(dirty && !finished)
  if (!viewer || (post && !post.isMine)) return (
    <div className="mb-panel mb-wait">로그인 후 글을 작성할 수 있어요.<Link className="mb-btn mb-primary" href="/login">로그인</Link></div>
  )
  return (
    <form className="mb-panel mb-pad mb-editor" onSubmit={e => {
      e.preventDefault()
      if (busy || !allowed) return
      void write.send({
        target: "post", method: post ? "PATCH" : "POST", postId: post?.id,
        payload: { title: title.trim(), body: body.trim() },
      }, id => { setFinished(true); saved(id) })
    }}>
      <h1>{post ? "게시글 수정" : asking ? "자료 요청하기" : "글쓰기"}</h1>
      <label>
        <span className="mb-line"><strong>제목</strong><Count text={title} limit={80} /></span>
        <input aria-label="제목" readOnly={busy} value={title} onChange={e => setTitle(e.target.value)}
          aria-invalid={lengthOf(title) > 80} placeholder={asking ? "예) JLPT N2 문법 예문 덱을 찾고 있어요" : "제목을 입력해 주세요"} />
      </label>
      <label>
        <span className="mb-line"><strong>내용</strong><Count text={body} limit={5000} /></span>
        <textarea aria-label="내용" readOnly={busy} rows={11} value={body} onChange={e => setBody(e.target.value)}
          aria-invalid={lengthOf(body) > 5000} placeholder={asking ? "과목, 난이도, 원하는 카드 구성을 적어 주세요." : "공유하고 싶은 이야기나 질문을 적어 주세요."} />
      </label>
      <p className="mb-tip">게시글은 누구나 볼 수 있어요. 개인정보는 적지 말아 주세요.</p>
      {write.error && <p role="alert">{write.error}</p>}
      <div className="mb-actions">
        <button className="mb-btn" type="button" disabled={busy} onClick={() => {
          if (!dirty || window.confirm("작성 중인 내용을 버릴까요?")) cancel()
        }}>취소</button>
        <button className="mb-btn mb-primary" type="submit" disabled={busy || !allowed}>
          {busy ? "저장 중…" : post ? "수정 완료" : "등록하기"}
        </button>
      </div>
    </form>
  )
}

function ReplyForm({ value, update, save, cancel, busy, original }: {
  value: string; update: (v: string) => void; save: () => void; cancel?: () => void; busy: boolean; original?: string
}) {
  const ready = !busy && valid(value, 500) && value.trim() !== original
  return (
    <form className="mb-reply-form" onSubmit={e => { e.preventDefault(); if (ready) save() }}>
      <textarea rows={3} value={value} readOnly={busy} aria-label={cancel ? "댓글 수정" : "댓글 작성"}
        aria-invalid={lengthOf(value) > 500} onChange={e => update(e.target.value)} placeholder="댓글을 남겨 주세요." />
      <div className="mb-line">
        <Count text={value} limit={500} />
        <div className="mb-actions">
          {cancel && <button type="button" className="mb-btn" onClick={cancel} disabled={busy}>취소</button>}
          <button type="submit" className="mb-btn mb-primary" disabled={!ready}>{cancel ? "수정 완료" : "댓글 등록"}</button>
        </div>
      </div>
    </form>
  )
}

function Comments({ board, viewer, postId }: { board: Board; viewer: Viewer; postId: string }) {
  const [page, setPage] = useState(1)
  const [draft, setDraft] = useState("")
  const [editing, setEditing] = useState<{ id: string; value: string } | null>(null)
  const [notice, setNotice] = useState("")
  const header = useRef<HTMLHeadingElement>(null)
  const { data, error, retry } = useRead<Replies>(board, viewer, "target=comment&postId=" + postId + "&page=" + page)
  const write = useWrite(board, viewer)
  useDraftGuard(Boolean(draft || editing))
  const reset = () => { setNotice(""); write.clear(); setEditing(null) }
  const top = () => header.current?.scrollIntoView({ block: "start" })
  function submit(method: Action["method"], id?: string) {
    if (!data || write.busy) return
    if (method === "DELETE" && !window.confirm("이 댓글을 삭제할까요?")) return
    setNotice("")
    const text = method === "PATCH" ? editing?.value : draft
    const payload = method === "DELETE" ? undefined : { body: text?.trim() ?? "" }
    void write.send({ target: "comment", method, postId, commentId: id, payload }, () => {
      if (method === "POST") setDraft("")
      setEditing(null)
      setNotice(method === "DELETE" ? "댓글을 삭제했어요." : method === "PATCH" ? "댓글을 수정했어요." : "댓글을 등록했어요.")
      const next = method === "POST" ? 1 : method === "DELETE" && data.comments.length === 1
        ? Math.max(1, data.page - 1) : data.page
      setPage(next)
      retry()
      if (method !== "POST") top()
    })
  }
  return (
    <section className="mb-panel mb-pad mb-comments" aria-label="댓글">
      <h2 ref={header}>댓글 {data && <span>{data.total.toLocaleString("ko-KR")}</span>}</h2>
      {viewer ? (
        <ReplyForm value={draft} update={setDraft} save={() => submit("POST")} busy={write.busy || !!editing || !data} />
      ) : (
        <div className="mb-login">로그인하면 댓글을 남길 수 있어요.<Link className="mb-btn" href="/login">로그인</Link></div>
      )}
      {notice && <p className="mb-notice" role="status">{notice}</p>}
      {write.error && !editing && <p role="alert">{write.error}</p>}
      {!data ? <Wait error={error} retry={retry} /> : data.comments.length === 0 ? (
        <p className="mb-first">아직 댓글이 없어요.</p>
      ) : (
        <>
          <ul>
            {data.comments.map(item => (
              <li className="mb-reply" key={item.id}>
                <div className="mb-line">
                  <Byline item={item} />
                  {!item.isMine && !editing && <div className="mb-links">
                    <ReportButton source="board_comment" id={item.id} nickname={item.nickname} viewer={viewer} />
                  </div>}
                  {viewer && item.isMine && !editing && (
                    <div className="mb-links">
                      <button type="button" disabled={write.busy} onClick={() => {
                        reset()
                        setEditing({ id: item.id, value: item.body })
                      }}>수정</button>
                      <button type="button" disabled={write.busy} onClick={() => submit("DELETE", item.id)}>삭제</button>
                    </div>
                  )}
                </div>
                {editing?.id === item.id ? (
                  <>
                    <ReplyForm value={editing.value} original={item.body} busy={write.busy}
                      update={value => setEditing({ id: item.id, value })} cancel={reset} save={() => submit("PATCH", item.id)} />
                    {write.error && <p role="alert">{write.error}</p>}
                  </>
                ) : <p className="mb-text">{item.body}</p>}
              </li>
            ))}
          </ul>
          {!write.busy && !editing && <Pager data={data} change={n => { reset(); setPage(n); top() }} />}
        </>
      )}
    </section>
  )
}

function Detail({ board, viewer, postId, back }: { board: Board; viewer: Viewer; postId: string; back: string }) {
  const router = useRouter()
  const [editing, setEditing] = useState(false)
  const [removed, setRemoved] = useState(false)
  const { data, error, retry } = useRead<{ post: Post }>(board, viewer, "postId=" + postId)
  const write = useWrite(board, viewer)
  if (removed) return <div className="mb-panel mb-wait" role="status">게시글을 삭제했어요.</div>
  const post = data?.post
  function remove() {
    if (!window.confirm("이 글과 아래 달린 모든 댓글을 삭제할까요? 삭제 후에는 되돌릴 수 없어요.")) return
    void write.send({ target: "post", method: "DELETE", postId }, () => {
      setRemoved(true)
      router.replace(back)
    })
  }
  return (
    <>
      {!post ? (
        <div className="mb-panel"><Wait error={error} retry={retry} /></div>
      ) : editing ? (
        <PostEditor board={board} viewer={viewer} post={post} cancel={() => setEditing(false)}
          saved={() => { setEditing(false); retry() }} />
      ) : (
        <article className="mb-panel mb-pad mb-article">
          <h1>{post.title}</h1>
          <div className="mb-line mb-meta">
            <Byline item={post} />
            {!post.isMine && <div className="mb-links">
              <ReportButton source="board_post" id={post.id} nickname={post.nickname} viewer={viewer} />
            </div>}
            {viewer && post.isMine && <div className="mb-links">
              <button type="button" disabled={write.busy} onClick={() => { write.clear(); setEditing(true) }}>수정</button>
              <button type="button" disabled={write.busy} onClick={remove}>삭제</button>
            </div>}
          </div>
          {write.error && <p role="alert">{write.error}</p>}
          <p className="mb-text">{post.body}</p>
        </article>
      )}
      {/* 글과 댓글을 동시에 읽고, 본문 수정 중에도 댓글 초안을 유지합니다. */}
      <div hidden={editing || !post}><Comments board={board} viewer={viewer} postId={postId} /></div>
      {post && !editing && <Link className="mb-btn mb-bottom" href={back}><Icon name="back" />목록으로</Link>}
    </>
  )
}

function Screen() {
  const params = useSearchParams()
  const router = useRouter()
  const viewer = useViewer()
  const board = params?.get("board") ?? "free"
  if (board !== "free" && board !== "request") {
    return <div className="mb-panel mb-wait" role="alert">
      게시판 주소를 확인해 주세요.<Link className="mb-btn" href="/boards">자유게시판으로</Link>
    </div>
  }
  const postId = params?.get("postId")?.toLowerCase() ?? null
  const writing = params?.get("write") === "1"
  const rawPage = params?.get("page") ?? ""
  const page = /^[1-9]\d{0,5}$/.test(rawPage) ? Number(rawPage) : 1
  const q = (params?.get("q") ?? "").trim()
  const back = listUrl(board, q, page)
  const identity = viewer ?? "guest"
  if (viewer === undefined) return <Wait />
  if (postId === null && !writing) {
    return <BoardList key={identity + back} board={board} viewer={viewer} q={q} page={page} />
  }
  return (
    <div key={identity + back + (postId ?? "write")}>
      <Link className="mb-back" href={back}><Icon name="back" /> {names[board]} 목록</Link>
      {postId !== null ? (
        uuid.test(postId) ? <Detail board={board} viewer={viewer} postId={postId} back={back} />
          : <div className="mb-panel mb-wait" role="alert">게시글 주소를 확인해 주세요.</div>
      ) : (
        <PostEditor board={board} viewer={viewer} cancel={() => router.replace(back)}
          saved={id => router.replace(listUrl(board) + "&postId=" + id)} />
      )}
    </div>
  )
}

export default function BoardsPage() {
  return (
    <div className="myanki-boards">
      <style>{styles}</style>
      <header className="mb-bar">
        <div className="mb-wrap mb-brand">
          <Link href="/" className="mb-logo"><span aria-hidden="true">📚</span> MyAnki</Link>
          <nav aria-label="주요 메뉴" className="mb-nav">
            <Link href="/#decks">덱 탐색</Link>
            <Link href="/upload">덱 업로드</Link>
            <AuthNav />
          </nav>
        </div>
      </header>
      <main className="mb-wrap mb-main">
        <Suspense fallback={<Wait />}><Screen /></Suspense>
      </main>
    </div>
  )
}

const styles = `
.myanki-boards{--blue:#155eef;--line:#e3e7ee;--muted:#5f6d81;min-height:100vh;background:#f3f4f6;color:#182337;font-size:14px;line-height:1.55;word-break:keep-all;overflow-wrap:anywhere}
.mb-wrap{max-width:1152px;padding:0 24px;margin:auto}
.mb-bar{background:white;border-bottom:1px solid var(--line)}
.mb-brand,.mb-nav,.mb-logo,.mb-top,.mb-tools,.mb-line,.mb-login,.mb-intro,.mb-by,.mb-links,.mb-actions,.mb-pages,.mb-tabs,.mb-total,.mb-search,.mb-bubble{display:flex;align-items:center;gap:12px}
.mb-brand,.mb-top,.mb-tools,.mb-line,.mb-login,.mb-intro{justify-content:space-between}
.mb-brand,.mb-by,.mb-line,.mb-login,.mb-nav{flex-wrap:wrap}
.mb-brand{min-height:72px;padding-block:15px}
.mb-logo{gap:8px;letter-spacing:-.5px;color:var(--blue);font-size:24px;font-weight:800}
.mb-nav{column-gap:18px;row-gap:8px;font-weight:500}
.mb-nav>a:hover,.mb-back:hover,.mb-row:hover .mb-title,.mb-links button:hover{color:var(--blue)}
.mb-main{padding-bottom:72px}
.mb-main :is(h1,h2,ul,p){margin:0}
.mb-main :is(ul,li){list-style:none;padding:0}
.mb-main button{font:inherit;cursor:pointer}
.mb-main button:disabled{opacity:.5;cursor:not-allowed}
.mb-main a,.mb-main button{transition:background-color .15s,color .15s,border-color .15s}
.mb-main :is(a,button):focus-visible{outline:3px solid #669efa;outline-offset:-3px}
.mb-main :is(input,textarea){color:inherit;font:inherit;width:100%;min-width:0;display:block;border:1px solid #d7deea;border-radius:10px;background:white;padding:12px 14px;resize:vertical;line-height:1.7}
.mb-main :is(input,textarea):focus,.mb-search:focus-within,.mb-reply-form:focus-within{outline:0;border-color:#6398ff;box-shadow:0 0 0 3px #eff6ff}
.mb-main :is(input,textarea)::placeholder{color:#788599}
.mb-main h1,.mb-main h2{letter-spacing:-.035em;font-weight:750;line-height:1.4}
.mb-main h1{font-size:26px}
.mb-main h2{font-size:18px}
.mb-main [role=alert],.mb-over{color:#bd2734}
.mb-main p[role=alert],.mb-main .mb-notice{margin-top:14px;font-size:14px}
.mb-main .mb-intro{padding:29px 8px 25px}
.mb-intro h1{font-size:30px;letter-spacing:-.045em;font-weight:800}
.mb-intro p{margin-top:7px;color:var(--muted);font-size:15px}
.mb-art{width:153px;flex:none;margin-right:18px}
.mb-panel{background:white;border:1px solid var(--line);border-radius:16px;box-shadow:0 2px 4px #17255406;overflow:hidden}
.mb-top{padding:0 26px;border-bottom:1px solid var(--line)}
.mb-tabs{gap:28px}
.mb-tabs a{position:relative;display:inline-flex;align-items:center;gap:8px;min-height:73px;font-size:17px;font-weight:700;letter-spacing:-.035em;color:var(--muted)}
.mb-tabs a[aria-current],.mb-tabs a:hover,.mb-total a,.mb-empty a,.mb-notice,.mb-comments h2 span{color:var(--blue)}
.mb-tabs a[aria-current]:after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:3px;background:var(--blue);border-radius:3px}
.mb-main .mb-btn,.mb-back{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:40px;white-space:nowrap;border-radius:9px;font-size:14px;font-weight:600}
.mb-main .mb-btn{background:white;color:#37465c;border:1px solid #dce2eb;padding:8px 15px}
.mb-main .mb-btn:hover:not(:disabled){background:#f6f8fb;border-color:#b8c4d6}
.mb-main .mb-primary{color:white;background:var(--blue);border-color:var(--blue);padding-inline:17px}
.mb-main .mb-primary:hover:not(:disabled){background:#114bd0;border-color:#114bd0}
.mb-tools{padding:18px 26px}
.mb-total{color:var(--muted);gap:10px;font-size:13px}
.mb-total strong{font-weight:700;color:var(--blue)}
.mb-search{gap:0;width:285px;background:#fafbfd;border:1px solid #dce2eb;border-radius:10px}
.mb-search input,.mb-search input:focus,.mb-reply-form textarea,.mb-reply-form textarea:focus{border:0;outline:none;box-shadow:none;background:transparent}
.mb-search input{padding:7px 4px 7px 13px}
.mb-search button{width:42px;height:38px;display:grid;place-items:center;flex:none;color:#475873;border-radius:9px}
.mb-search button:hover{color:var(--blue);background:#eef4ff}
.mb-main .mb-search-error{text-align:right;margin:-6px 26px 14px}
.mb-grid{display:grid;align-items:center;grid-template-columns:minmax(0,1fr) 155px 120px 72px;gap:18px;padding:0 26px}
.mb-grid>*{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mb-head{border-block:1px solid var(--line);background:#f8f9fc;color:var(--muted);min-height:42px;font-size:13px;font-weight:600}
.mb-head span:last-child{text-align:center}
.mb-row{min-height:61px;color:#526176}
.mb-row:hover{background:#f5f9ff}
.mb-rows li+li,.mb-reply+.mb-reply{border-top:1px solid #edf0f5}
.mb-row .mb-title{font-size:15px;font-weight:600;color:#192538;letter-spacing:-.015em}
.mb-row time,.mb-bubble,.mb-count,.mb-over{font-size:13px;font-variant-numeric:tabular-nums}
.mb-bubble{gap:6px;justify-content:center}
.mb-bubble svg{color:#8699b3;width:16px}
.mb-pages{padding:22px;gap:20px;justify-content:center;border-top:1px solid var(--line);font-size:13px;color:var(--muted)}
.mb-wait,.mb-empty,.mb-first{text-align:center;color:var(--muted)}
.mb-wait,.mb-empty{display:flex;flex-direction:column;gap:12px;align-items:center;padding:64px 18px 78px}
.mb-empty{border-top:1px solid #edf0f5}
.mb-empty svg{width:58px;height:58px;background:#edf4ff;color:var(--blue);padding:15px;border-radius:20px;margin-bottom:4px}
.mb-empty h2{color:#243044}
.mb-empty a{font-weight:600;margin-top:6px}
.mb-back{color:#49576c;margin:20px 0 12px}
.mb-bottom{margin-top:20px}
.mb-pad{padding:30px 34px}
.mb-meta{margin-top:14px}
.mb-by{font-size:13px;color:var(--muted);gap:5px 12px}
.mb-by bdi{font-weight:650;font-size:14px;color:#2a3b53}
.mb-links{gap:16px;color:#506077;font-size:13px}
.mb-links button{min-height:32px}
.mb-links button:last-child:hover{color:#bd2734}
.mb-main .mb-text{white-space:pre-wrap;overflow-wrap:anywhere;word-break:normal;line-height:1.85;font-size:15px}
.mb-article .mb-text{border-top:1px solid var(--line);padding:25px 0 12px;margin-top:18px;font-size:16px;min-height:135px}
.mb-editor label{display:block;margin-top:22px}
.mb-editor label .mb-line{margin-bottom:8px}
.mb-editor input,.mb-editor textarea{font-size:16px}
.mb-count,.mb-tip{color:var(--muted)}
.mb-editor .mb-tip{margin-top:10px;font-size:13px}
.mb-actions{justify-content:flex-end;gap:8px}
.mb-editor>.mb-actions{margin-top:22px}
.mb-comments{margin-top:20px}
.mb-comments h2{scroll-margin-top:22px}
.mb-reply-form{border:1px solid #d7deea;border-radius:12px;background:white;margin:16px 0 4px}
.mb-reply-form textarea{font-size:15px}
.mb-reply-form>.mb-line{padding:6px 12px 12px}
.mb-comments .mb-btn{min-height:36px;padding:6px 12px}
.mb-main .mb-reply{padding:20px 0}
.mb-reply .mb-text{margin-top:8px}
.mb-comments .mb-first{padding:34px 0 10px}
.mb-login{padding:14px 18px;border-radius:10px;background:#f5f8fc;margin-top:16px;color:var(--muted)}
.mb-comments .mb-pages{padding-bottom:0}
@media (max-width:760px){
  .mb-wrap{padding-inline:16px}
  .mb-brand{gap:8px 18px;min-height:64px}
  .mb-nav{font-size:13px;column-gap:12px}
  .mb-logo{font-size:21px}
  .mb-main .mb-intro{padding:24px 2px 21px}
  .mb-intro h1{font-size:25px}
  .mb-intro p{font-size:14px}
  .mb-art{width:100px;margin:0}
  .mb-top,.mb-tools{padding-inline:16px}
  .mb-top{gap:8px}
  .mb-tabs{gap:16px}
  .mb-tabs a{font-size:15px;min-height:64px}
  .mb-tabs svg{display:none}
  .mb-search{width:56%}
  .mb-tools{padding-block:14px}
  .mb-main .mb-top .mb-btn{padding:7px 11px;font-size:13px;min-height:36px}
  .mb-head{display:none}
  .mb-rows{border-top:1px solid var(--line)}
  .mb-row{grid-template-columns:minmax(0,auto) 1fr auto;gap:6px 12px;padding:15px 16px}
  .mb-row .mb-title{grid-column:1/-1;white-space:normal;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow-wrap:anywhere}
  .mb-row bdi{max-width:132px}
  .mb-row bdi,.mb-row time,.mb-bubble{font-size:12px;color:var(--muted)}
  .mb-pad{padding:21px 17px}
  .mb-main .mb-article h1,.mb-main .mb-editor h1{font-size:22px}
  .mb-search input,.mb-reply-form textarea{font-size:16px}
  .mb-line{gap:6px 12px}
  .mb-back{margin:12px 0 8px}
  .mb-total{flex-wrap:wrap;gap:4px 8px}
}
@media (max-width:470px){
  .mb-art{width:75px}
  .mb-top .mb-primary svg,.mb-nav>a[href="/upload"]{display:none}
  .mb-top{padding-inline:12px}
  .mb-tabs{gap:12px}
  .mb-tabs a{font-size:14px}
  .mb-main .mb-top .mb-btn{padding-inline:9px}
  .mb-main .mb-reply-form .mb-btn{font-size:13px;padding-inline:10px}
  .mb-reply-form>.mb-line{padding-inline:10px}
  .mb-by{gap:4px 8px}
}
@media (max-width:360px){
  .mb-art{display:none}
  .mb-wrap{padding-inline:10px}
  .mb-row bdi{max-width:105px}
  .mb-tabs{gap:9px}
  .mb-main .mb-top .mb-btn{font-size:12px;padding-inline:7px}
}
`
