"use client"

import Link from "next/link"
import { useCallback, useEffect, useRef, useState } from "react"
import { createClient } from "@supabase/supabase-js"

// app/decks/[id]/DeckLikeButton.tsx
// 로그인 정보는 기존 마이페이지와 같은 Supabase 프로젝트에서 읽습니다.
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

type Method = "GET" | "POST" | "DELETE"
type LikeState = { count: number | null; liked: boolean | null; userId: string | null }

export default function DeckLikeButton({ deckId }: { deckId: string }) {
  return <LikeControl key={deckId} deckId={deckId.toLowerCase()} />
}

function LikeControl({ deckId }: { deckId: string }) {
  const [state, setState] = useState<LikeState | null>(null)
  const [busy, setBusy] = useState(true)
  const [message, setMessage] = useState("")
  const [loginPrompt, setLoginPrompt] = useState(false)
  const active = useRef<AbortController | null>(null)

  const run = useCallback(async (method: Method, previous?: LikeState) => {
    // 더블 클릭으로 요청이 두 번 나가지 않도록 합니다.
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    const timer = window.setTimeout(() => controller.abort(), 15000)
    const current = () => active.current === controller
    setBusy(true)
    setMessage("")
    setLoginPrompt(false)

    try {
      const { data, error } = await getClient().auth.getSession()
      if (!current()) return
      if (error) throw new Error("session")
      const session = data.session
      const userId = session?.user.id ?? null
      // 계정이 바뀌었다면 새 계정의 상태만 조회합니다.
      if (method !== "GET" && (!session || previous?.userId !== userId)) {
        method = "GET"
        setState(null)
        if (!session) setLoginPrompt(true)
      }

      const url = `/api/deck-likes?deckId=${encodeURIComponent(deckId)}`
      const request = (verb: Method, token?: string) => fetch(url, {
        method: verb,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        cache: "no-store",
        signal: controller.signal,
      })

      let response = await request(method, session?.access_token)
      if (!current()) return
      let guest = !session
      if (response.status === 401 && session) {
        // 로그인 만료 시 공개 합계만 표시합니다. 변경 요청은 재전송하지 않습니다.
        guest = true
        setLoginPrompt(true)
        response = await request("GET")
      }

      let result = await response.json()
      if (!current()) return
      if (!response.ok || result?.success !== true || result.deckId !== deckId) {
        if (response.status === 404) {
          setState(null)
          setMessage("공개된 덱을 찾을 수 없어요.")
          return
        }
        throw new Error("request")
      }

      // 저장은 됐지만 집계가 늦을 때는 좋아요를 다시 누르지 않고 조회만 합니다.
      if (method !== "GET" && !guest && result.refreshRequired === true) {
        if (typeof result.liked !== "boolean") throw new Error("status")
        setState({ count: null, liked: result.liked, userId })
        response = await request("GET", session?.access_token)
        result = await response.json()
        if (!current()) return
      }

      if (!response.ok || result?.success !== true || result.deckId !== deckId ||
          !Number.isSafeInteger(result.likeCount) || result.likeCount < 0 ||
          (guest ? result.liked !== null : typeof result.liked !== "boolean")) {
        throw new Error("response")
      }

      setState({ count: result.likeCount, liked: result.liked, userId: guest ? null : userId })
    } catch {
      if (current()) {
        setMessage("좋아요 상태를 확인하지 못했어요.")
      }
    } finally {
      window.clearTimeout(timer)
      if (current()) {
        active.current = null
        setBusy(false)
      }
    }
  }, [deckId])

  useEffect(() => {
    let lastId: string | null | undefined
    let pending: number | undefined
    let mounted = true
    function cancel() {
      active.current?.abort()
      active.current = null
    }

    // 초기 로그인 상태와 다른 탭에서의 로그인·로그아웃을 반영합니다.
    const { data } = getClient().auth.onAuthStateChange((_event, session) => {
      if (!mounted) return
      const id = session?.user.id ?? null
      if (lastId === id) return
      lastId = id
      cancel()
      setState(null)
      setBusy(true)
      // 인증 콜백이 종료된 뒤에 세션을 읽습니다.
      window.clearTimeout(pending)
      pending = window.setTimeout(() => { void run("GET") }, 0)
    })

    function refresh() {
      if (!active.current && document.visibilityState === "visible") void run("GET")
    }
    window.addEventListener("pageshow", refresh)
    document.addEventListener("visibilitychange", refresh)

    return () => {
      mounted = false
      window.clearTimeout(pending)
      data.subscription.unsubscribe()
      window.removeEventListener("pageshow", refresh)
      document.removeEventListener("visibilitychange", refresh)
      cancel()
    }
  }, [run])

  function toggle() {
    if (!state || busy || message || active.current) return
    if (state.liked === null) {
      setLoginPrompt(true)
      return
    }
    void run(state.liked ? "DELETE" : "POST", state)
  }

  const liked = state?.liked === true
  const count = state?.count?.toLocaleString("ko-KR") ?? "—"

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <button
        type="button"
        onClick={toggle}
        disabled={!state || busy || Boolean(message)}
        aria-pressed={liked}
        aria-busy={busy}
        title={liked ? "좋아요 취소" : "좋아요"}
        className={`inline-flex min-h-11 items-center gap-2 rounded-full border px-4 py-2 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-60 ${liked
          ? "border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100"
          : "border-gray-200 bg-white text-gray-700 hover:border-rose-300 hover:text-rose-600"}`}
      >
        <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24"
          fill={liked ? "currentColor" : "none"} stroke="currentColor"
          strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78L12 21.23l8.84-8.84a5.5 5.5 0 0 0 0-7.78Z" />
        </svg>
        좋아요
        <span className="tabular-nums" aria-live="polite">{count}</span>
      </button>
      <div role="status" className="text-sm text-gray-600">
        {message ? (
          <>
            {message}{" "}
            <button type="button" onClick={() => void run("GET")} disabled={busy}
              className="font-semibold text-blue-700 underline underline-offset-2">
              다시 확인
            </button>
          </>
        ) : loginPrompt ? (
          <>
            좋아요를 누르려면{" "}
            <Link href="/login" className="font-semibold text-blue-700 underline underline-offset-2">
              로그인
            </Link>
            해 주세요.
          </>
        ) : busy ? <span className="sr-only">좋아요 확인 중</span> : null}
      </div>
    </div>
  )
}
