"use client"

import Link from "next/link"
import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { createPortal } from "react-dom"
import { createClient } from "@supabase/supabase-js"

// app/decks/[id]/ReportDeckButton.tsx · 150-4
const sources = { deck: "덱", board_post: "게시글", board_comment: "게시판 댓글", deck_comment: "덱 댓글" }
type Source = keyof typeof sources
type Target = { source: Source; id: string; nickname?: string; viewer?: string | null }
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
const messages: Record<string, string> = {
  accepted: "신고를 접수했어요. 알려주셔서 감사합니다.",
  duplicate: "같은 대상에 대해 이미 접수한 신고가 있어요.",
  unavailable: "삭제되었거나 비공개로 바뀌었어요. 새로고침 후 확인해 주세요.",
  self: "본인의 글, 댓글이나 닉네임은 신고할 수 없어요.",
  name_changed: "닉네임이 바뀌었거나 확인할 수 없어요. 새로고침 후 다시 확인해 주세요.",
  invalid: "신고 사유와 상세 내용을 확인해 주세요.",
  login_required: "다시 로그인해 주세요.",
}
const makeClient = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { autoRefreshToken: false, detectSessionInUrl: false },
  })
let browserClient: ReturnType<typeof makeClient> | undefined
function client() {
  browserClient ??= makeClient()
  return browserClient
}
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const button = "min-h-10 rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-50 "
const blue = button + "bg-blue-600 text-white hover:bg-blue-700"
const gray = button + "border border-gray-200 bg-white text-gray-700 hover:bg-gray-50"

// 홈과 동일한 공개 데이터에서 가져옵니다. 대상 작성자는 저장 시 DB에서 재확인합니다.
async function uploaderName(deckId: string, signal: AbortSignal) {
  if (!uuid.test(deckId)) return ""
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const options = {
    headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY! },
    cache: "no-store" as const,
    signal,
  }
  const deck = await fetch(
    base + "/rest/v1/decks?select=uploader_id&is_published=eq.true&id=eq." + deckId + "&limit=1",
    options,
  )
  if (!deck.ok) return ""
  const id = (await deck.json())?.[0]?.uploader_id
  if (typeof id !== "string" || !uuid.test(id)) return ""
  const profile = await fetch(base + "/rest/v1/profiles?select=nickname&id=eq." + id + "&limit=1", options)
  if (!profile.ok) return ""
  const name = (await profile.json())?.[0]?.nickname
  return typeof name === "string" ? name.trim() : ""
}

