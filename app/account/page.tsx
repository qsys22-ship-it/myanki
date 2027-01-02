"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useEffect, useRef, useState, type FormEvent } from "react"
import { createClient } from "@supabase/supabase-js"

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
)

type UploadRecord = {
  id: string
  title: string
  description: string | null
  category: string | null
  status: string
  published_deck_id: string | null
  created_at: string | null
}

type DeckVisibility = "public" | "not_public" | "unknown" | "not_published"
type DeckStats = { view_count: number | string | null; download_count: number | string | null }
type MyUpload = UploadRecord & { visibility: DeckVisibility; stats?: DeckStats }

function formatCount(value: number | string | null | undefined) {
  if (value == null || !/^\d+$/.test(String(value))) return "확인 불가"
  return BigInt(value).toLocaleString("ko-KR") + "회"
}
type PreviewImage = { slot: number; signedUrl: string; source: string }
type PreviewUpdate = { slot: number; action: "upload" | "delete"; file?: File }
const PREVIEW_SLOTS = [1, 2, 3, 4, 5] as const
const MAX_PREVIEW_BYTES = 1_900_000
const PREVIEW_TYPES = ["image/png", "image/jpeg", "image/webp"]

// 수정 API에서 허용하는 카테고리와 동일하게 유지합니다.
const EDIT_CATEGORIES = [
  "영어·외국어", "일본어·JLPT", "중국어", "기타어학", "공무원",
  "경찰·소방", "한국사", "기사·산업기사", "기능사·실무", "전문자격",
  "수능·내신", "초중등", "의학·간호", "대학 전공", "취업·IT",
  "교양·생활", "기타",
] as const

function statusLabel(upload: MyUpload) {
  if (upload.status === "published") {
    if (upload.visibility === "public") return "공개 중"
    if (upload.visibility === "not_public") return "비공개 또는 공개 중지"
    return "공개 상태 확인 필요"
  }

  const labels: Record<string, string> = {
    pending: "업로드 대기",
    processing: "검사 중",
    format_checked: "파일 검사 완료",
    rejected: "반려됨",
    failed: "검사 실패",
  }
  return labels[upload.status] ?? "상태 확인 필요"
}

// 내 덱의 업로드일과 좋아요를 누른 날 모두 한국 날짜로 표시합니다.
const accountDateFormat = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
})

function formatDate(value: string | null) {
  if (!value) return "날짜 정보 없음"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "날짜 정보 없음"
  return accountDateFormat.format(date)
}

const LIKES_PER_PAGE = 10

type LikedDeck = {
  id: string
  title: string
  category: string | null
  likedAt: string
}

type LikesResult =
  | { status: "ready"; items: LikedDeck[]; hasNext: boolean; total: number | null }
  | { status: "error" }

type LikesRequest = {
  page: number
  term: string
  oldestFirst: boolean
}

