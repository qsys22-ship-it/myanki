"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useEffect, useState, type FormEvent } from "react"
import { createClient } from "@supabase/supabase-js"

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
)

type UploadRecord = {
  id: string
  title: string
  category: string | null
  status: string
  published_deck_id: string | null
  created_at: string | null
}

type DeckVisibility = "public" | "not_public" | "unknown" | "not_published"
type MyUpload = UploadRecord & { visibility: DeckVisibility }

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

function formatDate(value: string | null) {
  if (!value) return "날짜 정보 없음"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "날짜 정보 없음"
  return new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium" }).format(date)
}

export default function AccountPage() {
  const router = useRouter()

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
            .select("id, title, category, status, published_deck_id, created_at")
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

        if (deckIds.length > 0) {
          const { data: publishedDecks, error: decksError } = await supabase
            .from("decks")
            .select("id, is_published")
            .in("id", deckIds)
            .eq("is_published", true)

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
          visibility:
            upload.status !== "published"
              ? "not_published"
              : !upload.published_deck_id || publicDeckIds === null
                ? "unknown"
                : publicDeckIds.has(upload.published_deck_id)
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

  async function handleSave(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving || !userId) return

    setError("")
    setMessage("")

    const name = nickname.trim()
    const introduction = bio.trim()

    if (name.length < 2 || name.length > 30) {
      setError("닉네임은 2~30자로 입력해 주세요.")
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
        setError("프로필 저장에 실패했습니다.")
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

  return (
    <main className="min-h-screen bg-[#F3F4F6] px-4 py-12">
      <div className="mx-auto max-w-4xl space-y-8">
        <section className="mx-auto max-w-xl rounded-2xl border border-gray-200 bg-white p-8 shadow-sm">
          <Link href="/" className="text-2xl font-extrabold text-blue-600">
            📚 MyAnki
          </Link>

          <h1 className="mt-8 text-2xl font-bold text-gray-900">내 계정</h1>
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
                  maxLength={30}
                  value={nickname}
                  onChange={(e) => setNickname(e.target.value)}
                  className="mt-2 w-full rounded-lg border border-gray-300 px-4 py-3 text-sm text-gray-900 outline-none focus:border-blue-500"
                />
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
          <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm sm:p-8">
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

                      <div className="mt-4 border-t border-gray-100 pt-3">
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
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            <p className="mt-5 text-xs leading-5 text-gray-500">
              덱 제목·설명과 미리보기 수정 기능은 다음 단계에서 추가할 예정이에요.
            </p>
          </section>
        )}
      </div>
    </main>
  )
}