function Dialog({ item, close }: { item: Target; close: () => void }) {
  const { source, id, viewer } = item
  const deck = source === "deck"
  const titleId = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const sendLock = useRef(false)
  const [name, setName] = useState(item.nickname === "작성자 정보 없음" ? "" : item.nickname?.trim() || "")
  const [loadingName, setLoadingName] = useState(deck)
  const [reason, setReason] = useState("")
  const [details, setDetails] = useState("")
  const [busy, setBusy] = useState(false)
  const [login, setLogin] = useState(viewer === null)
  const [done, setDone] = useState("")
  const [error, setError] = useState("")
  const length = Array.from(details).length
  const named = reason === "nickname"
  const options = deck
    ? ["copyright", "malware", "inappropriate", "nickname", "other"]
    : ["spam", "abuse", "privacy", "nickname", "copyright", "inappropriate", "other"]
  const ready =
    Boolean(reason) &&
    (!named || Boolean(name)) &&
    length <= 1000 &&
    (reason !== "other" || /[^\s\u200B-\u200F\u2060\uFEFF]/.test(details))
  useEffect(() => {
    const el = dialog.current
    el?.showModal()
    const controller = new AbortController()
    if (deck) {
      void uploaderName(id, controller.signal)
        .then((value) => {
          if (!controller.signal.aborted) setName(value)
        })
        .catch(() => undefined)
        .finally(() => {
          if (!controller.signal.aborted) setLoadingName(false)
        })
    }
    return () => {
      controller.abort()
      el?.close()
    }
  }, [deck, id])

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (sendLock.current || !ready || done) return
    sendLock.current = true
    setBusy(true)
    setError("")
    const fallback = "접수 결과를 확인할 수 없어요. 잠시 후 다시 시도해 주세요."
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 20000)
    try {
      const db = client()
      const { data, error: authError } = await db.auth.getSession()
      const user = data.session?.user
      if (authError || !user || ("is_anonymous" in user && user.is_anonymous)) {
        setLogin(true)
        return
      }
      if (viewer && user.id !== viewer) {
        setError("계정이 바뀌었어요. 새로고침 후 다시 시도해 주세요.")
        return
      }
      const note = details.trim()
      if (deck && !named) {
        // 기존 덱 파일 신고 및 중복 기준을 유지합니다.
        const res = await db
          .from("deck_reports")
          .insert({
            deck_id: id,
            reporter_id: user.id,
            reason,
            details: note,
          })
          .abortSignal(controller.signal)
        if (res.error?.code === "23505") {
          setDone("이미 신고한 덱이에요.")
          return
        }
        if (res.error) {
          setError(fallback)
          return
        }
        setDone(messages.accepted)
      } else {
        const res = await db
          .rpc("myanki_submit_report", {
            p_source: source,
            p_id: id,
            p_reason: reason,
            p_details: note,
            p_nickname: named ? name : null,
          })
          .abortSignal(controller.signal)
        if (res.error) {
          if (res.status === 401) setLogin(true)
          else setError(fallback)
          return
        }
        const code = String(res.data)
        if (code === "login_required") setLogin(true)
        else if (code === "accepted" || code === "duplicate") setDone(messages[code])
        else setError(messages[code] || fallback)
      }
    } catch {
      setError(fallback)
    } finally {
      window.clearTimeout(timer)
      sendLock.current = false
      setBusy(false)
    }
  }

  return createPortal(
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault()
        if (!sendLock.current) close()
      }}
      className="fixed inset-0 m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-2xl bg-white p-0 text-left text-gray-900 shadow-xl backdrop:bg-gray-950/50"
    >
      <div className="p-5 sm:p-7">
        <div className="flex items-center justify-between gap-4">
          <h2 id={titleId} className="text-xl font-bold">
            {named ? "닉네임" : sources[source]} 신고하기
          </h2>
          <button
            type="button"
            aria-label="신고 창 닫기"
            disabled={busy}
            onClick={close}
            className="rounded-lg px-3 py-1 text-2xl text-gray-500 hover:bg-gray-100"
          >
            ×
          </button>
        </div>
        {done ? (
          <div className="mt-5">
            <p role="status" className="rounded-xl bg-blue-50 p-4 text-sm font-semibold leading-6 text-blue-900">
              {done}
            </p>
            <button type="button" className={blue + " mt-5 w-full"} onClick={close}>
              확인
            </button>
          </div>
        ) : login ? (
          <div className="mt-5">
            <p className="mb-4 text-sm">신고하려면 로그인해 주세요.</p>
            <Link href="/login" className={blue + " inline-block"}>
              로그인하기
            </Link>
          </div>
        ) : (
          <form className="mt-5 space-y-4" onSubmit={submit}>
            <p className="text-sm leading-6 text-gray-600">
              신고 내용은 운영자가 검토해요. 신고만으로 글이나 계정이 삭제되지는 않아요.
            </p>
            <label className="block text-sm font-semibold">
              신고 사유
              <select
                required
                disabled={busy}
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value)
                  setError("")
                }}
                className="mt-2 block w-full rounded-lg border border-gray-300 bg-white p-3 text-sm font-normal"
              >
                <option value="">사유를 선택해 주세요</option>
                {options.map((s) => (
                  <option key={s} value={s}>
                    {reasons[s]}
                  </option>
                ))}
              </select>
            </label>
            {named && (
              <p className="rounded-lg bg-blue-50 p-3 text-sm leading-6 text-blue-900" role="status">
                {loadingName ? (
                  "닉네임 확인 중…"
                ) : name ? (
                  <>
                    신고할 닉네임　<bdi className="font-bold">{name}</bdi>
                  </>
                ) : (
                  "작성자 닉네임을 확인할 수 없어요. 새로고침해 주세요."
                )}
              </p>
            )}
            <label className="block text-sm font-semibold">
              상세 내용 {reason === "other" ? "(필수)" : "(선택)"}
              <textarea
                rows={4}
                value={details}
                required={reason === "other"}
                readOnly={busy}
                aria-invalid={length > 1000}
                onChange={(e) => {
                  setDetails(e.target.value)
                  setError("")
                }}
                className="mt-2 block w-full resize-y rounded-lg border border-gray-300 p-3 text-sm font-normal"
                placeholder="확인에 필요한 내용만 적어 주세요. 개인정보는 제외해 주세요."
              />
            </label>
            <p className={length > 1000 ? "text-right text-xs text-red-700" : "text-right text-xs text-gray-500"}>
              {length} / 1,000자
            </p>
            {error && (
              <p role="alert" className="text-sm text-red-700">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" disabled={busy} className={gray} onClick={close}>
                취소
              </button>
              <button type="submit" disabled={busy || !ready} className={blue}>
                {busy ? "접수 중…" : "신고 접수하기"}
              </button>
            </div>
          </form>
        )}
      </div>
    </dialog>,
    document.body,
  )
}

export function ReportButton(item: Target) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const deck = item.source === "deck"
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-label={deck ? "덱 신고하기" : (item.nickname || "작성자") + " " + sources[item.source] + " 신고하기"}
        className={
          deck
            ? gray
            : "min-h-9 shrink-0 rounded-lg px-2 text-xs font-medium text-gray-500 hover:bg-red-50 hover:text-red-700"
        }
        onClick={() => setOpen(true)}
      >
        {deck && <span aria-hidden="true">⚑ </span>}
        {deck ? "신고하기" : "신고"}
      </button>
      {open && (
        <Dialog
          key={item.source + item.id + (item.viewer ?? "")}
          item={item}
          close={() => {
            setOpen(false)
            window.requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
          }}
        />
      )}
    </>
  )
}

export default function ReportDeckButton({ deckId }: { deckId: string }) {
  return <ReportButton source="deck" id={deckId} />
}