// 내 좋아요와 공개 상태, 제목 조건을 모두 적용한 뒤 10개씩 나눕니다.
function LikedDecks({ userId }: { userId: string }) {
  const [draft, setDraft] = useState("")
  const [request, setRequest] = useState<LikesRequest>({ page: 0, term: "", oldestFirst: false })
  const [result, setResult] = useState<LikesResult | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  function load(changes: Partial<LikesRequest> = {}) {
    setResult(null)
    setRequest(current => ({ ...current, ...changes }))
  }

  function changePage(page: number) {
    load({ page })
    headingRef.current?.focus({ preventScroll: true })
    headingRef.current?.scrollIntoView({ block: "start" })
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const term = draft.trim()
    setDraft(term)
    load({ term, page: 0 })
    inputRef.current?.blur()
  }

  function clearSearch() {
    setDraft("")
    if (request.term) load({ term: "", page: 0 })
    inputRef.current?.focus()
  }

  useEffect(() => {
    const controller = new AbortController()
    const start = request.page * LIKES_PER_PAGE

    async function loadLikes() {
      try {
        const query = supabase
          .from("deck_likes")
          .select("deck_id, created_at, decks!inner(id, title, category, is_published)", { count: "exact" })
          .eq("user_id", userId)
          .eq("decks.is_published", true)

        if (request.term) {
          // C++, [JLPT], 100% 등 특수문자까지 제목에 입력한 그대로 찾습니다.
          const literal = request.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          query.filter("decks.title", "imatch", literal)
        }

        // 동시각에 누른 좋아요도 순서를 유지합니다. 총 개수가 없을 때를 위해 한 건 더 읽습니다.
        const { data, error, count } = await query
          .order("created_at", { ascending: request.oldestFirst })
          .order("deck_id", { ascending: request.oldestFirst })
          .range(start, start + LIKES_PER_PAGE)
          .abortSignal(controller.signal)

        if (controller.signal.aborted) return
        if (error || !data) throw new Error("likes_query_failed")

        const items: LikedDeck[] = []
        for (const row of data.slice(0, LIKES_PER_PAGE)) {
          const deck = Array.isArray(row.decks) ? row.decks[0] : row.decks
          if (!deck || deck.is_published !== true || deck.id !== row.deck_id) continue
          items.push({
            id: row.deck_id,
            title: deck.title || "제목 없는 덱",
            category: deck.category,
            likedAt: row.created_at,
          })
        }
        setResult({ status: "ready", items, total: count, hasNext: data.length > LIKES_PER_PAGE })
      } catch {
        if (!controller.signal.aborted) setResult({ status: "error" })
      }
    }

    void loadLikes()
    return () => controller.abort()
  }, [userId, request])

  const total = result?.status === "ready" ? result.total : null
  const totalPages = total === null ? null : Math.ceil(total / LIKES_PER_PAGE)

  return (
    <section aria-labelledby="likes-heading" className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm sm:p-8">
      <div className="flex items-center justify-between gap-2">
        <h2 ref={headingRef} id="likes-heading" tabIndex={-1}
          className="flex scroll-mt-8 items-center gap-2 text-lg font-bold text-gray-900 outline-none sm:text-xl">
          <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5 fill-blue-600">
            <path d="M12 21 3.7 13C-2.6 6.6 5.4-1.2 12 5.2 18.6-1.2 26.6 6.6 20.3 13Z" />
          </svg>
          좋아요 보관함
        </h2>
        <button type="button" disabled={!result} onClick={() => load({ page: 0 })}
          className="flex min-h-10 items-center gap-1.5 rounded-lg px-1 text-xs font-medium text-gray-600 hover:text-blue-700 disabled:opacity-50 sm:text-sm">
          <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 11a8 8 0 1 0-2 6.5M20 4v7h-7" />
          </svg>
          새로고침
        </button>
      </div>
      <p className="mt-1 text-sm text-gray-500">좋아요를 누른 덱 중 공개된 덱만 보여요.</p>

      <form role="search" aria-label="좋아요 보관함 검색" onSubmit={search} className="mt-5 flex gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-gray-300 bg-white pl-3 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-100">
          <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5 shrink-0 text-gray-400" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <circle cx="10.5" cy="10.5" r="7" /><path d="m16 16 5 5" />
          </svg>
          <input ref={inputRef} type="text" enterKeyHint="search" aria-label="덱 제목 검색" placeholder="덱 제목 검색"
            maxLength={100} value={draft} onChange={event => setDraft(event.target.value)}
            className="h-11 min-w-0 flex-1 bg-transparent text-base text-gray-900 outline-none placeholder:text-gray-400 sm:text-sm" />
          {(draft || request.term) && (
            <button type="button" aria-label="검색어 지우기" onClick={clearSearch}
              className="grid h-11 w-10 shrink-0 place-items-center rounded-lg text-gray-500 hover:text-blue-700">
              <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="m5 5 14 14M19 5 5 19" />
              </svg>
            </button>
          )}
        </div>
        <button type="submit" className="shrink-0 rounded-xl bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700 sm:px-6">검색</button>
      </form>

      <div className="my-3 flex flex-wrap items-center justify-between gap-2 text-sm">
        <p role="status" className="min-w-0 flex-1 break-words text-gray-600">
          {!result ? "불러오는 중…" : result.status === "error" ? "조회 실패" : (
            <>
              {request.term ? <><span className="font-medium text-gray-900">‘{request.term}’</span> 검색 결과</> : "전체"}
              {total !== null && <strong className="ml-1 text-blue-700">{total.toLocaleString("ko-KR")}개</strong>}
            </>
          )}
        </p>
        <select aria-label="좋아요 날짜 정렬" value={request.oldestFirst ? "oldest" : "newest"}
          onChange={event => load({ oldestFirst: event.target.value === "oldest", page: 0 })}
          className="h-10 rounded-lg border border-gray-200 bg-white px-2 text-sm font-medium text-gray-700 focus:border-blue-500">
          <option value="newest">최근 좋아요순</option>
          <option value="oldest">오래된 좋아요순</option>
        </select>
      </div>

      {!result ? (
        <div aria-hidden="true" className="space-y-4 border-t border-gray-100 py-4 motion-safe:animate-pulse">
          {[1, 2, 3].map(i => <div key={i} className="h-12 rounded-lg bg-gray-50" />)}
        </div>
      ) : result.status === "error" ? (
        <div role="alert" className="rounded-xl bg-amber-50 p-4 text-sm text-amber-900">
          좋아요 보관함을 불러오지 못했어요.
          <button type="button" onClick={() => load()} className="ml-2 font-semibold underline">다시 시도</button>
        </div>
      ) : result.items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-gray-200 bg-gray-50 px-4 py-10 text-center">
          {request.page > 0 ? (
            <button type="button" onClick={() => changePage(0)} className="font-semibold text-blue-700">목록이 바뀌었어요. 처음으로 돌아가기</button>
          ) : request.term ? (
            <>
              <p className="font-semibold text-gray-900">검색어와 일치하는 덱이 없어요.</p>
              <button type="button" onClick={clearSearch} className="mt-3 rounded-lg px-3 py-2 text-sm font-semibold text-blue-700 hover:underline">보관함 전체 보기</button>
            </>
          ) : (
            <>
              <p className="font-semibold text-gray-800">보관함에 표시할 공개 덱이 없어요.</p>
              <p className="mt-2 text-sm text-gray-500">덱 상세 페이지에서 좋아요를 누르면 여기에 모여요.</p>
              <Link href="/#decks" className="mt-4 inline-block rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700">덱 둘러보기</Link>
            </>
          )}
        </div>
      ) : (
        <>
          <div className="overflow-hidden rounded-xl border border-gray-200">
            <div aria-hidden="true" className="hidden grid-cols-[8rem_minmax(0,1fr)_7rem_1rem] gap-4 border-b border-gray-200 bg-gray-50 px-4 py-3 text-xs font-semibold text-gray-600 md:grid">
              <span>카테고리</span><span>덱 제목</span><span className="text-right">좋아요 누른 날</span>
            </div>
            <ul className="divide-y divide-gray-100">
              {result.items.map(deck => (
                <li key={deck.id}>
                  <Link href={`/decks/${encodeURIComponent(deck.id)}`} prefetch={false}
                    className="group grid grid-cols-[minmax(0,1fr)_1rem] items-center gap-x-2 gap-y-2 px-3 py-4 hover:bg-blue-50/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600 md:grid-cols-[8rem_minmax(0,1fr)_7rem_1rem] md:gap-4 md:px-4">
                    <span className="max-w-full justify-self-start break-words rounded-md bg-blue-50 px-2 py-1 text-xs font-semibold text-blue-700">
                      {deck.category || "기타"}
                    </span>
                    <span className="col-start-1 row-start-2 min-w-0 break-words text-[15px] font-semibold leading-6 text-gray-900 group-hover:text-blue-700 md:col-start-2 md:row-start-1 md:text-base">
                      {deck.title}
                    </span>
                    <span className="col-start-1 row-start-3 text-xs tabular-nums text-gray-500 md:col-start-3 md:row-start-1 md:text-right md:text-sm">
                      <span className="md:sr-only">좋아요 누른 날 </span>{formatDate(deck.likedAt)}
                    </span>
                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                      className="col-start-2 row-span-3 row-start-1 h-4 w-4 text-gray-400 group-hover:text-blue-600 md:col-start-4 md:row-span-1 md:row-start-1">
                      <path d="m9 5 7 7-7 7" />
                    </svg>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
          {(request.page > 0 || result.hasNext) && (
            <nav aria-label="좋아요 보관함 페이지" className="mt-5 flex items-center justify-center gap-4 text-sm">
              <button type="button" disabled={request.page === 0} onClick={() => changePage(request.page - 1)}
                className="min-h-11 rounded-lg border px-4 font-medium text-blue-700 hover:bg-blue-50 disabled:text-gray-400">이전</button>
              <span aria-live="polite" className="tabular-nums text-gray-700">
                {request.page + 1}{totalPages ? ` / ${totalPages}` : "페이지"}
              </span>
              <button type="button" disabled={!result.hasNext} onClick={() => changePage(request.page + 1)}
                className="min-h-11 rounded-lg border px-4 font-medium text-blue-700 hover:bg-blue-50 disabled:text-gray-400">다음</button>
            </nav>
          )}
        </>
      )}
    </section>
  )
}

export default function AccountPage() {
  const router = useRouter()

  const [accountTab, setAccountTab] = useState<"profile" | "uploads" | "likes">("profile")
  const [userId, setUserId] = useState<string | null>(null)
  const [email, setEmail] = useState("")
  const [nickname, setNickname] = useState("")
  const [bio, setBio] = useState("")
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")

  const [myUploads, setMyUploads] = useState<MyUpload[]>([])
  const [uploadsError, setUploadsError] = useState("")
  const [editingUploadId, setEditingUploadId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState("")
  const [editDescription, setEditDescription] = useState("")
  const [editCategory, setEditCategory] = useState("")
  const [editFile, setEditFile] = useState<File | null>(null)
  const [editAgreed, setEditAgreed] = useState(false)
  const [fileInputKey, setFileInputKey] = useState(0)
  const editLock = useRef(false)
  const [editSaving, setEditSaving] = useState(false)
  const [editError, setEditError] = useState("")
  const [editNotice, setEditNotice] = useState<{ id: string; text: string } | null>(null)
  const [savedPreviews, setSavedPreviews] = useState<PreviewImage[]>([])
  const [previewFiles, setPreviewFiles] = useState<(File | null)[]>(() => Array(5).fill(null))
  const [previewDeletes, setPreviewDeletes] = useState<number[]>([])
  const [previewLocalUrls, setPreviewLocalUrls] = useState<(string | null)[]>(() => Array(5).fill(null))
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState("")
  const previewRequestRef = useRef(0)

  useEffect(() => {
    const urls = previewFiles.map((file) => file ? URL.createObjectURL(file) : null)
    setPreviewLocalUrls(urls)
    return () => urls.forEach((url) => { if (url) URL.revokeObjectURL(url) })
  }, [previewFiles])

  async function loadPreviews(deckId: string, requestNumber: number) {
    setPreviewLoading(true)
    setPreviewError("")
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.access_token) throw new Error("로그인 정보가 만료되었습니다.")
      const response = await fetch("/api/deck-previews", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          "x-deck-id": deckId,
        },
        cache: "no-store",
      })
      const result = (await response.json()) as {
        success?: boolean; error?: string
        images?: { slot?: number; url?: string; signedUrl?: string; source?: string }[]
      }
      if (!response.ok || result.success !== true || !Array.isArray(result.images)) {
        throw new Error(result.error || "현재 미리보기 목록을 가져오지 못했습니다.")
      }
      if (previewRequestRef.current !== requestNumber) return
      setSavedPreviews(result.images.flatMap((image) => {
        // API의 실제 응답 필드는 url입니다. 이전 signedUrl 형식도 호환합니다.
        const imageUrl = image.url ?? image.signedUrl
        return Number.isInteger(image.slot) && image.slot! >= 1 && image.slot! <= 5 && typeof imageUrl === "string" && imageUrl.length > 0
          ? [{ slot: image.slot!, signedUrl: imageUrl, source: image.source ?? "unknown" }]
          : []
      }))
    } catch (error) {
      if (previewRequestRef.current === requestNumber) {
        setPreviewError(error instanceof Error ? error.message : "미리보기 조회에 실패했습니다.")
      }
    } finally {
      if (previewRequestRef.current === requestNumber) setPreviewLoading(false)
    }
  }

  function choosePreview(slot: number, file: File | null) {
    setPreviewError("")
    if (file && (!PREVIEW_TYPES.includes(file.type) || file.size < 32 || file.size > MAX_PREVIEW_BYTES)) {
      setPreviewError("PNG, JPG, WebP 이미지만 선택할 수 있어요. 이미지당 최대 1.9MB입니다.")
      return
    }
    setPreviewFiles((previous) => previous.map((item, index) => index === slot - 1 ? file : item))
    if (file) setPreviewDeletes((previous) => previous.filter((value) => value !== slot))
  }

  function togglePreviewDelete(slot: number) {
    if (editSaving || previewLoading) return
    setPreviewFiles((previous) => previous.map((item, index) => index === slot - 1 ? null : item))
    setPreviewDeletes((previous) => previous.includes(slot)
      ? previous.filter((value) => value !== slot)
      : [...previous, slot])
    setPreviewError("")
  }

  useEffect(() => {
    let active = true

    async function loadAccount() {
      try {
        const { data: { user }, error: authError } =
          await supabase.auth.getUser()

        if (!active) return

        if (authError || !user) {
          router.replace("/login")
          return
        }

        // 인증된 회원 본인의 정보만 조회합니다.
        setUserId(user.id)
        setEmail(user.email ?? "")

        const [profileResult, uploadResult] = await Promise.all([
          supabase
            .from("profiles")
            .select("nickname, bio")
            .eq("id", user.id)
            .single(),
          supabase
            .from("deck_uploads")
            .select("id, title, description, category, status, published_deck_id, created_at")
            .eq("uploader_id", user.id)
            .order("created_at", { ascending: false })
            .limit(50),
        ])

        if (!active) return

        if (profileResult.error || !profileResult.data) {
          setError("프로필을 불러오지 못했습니다.")
        } else {
          setNickname(profileResult.data.nickname ?? "")
          setBio(profileResult.data.bio ?? "")
        }

        if (uploadResult.error) {
          setUploadsError("내가 올린 덱 목록을 불러오지 못했습니다. 조회 권한을 확인해 주세요.")
          return
        }

        const uploads = (uploadResult.data ?? []) as UploadRecord[]
        const deckIds = Array.from(new Set(
          uploads
            .filter((upload) => upload.status === "published" && upload.published_deck_id)
            .map((upload) => upload.published_deck_id as string)
        ))

        // 업로드 기록의 published 상태와 실제 덱의 공개 여부는 다를 수 있습니다.
        // 관리자가 공개 중지한 덱은 상세 페이지 링크를 제공하지 않습니다.
        let publicDeckIds: Set<string> | null = new Set()

        const statsById = new Map<string, DeckStats>()
        if (deckIds.length > 0) {
          const metrics = await supabase
            .from("decks")
            .select("id, is_published, view_count, download_count")
            .in("id", deckIds)
            .eq("is_published", true)

          if (!active) return

          // 통계 열을 읽을 수 없는 경우에도 기존 공개 상태 확인과 수정 기능을 유지합니다.
          if (!metrics.error) {
            for (const deck of metrics.data ?? []) {
              statsById.set(String(deck.id), deck)
            }
          }
          const { data: publishedDecks, error: decksError } = metrics.error
            ? await supabase.from("decks").select("id, is_published")
                .in("id", deckIds).eq("is_published", true)
            : metrics
          if (!active) return
          if (decksError) {
            publicDeckIds = null
            setUploadsError("업로드 목록은 불러왔지만 일부 덱의 공개 상태를 확인하지 못했습니다.")
          } else {
            publicDeckIds = new Set(
              (publishedDecks ?? []).map((deck) => String(deck.id))
            )
          }
        }

        setMyUploads(uploads.map((upload) => ({
          ...upload,
          stats: statsById.get(String(upload.published_deck_id)),
          visibility:
            upload.status !== "published"
              ? "not_published"
              : !upload.published_deck_id || publicDeckIds === null
                ? "unknown"
                : publicDeckIds.has(String(upload.published_deck_id))
                  ? "public"
                  : "not_public",
        })))
      } catch {
        if (active) {
          setError("계정 정보 조회 중 오류가 발생했습니다.")
          setUploadsError("업로드 목록 조회 중 오류가 발생했습니다.")
        }
      } finally {
        if (active) setLoading(false)
      }
    }

    loadAccount()

    return () => {
      active = false
    }
  }, [router])

  // 다른 탭에서 로그아웃하거나 계정을 바꾸면 이전 회원의 화면을 남기지 않습니다.
  useEffect(() => {
    if (!userId) return
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_OUT" || (event === "INITIAL_SESSION" && !session)) {
        window.location.replace("/login")
      } else if (session && session.user.id !== userId) {
        window.location.replace("/account")
      }
    })
    return () => subscription.unsubscribe()
  }, [userId])

  async function handleSave(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving || !userId) return

    setError("")
    setMessage("")

    const name = nickname.trim()
    const introduction = bio.trim()

    if (Array.from(name).length < 2 || Array.from(name).length > 12) {
      setError("닉네임은 2~12자로 입력해 주세요.")
      return
    }

    if (introduction.length > 300) {
      setError("자기소개는 300자 이하로 입력해 주세요.")
      return
    }

    setSaving(true)

    try {
      const { error: updateError } = await supabase
        .from("profiles")
        .update({
          nickname: name,
          bio: introduction || null,
        })
        .eq("id", userId)
        .select("id")
        .single()

      if (updateError) {
        // PostgreSQL 23505: 닉네임 UNIQUE 인덱스 위반 (대소문자 구분 없음).
        if (updateError.code === "23505") {
          setError("이미 사용 중인 닉네임이에요. 다른 닉네임을 선택해 주세요.")
        } else if (
          updateError.code === "23514" &&
          updateError.message.includes("profiles_nickname_length_check")
        ) {
          setError("닉네임은 2~12자로 입력해 주세요.")
        } else {
          setError("프로필 저장에 실패했습니다. 잠시 후 다시 시도해 주세요.")
        }
        return
      }

      setNickname(name)
      setBio(introduction)
      setMessage("프로필이 저장되었습니다!")
    } catch {
      setError("저장 중 오류가 발생했습니다.")
    } finally {
      setSaving(false)
    }
  }

  function beginDeckEdit(upload: MyUpload) {
    if (editSaving || upload.status !== "published" || !upload.published_deck_id) return
    previewRequestRef.current += 1
    const requestNumber = previewRequestRef.current
    setSavedPreviews([])
    setPreviewFiles(Array(5).fill(null))
    setPreviewDeletes([])
    setPreviewError("")
    if (upload.visibility === "public") void loadPreviews(upload.published_deck_id, requestNumber)
    setEditFile(null)
    setEditAgreed(false)
    setFileInputKey((key) => key + 1)
    setEditingUploadId(upload.id)
    setEditTitle(upload.title ?? "")
    setEditDescription(upload.description ?? "")
    // 이전 분류 값이 현재 선택지에 없다면 회원이 직접 새 분류를 고르게 합니다.
    setEditCategory(EDIT_CATEGORIES.some((category) => category === upload.category) ? upload.category! : "")
    setEditError("")
    setEditNotice(null)
  }

  function cancelDeckEdit() {
    if (editSaving) return
    previewRequestRef.current += 1
    setEditingUploadId(null)
    setSavedPreviews([])
    setPreviewFiles(Array(5).fill(null))
    setPreviewDeletes([])
    setPreviewError("")
    setEditError("")
  }

  async function handleDeckSave(event: FormEvent<HTMLFormElement>, uploadId: string) {
    event.preventDefault()
    if (editLock.current || editSaving || editingUploadId !== uploadId) return

    const nextTitle = editTitle.trim()
    const nextDescription = editDescription.trim()

    setEditError("")
    if (nextTitle.length < 2 || nextTitle.length > 100) {
      setEditError("덱 제목은 2~100자로 입력해 주세요.")
      return
    }
    if (nextDescription.length > 2000) {
      setEditError("덱 설명은 2000자 이하로 입력해 주세요.")
      return
    }
    if (!EDIT_CATEGORIES.some((category) => category === editCategory)) {
      setEditError("카테고리를 다시 선택해 주세요.")
      return
    }

    const selectedFile = editFile
    const currentUpload = myUploads.find((upload) => upload.id === uploadId)
    if (selectedFile && (!selectedFile.name.toLowerCase().endsWith(".apkg") || selectedFile.size < 22 || selectedFile.size > 50 * 1024 * 1024)) {
      setEditError("APKG 파일 형식과 용량(최대 50MB)을 확인해 주세요.")
      return
    }
    if (selectedFile && (!editAgreed || currentUpload?.visibility !== "public")) {
      setEditError("공개 상태와 저작권 동의를 확인해 주세요.")
      return
    }
    if (previewLoading) {
      setEditError("미리보기 정보를 불러온 다음 저장해 주세요.")
      return
    }
    const previewUpdates: PreviewUpdate[] = []
    for (const slot of PREVIEW_SLOTS) {
      const file = previewFiles[slot - 1]
      if (file) {
        previewUpdates.push({ slot, action: "upload", file })
      } else if (previewDeletes.includes(slot)) {
        previewUpdates.push({ slot, action: "delete" })
      }
    }
    if (previewUpdates.length > 0 && (currentUpload?.visibility !== "public" || !currentUpload.published_deck_id)) {
      setEditError("공개 중인 본인 덱만 미리보기를 수정할 수 있습니다.")
      return
    }
    if (previewUpdates.some(({ file }) => file &&
      (!PREVIEW_TYPES.includes(file.type) || file.size < 32 || file.size > MAX_PREVIEW_BYTES))) {
      setEditError("미리보기 이미지 형식이나 용량을 확인해 주세요.")
      return
    }

    editLock.current = true
    setEditSaving(true)
    let fileSaved = false
    let fileWarning = ""
    let fileRequestStarted = false
    let metadataSaved = false
    const previewSucceeded: number[] = []
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession()
      const accessToken = sessionData.session?.access_token
      if (sessionError || !accessToken) {
        setEditError("로그인 세션을 확인할 수 없어요. 다시 로그인해 주세요.")
        return
      }

      if (selectedFile) {
        fileRequestStarted = true
        const fileResponse = await fetch("/api/my-decks/replace-file", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/octet-stream",
            "x-upload-id": uploadId,
          },
          body: selectedFile,
          cache: "no-store",
        })
        const fileResult = (await fileResponse.json()) as {
          success?: boolean; error?: string; previewWarning?: boolean; cacheWarning?: boolean
        }
        if (!fileResponse.ok || fileResult.success !== true) {
          setEditError((fileResult.error || "파일 교체에 실패했습니다.") + " 덱 정보는 저장하지 않았습니다.")
          return
        }
        fileSaved = true
        setEditFile(null)
        setEditAgreed(false)
        setFileInputKey((key) => key + 1)
        if (fileResult.previewWarning) fileWarning += " 일부 자동 미리보기를 갱신하지 못했습니다."
        if (fileResult.cacheWarning) fileWarning += " 다운로드 캐시 갱신 상태를 확인해 주세요."
        setEditNotice({ id: uploadId, text: "APKG 파일이 교체되었습니다." + fileWarning })
      }

      const response = await fetch("/api/my-decks/update", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          uploadId,
          title: nextTitle,
          description: nextDescription,
          category: editCategory,
        }),
        cache: "no-store",
      })
      const result = (await response.json()) as {
        success?: boolean
        error?: string
        title?: string
        description?: string | null
        category?: string
      }

      if (!response.ok || result.success !== true) {
        setEditError((fileSaved ? "파일은 교체됐지만 덱 정보 저장에 실패했습니다. " : "") + (result.error || "덱 정보를 수정하지 못했습니다."))
        return
      }

      // 새로고침하기 전에도 목록에 수정된 내용을 즉시 표시합니다.
      setMyUploads((current) => current.map((upload) =>
        upload.id === uploadId
          ? {
              ...upload,
              title: result.title ?? nextTitle,
              description: result.description ?? nextDescription,
              category: result.category ?? editCategory,
            }
          : upload
      ))
      metadataSaved = true

      // 서버는 여러 종류의 변경사항을 하나의 트랜잭션으로 처리하지 않습니다.
      // 실패한 이미지 슬롯만 남겨 재시도할 수 있도록 합니다.
      const failedSlots: number[] = []
      const previewWarnings: string[] = []
      for (const update of previewUpdates) {
        try {
          const headers: Record<string, string> = {
            Authorization: `Bearer ${accessToken}`,
            "x-deck-id": currentUpload!.published_deck_id!,
            "x-preview-slot": String(update.slot),
          }
          if (update.action === "upload" && update.file) headers["Content-Type"] = update.file.type
          const imageResponse = await fetch("/api/deck-previews", {
            method: update.action === "upload" ? "POST" : "DELETE",
            headers,
            body: update.action === "upload" ? update.file : undefined,
            cache: "no-store",
          })
          const imageResult = (await imageResponse.json()) as {
            success?: boolean; error?: string; cleanupWarning?: boolean
          }
          if (!imageResponse.ok || imageResult.success !== true) {
            failedSlots.push(update.slot)
            previewWarnings.push(`${update.slot}번: ${imageResult.error || "저장에 실패했습니다."}`)
          } else {
            previewSucceeded.push(update.slot)
            if (imageResult.cleanupWarning) previewWarnings.push(`${update.slot}번: 이전 이미지 파일 정리 확인 필요`)
          }
        } catch {
          failedSlots.push(update.slot)
          previewWarnings.push(`${update.slot}번: 요청 결과를 확인할 수 없습니다. 다시 시도하기 전 상세 페이지를 확인해 주세요.`)
        }
      }
      if (previewSucceeded.length) {
        setPreviewFiles((previous) => previous.map((file, index) =>
          previewSucceeded.includes(index + 1) ? null : file
        ))
        setPreviewDeletes((previous) => previous.filter((slot) => !previewSucceeded.includes(slot)))
      }
      if (currentUpload?.published_deck_id) {
        previewRequestRef.current += 1
        await loadPreviews(currentUpload.published_deck_id, previewRequestRef.current)
      }
      const savedMessage = (fileSaved ? "덱 정보와 APKG 파일이 수정되었습니다." : "덱 정보가 수정되었습니다.") +
        (previewSucceeded.length ? ` 미리보기 ${previewSucceeded.length}칸 저장 완료.` : "") + fileWarning
      if (failedSlots.length) {
        setEditNotice({ id: uploadId, text: savedMessage })
        setEditError("일부 미리보기 저장 실패: " + previewWarnings.join(" / ") + " 실패한 칸만 다시 저장할 수 있어요.")
        return
      }
      previewRequestRef.current += 1
      setEditingUploadId(null)
      setEditNotice({ id: uploadId, text: savedMessage + (previewWarnings.length ? " " + previewWarnings.join(" / ") : "") })
    } catch {
      setEditError(metadataSaved
        ? "덱 정보는 저장됐지만 이후 처리 결과를 확인하지 못했습니다. 공개 덱을 확인해 주세요."
        : fileSaved
          ? "파일은 교체됐지만 덱 정보 저장 결과를 확인하지 못했습니다. 다시 확인해 주세요."
          : fileRequestStarted
            ? "파일 교체 결과를 확인하지 못했습니다. 공개 덱의 다운로드 파일을 확인한 후 다시 시도해 주세요."
            : "연결 오류가 발생했습니다. 다시 시도해 주세요.")
    } finally {
      editLock.current = false
      setEditSaving(false)
    }
  }

  return (
    <main className="min-h-screen bg-[#F3F4F6] px-3 py-5 sm:px-4 sm:py-12">
      <div className="mx-auto max-w-4xl space-y-4 sm:space-y-8">
        <header className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm sm:p-8">
          <Link href="/" className="text-2xl font-extrabold text-blue-600">📚 MyAnki</Link>
          <h1 className="mt-3 text-xl font-bold text-gray-900 sm:mt-5 sm:text-2xl">마이페이지</h1>
          <p className="mt-2 hidden text-sm text-gray-500 sm:block">프로필을 관리하고 내가 올린 덱과 좋아요를 누른 덱을 확인하세요.</p>
          {!loading && userId && (
            <nav aria-label="마이페이지 메뉴" className="mt-4 grid grid-cols-3 gap-1.5 border-t border-gray-100 pt-3 sm:mt-6 sm:flex sm:gap-2 sm:pt-4">
              {([["profile", "내 프로필"], ["uploads", "내가 올린 덱"], ["likes", "좋아요 보관함"]] as const).map(([tab, label]) => (
                <button key={tab} type="button" aria-pressed={accountTab === tab} disabled={saving || editSaving}
                  onClick={() => setAccountTab(tab)}
                  className={`rounded-lg px-1 py-3 text-xs font-semibold leading-5 [word-break:keep-all] disabled:opacity-60 sm:px-4 sm:text-sm ${accountTab === tab ? "bg-blue-600 text-white" : "bg-gray-100 text-gray-700 hover:bg-blue-50"}`}>
                  {label}
                </button>
              ))}
            </nav>
          )}
        </header>
        {!loading && userId && accountTab === "likes" && (
          <LikedDecks key={userId} userId={userId} />
        )}
        <section hidden={accountTab !== "profile"} className="mx-auto max-w-xl rounded-2xl border border-gray-200 bg-white p-6 shadow-sm sm:p-8">
          <h2 className="text-xl font-bold text-gray-900">내 프로필</h2>
          <p className="mt-2 text-sm text-gray-500">
            MyAnki에서 사용할 프로필을 관리하세요.
          </p>

          {loading ? (
            <p className="mt-8 text-sm text-gray-500">프로필을 불러오는 중...</p>
          ) : (
            <form onSubmit={handleSave} className="mt-8 space-y-5">
              <div>
                <label className="block text-sm font-semibold text-gray-700">이메일</label>
                <div className="mt-2 rounded-lg bg-gray-100 px-4 py-3 text-sm text-gray-600">
                  {email || "확인할 수 없음"}
                </div>
                <p className="mt-1 text-xs text-gray-500">
                  이메일은 이 페이지에서 변경할 수 없습니다.
                </p>
              </div>

              <div>
                <label htmlFor="nickname" className="block text-sm font-semibold text-gray-700">
                  닉네임
                </label>
                <input
                  id="nickname"
                  type="text"
                  required
                  minLength={2}
                  maxLength={12}
                  value={nickname}
                  onChange={(e) => {
                    setNickname(e.target.value)
                    setError("")
                    setMessage("")
                  }}
                  className="mt-2 w-full rounded-lg border border-gray-300 px-4 py-3 text-sm text-gray-900 outline-none focus:border-blue-500"
                />
                <p className="mt-1 text-xs text-gray-500">
                  2~12자 · 다른 회원과 중복할 수 없어요. 영문 대소문자는 구분하지 않아요.
                </p>
              </div>

              <div>
                <label htmlFor="bio" className="block text-sm font-semibold text-gray-700">
                  자기소개
                </label>
                <textarea
                  id="bio"
                  rows={4}
                  maxLength={300}
                  value={bio}
                  onChange={(e) => setBio(e.target.value)}
                  placeholder="나를 소개해 보세요."
                  className="mt-2 w-full rounded-lg border border-gray-300 px-4 py-3 text-sm text-gray-900 outline-none focus:border-blue-500"
                />
                <p className="mt-1 text-right text-xs text-gray-500">
                  {bio.length}/300자
                </p>
              </div>

              {error && (
                <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-600">
                  {error}
                </p>
              )}

              {message && (
                <p role="status" className="rounded-lg bg-blue-50 p-3 text-sm text-blue-700">
                  {message}
                </p>
              )}

              <button
                type="submit"
                disabled={saving || !userId}
                className="w-full rounded-lg bg-blue-600 py-3 font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
              >
                {saving ? "저장 중..." : "변경사항 저장"}
              </button>

              <Link
                href="/"
                className="block text-center text-sm font-medium text-gray-600 hover:text-blue-600"
              >
                ← 홈페이지로 돌아가기
              </Link>
            </form>
          )}
        </section>

        {!loading && userId && (
          <section hidden={accountTab !== "uploads"} className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm sm:p-8">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-bold text-gray-900">내가 올린 덱</h2>
                <p className="mt-1 text-sm text-gray-500">
                  최근 업로드 기록 최대 50건을 보여줘요.
                </p>
              </div>
              <Link
                href="/upload"
                className="rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700"
              >
                덱 업로드
              </Link>
            </div>

            {uploadsError && (
              <p role="alert" className="mt-5 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                {uploadsError}
              </p>
            )}

            {!uploadsError && myUploads.length === 0 ? (
              <div className="mt-6 rounded-xl border border-dashed border-gray-200 p-8 text-center">
                <p className="font-semibold text-gray-800">아직 올린 덱이 없어요.</p>
                <p className="mt-2 text-sm text-gray-500">
                  첫 번째 안키 덱을 공유해 보세요.
                </p>
              </div>
            ) : (
              <div className="mt-6 space-y-3">
                {myUploads.map((upload) => {
                  const isPublic =
                    upload.visibility === "public" && !!upload.published_deck_id
                  const label = statusLabel(upload)

                  return (
                    <div
                      key={upload.id}
                      className="rounded-xl border border-gray-200 p-4 sm:p-5"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <h3 className="break-words font-bold text-gray-900">
                            {upload.title || "제목 없는 덱"}
                          </h3>
                          <p className="mt-1 text-xs text-gray-500">
                            {upload.category || "기타"} · {formatDate(upload.created_at)}
                          </p>
                        </div>
                        <span
                          className={`rounded-full px-3 py-1 text-xs font-semibold ${
                            isPublic
                              ? "bg-green-50 text-green-700"
                              : "bg-gray-100 text-gray-600"
                          }`}
                        >
                          {label}
                        </span>
                      </div>

                      {isPublic && (
                        <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-2 rounded-lg bg-gray-50 px-3 py-2.5 text-sm tabular-nums">
                          <div className="flex items-center gap-2">
                            <dt className="text-gray-600">조회수</dt>
                            <dd className="font-semibold text-gray-900">{formatCount(upload.stats?.view_count)}</dd>
                          </div>
                          <div className="flex items-center gap-2">
                            <dt className="text-gray-600">다운로드</dt>
                            <dd className="font-semibold text-blue-700">{formatCount(upload.stats?.download_count)}</dd>
                          </div>
                        </dl>
                      )}

                      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 pt-3">
                        {isPublic && upload.published_deck_id ? (
                          <Link
                            href={`/decks/${encodeURIComponent(upload.published_deck_id)}`}
                            className="text-sm font-semibold text-blue-600 hover:underline"
                          >
                            공개된 덱 보기 →
                          </Link>
                        ) : (
                          <p className="text-xs text-gray-500">
                            현재 공개 상세 페이지를 열 수 없는 상태예요.
                          </p>
                        )}
                        {upload.status === "published" && upload.published_deck_id && (
                          <button
                            type="button"
                            onClick={() => editingUploadId === upload.id ? cancelDeckEdit() : beginDeckEdit(upload)}
                            disabled={editSaving}
                            aria-expanded={editingUploadId === upload.id}
                            className="rounded-lg border border-blue-200 px-3 py-2 text-sm font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                          >
                            {editingUploadId === upload.id ? "수정 닫기" : "덱 수정"}
                          </button>
                        )}
                      </div>

                      {editNotice?.id === upload.id && (
                        <p role="status" className="mt-3 rounded-lg bg-blue-50 p-3 text-sm text-blue-700">
                          {editNotice.text}
                        </p>
                      )}

                      {editingUploadId === upload.id && (
                        <form
                          onSubmit={(event) => handleDeckSave(event, upload.id)}
                          className="mt-4 space-y-4 rounded-xl border border-blue-100 bg-blue-50/40 p-4"
                        >
                          <h4 className="text-sm font-bold text-gray-900">덱 수정</h4>
                          <div>
                            <label htmlFor={`edit-deck-title-${upload.id}`} className="block text-sm font-semibold text-gray-700">
                              덱 제목
                            </label>
                            <input
                              id={`edit-deck-title-${upload.id}`}
                              type="text"
                              value={editTitle}
                              onChange={(event) => setEditTitle(event.target.value)}
                              minLength={2}
                              maxLength={100}
                              required
                              disabled={editSaving}
                              className="mt-2 w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-900 outline-none focus:border-blue-500 disabled:opacity-60"
                            />
                            <p className="mt-1 text-right text-xs text-gray-500">{editTitle.length}/100자</p>
                          </div>
                          <div>
                            <label htmlFor={`edit-deck-category-${upload.id}`} className="block text-sm font-semibold text-gray-700">
                              카테고리
                            </label>
                            <select
                              id={`edit-deck-category-${upload.id}`}
                              value={editCategory}
                              onChange={(event) => setEditCategory(event.target.value)}
                              required
                              disabled={editSaving}
                              className="mt-2 w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-900 outline-none focus:border-blue-500 disabled:opacity-60"
                            >
                              <option value="" disabled>카테고리를 선택해 주세요</option>
                              {EDIT_CATEGORIES.map((category) => (
                                <option key={category} value={category}>{category}</option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label htmlFor={`edit-deck-description-${upload.id}`} className="block text-sm font-semibold text-gray-700">
                              덱 설명 (선택)
                            </label>
                            <textarea
                              id={`edit-deck-description-${upload.id}`}
                              rows={4}
                              value={editDescription}
                              onChange={(event) => setEditDescription(event.target.value)}
                              maxLength={2000}
                              disabled={editSaving}
                              placeholder="덱의 학습 내용과 특징을 소개해 주세요."
                              className="mt-2 w-full resize-y rounded-lg border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-900 outline-none focus:border-blue-500 disabled:opacity-60"
                            />
                            <p className="mt-1 text-right text-xs text-gray-500">{editDescription.length}/2000자</p>
                          </div>
                          {isPublic && (
                            <div className="space-y-2 rounded-lg border border-gray-200 bg-white p-3">
                              <label htmlFor={`edit-file-${upload.id}`} className="block text-sm font-semibold text-gray-700">APKG 파일 교체 (선택)</label>
                              <input key={fileInputKey} id={`edit-file-${upload.id}`} type="file" accept=".apkg" disabled={editSaving}
                                onChange={(event) => {
                                  setEditFile(event.target.files?.[0] ?? null)
                                  setEditAgreed(false)
                                  setEditError("")
                                }}
                                className="block w-full text-sm text-gray-700 file:mr-3 file:rounded-lg file:border-0 file:bg-blue-50 file:px-3 file:py-2 file:font-semibold file:text-blue-700" />
                              <p className="text-xs text-gray-500">최대 50MB. 선택하지 않으면 기존 파일을 유지합니다.</p>
                              {editFile && (
                                <>
                                  <button type="button" disabled={editSaving} onClick={() => { setEditFile(null); setEditAgreed(false); setFileInputKey((key) => key + 1) }} className="text-sm font-medium text-blue-700">파일 선택 취소</button>
                                  <label className="flex items-start gap-2 text-sm text-gray-700">
                                    <input type="checkbox" checked={editAgreed} disabled={editSaving} onChange={(event) => setEditAgreed(event.target.checked)} className="mt-1" />
                                    새 파일을 공유할 권한이 있으며 타인의 저작권을 존중합니다.
                                  </label>
                                </>
                              )}
                            </div>
                          )}
                          {isPublic && (
                            <div className="space-y-3 rounded-lg border border-gray-200 bg-white p-3">
                              <div>
                                <h5 className="text-sm font-bold text-gray-800">미리보기 이미지 수정 (선택)</h5>
                                <p className="mt-1 text-xs leading-5 text-gray-500">
                                  1~5번 슬롯 · PNG/JPG/WebP · 각 1.9MB 이하. 선택하지 않은 슬롯은 그대로 유지돼요.
                                  삭제는 저장 버튼을 누를 때 적용되며 자동 복원되지 않아요.
                                </p>
                              </div>
                              {previewLoading ? (
                                <p className="text-sm text-gray-500">현재 미리보기를 불러오는 중...</p>
                              ) : (
                                <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                                  {PREVIEW_SLOTS.map((slot) => {
                                    const previous = savedPreviews.find((image) => image.slot === slot)
                                    const localFile = previewFiles[slot - 1]
                                    const localUrl = previewLocalUrls[slot - 1]
                                    const markedForDelete = previewDeletes.includes(slot)
                                    return (
                                      <div key={slot} className="min-w-0 rounded-xl border border-gray-200 bg-gray-50 p-2">
                                        <p className="mb-2 text-center text-xs font-semibold text-gray-700">{slot}번</p>
                                        <div className="flex aspect-[3/4] items-center justify-center overflow-hidden rounded-lg bg-white">
                                          {(localUrl || (!markedForDelete && previous?.signedUrl)) ? (
                                            // 업로드할 로컬 이미지 또는 서버가 발급한 만료형 미리보기 URL입니다.
                                            // eslint-disable-next-line @next/next/no-img-element
                                            <img src={localUrl || previous?.signedUrl} alt={`${slot}번 미리보기`} className="h-full w-full object-contain" />
                                          ) : (
                                            <span className="text-center text-xs text-gray-400">{markedForDelete ? "삭제 예정" : "빈 슬롯"}</span>
                                          )}
                                        </div>
                                        <p className="mt-2 truncate text-center text-xs text-gray-500">
                                          {localFile ? "새 이미지 선택됨" : markedForDelete ? "저장 시 삭제" : previous?.source === "manual" ? "직접 등록" : previous?.source === "automatic" ? "자동 생성" : "등록 없음"}
                                        </p>
                                        <label className="mt-2 block cursor-pointer rounded-md bg-blue-50 px-2 py-2 text-center text-xs font-semibold text-blue-700 hover:bg-blue-100">
                                          {previous ? "이미지 교체" : "이미지 추가"}
                                          <input type="file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                                            disabled={editSaving || previewLoading}
                                            className="sr-only"
                                            onChange={(event) => {
                                              choosePreview(slot, event.target.files?.[0] ?? null)
                                              event.currentTarget.value = ""
                                            }} />
                                        </label>
                                        {(previous || localFile || markedForDelete) && (
                                          <button type="button" disabled={editSaving || previewLoading}
                                            onClick={() => {
                                              if (markedForDelete) togglePreviewDelete(slot)
                                              else if (localFile) choosePreview(slot, null)
                                              else togglePreviewDelete(slot)
                                            }}
                                            className="mt-1 w-full py-1 text-xs font-medium text-red-600 hover:underline disabled:opacity-50">
                                            {markedForDelete ? "삭제 취소" : localFile ? "선택 취소" : "이미지 삭제"}
                                          </button>
                                        )}
                                      </div>
                                    )
                                  })}
                                </div>
                              )}
                              {previewError && (
                                <p role="alert" className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">{previewError}</p>
                              )}
                            </div>
                          )}
                          {editError && (
                            <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{editError}</p>
                          )}
                          <div className="flex flex-wrap gap-2">
                            <button
                              type="submit"
                              disabled={editSaving}
                              className="rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
                            >
                              {editSaving ? "저장 중..." : "변경사항 저장"}
                            </button>
                            <button
                              type="button"
                              onClick={cancelDeckEdit}
                              disabled={editSaving}
                              className="rounded-lg border border-gray-300 bg-white px-5 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60"
                            >
                              취소
                            </button>
                          </div>
                          <p className="text-xs leading-5 text-gray-500">
                            새 파일을 선택하면 파일 검사 후 교체하고 덱 정보를 저장합니다. 공개 상태는 변경하지 않습니다.
                          </p>
                        </form>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            <p className="mt-5 text-xs leading-5 text-gray-500">
              공개 완료된 덱의 정보와 APKG 파일, 미리보기 이미지를 수정할 수 있어요. 일부 항목이 실패하면 성공한 변경사항은 유지될 수 있습니다.
            </p>
          </section>
        )}
      </div>
    </main>
  )
}
