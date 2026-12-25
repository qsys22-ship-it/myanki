'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import Link from 'next/link'
import { createClient } from '@supabase/supabase-js'

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
)

type Reason = '' | 'copyright' | 'malware' | 'inappropriate' | 'other'

type Props = {
  deckId: string
}

export default function ReportDeckButton({ deckId }: Props) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState<Reason>('')
  const [details, setDetails] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [completed, setCompleted] = useState(false)
  const [message, setMessage] = useState('')
  const [loginRequired, setLoginRequired] = useState(false)
  const reasonRef = useRef<HTMLSelectElement>(null)

  useEffect(() => {
    if (!open) return

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    reasonRef.current?.focus()
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, submitting])

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting || completed) return

    const trimmedDetails = details.trim()
    if (!reason) {
      setMessage('신고 사유를 선택해 주세요.')
      return
    }
    if (reason === 'other' && !trimmedDetails) {
      setMessage('기타 사유를 간단히 적어 주세요.')
      return
    }
    if (trimmedDetails.length > 1000) {
      setMessage('상세 내용은 1,000자 이하로 입력해 주세요.')
      return
    }

    setSubmitting(true)
    setLoginRequired(false)
    setMessage('')

    try {
      const { data: authData, error: authError } = await supabase.auth.getUser()
      if (authError || !authData.user) {
        setLoginRequired(true)
        setMessage('신고하려면 로그인이 필요해요.')
        return
      }

      const { error } = await supabase.from('deck_reports').insert({
        deck_id: deckId,
        reporter_id: authData.user.id,
        reason,
        details: trimmedDetails,
      })

      if (error) {
        if (error.code === '23505') {
          setCompleted(true)
          setMessage('이 덱은 이미 신고하셨어요. 접수된 내용은 확인할 수 있어요.')
        } else {
          console.error('덱 신고 접수 실패:', error.code, error.message)
          setMessage('신고를 접수하지 못했어요. 잠시 후 다시 시도해 주세요.')
        }
        return
      }

      setCompleted(true)
      setMessage('신고가 접수됐어요. 알려주셔서 감사합니다!')
    } catch {
      setMessage('연결에 문제가 생겼어요. 잠시 후 다시 시도해 주세요.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-semibold text-gray-700 hover:border-gray-400 hover:bg-gray-50"
      >
        <span aria-hidden="true">⚑</span>
        신고하기
      </button>

      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/50 p-4"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !submitting) setOpen(false)
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="deck-report-title"
            className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl sm:p-8"
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 id="deck-report-title" className="text-xl font-bold text-gray-900">
                  덱 신고하기
                </h2>
                <p className="mt-2 text-sm leading-6 text-gray-600">
                  확인이 필요한 덱을 알려주세요. 신고 내용은 다른 회원에게 공개되지 않아요.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                disabled={submitting}
                aria-label="신고 창 닫기"
                className="rounded-lg px-2 py-1 text-2xl text-gray-500 hover:bg-gray-100 disabled:opacity-50"
              >
                ×
              </button>
            </div>

            {completed ? (
              <div className="mt-6 rounded-xl bg-blue-50 p-5 text-center">
                <p role="status" className="font-semibold text-blue-800">{message}</p>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="mt-5 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-blue-700"
                >
                  확인
                </button>
              </div>
            ) : (
              <form onSubmit={handleSubmit} className="mt-6 space-y-5">
                <div>
                  <label htmlFor="deck-report-reason" className="block text-sm font-semibold text-gray-800">
                    신고 사유 <span className="text-red-500">*</span>
                  </label>
                  <select
                    ref={reasonRef}
                    id="deck-report-reason"
                    required
                    value={reason}
                    onChange={(event) => setReason(event.target.value as Reason)}
                    disabled={submitting}
                    className="mt-2 w-full rounded-lg border border-gray-300 bg-white px-3 py-3 text-sm text-gray-900 focus:border-blue-500 focus:outline-none"
                  >
                    <option value="">신고 사유를 선택해 주세요</option>
                    <option value="copyright">저작권 침해 의심</option>
                    <option value="malware">악성 파일 의심</option>
                    <option value="inappropriate">부적절한 콘텐츠</option>
                    <option value="other">기타</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="deck-report-details" className="block text-sm font-semibold text-gray-800">
                    상세 내용 {reason === 'other' ? '(필수)' : '(선택)'}
                  </label>
                  <textarea
                    id="deck-report-details"
                    value={details}
                    onChange={(event) => setDetails(event.target.value)}
                    disabled={submitting}
                    required={reason === 'other'}
                    maxLength={1000}
                    rows={4}
                    placeholder="어떤 문제가 있었는지 알려주시면 확인에 도움이 돼요."
                    className="mt-2 w-full resize-y rounded-lg border border-gray-300 px-3 py-3 text-sm text-gray-900 focus:border-blue-500 focus:outline-none"
                  />
                  <p className="mt-1 text-right text-xs text-gray-400">{details.length}/1000</p>
                </div>

                {message && (
                  <div role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
                    {message}
                    {loginRequired && (
                      <div className="mt-2">
                        <Link href="/login" className="font-semibold text-blue-700 underline">
                          로그인하러 가기
                        </Link>
                      </div>
                    )}
                  </div>
                )}

                <p className="text-xs leading-5 text-gray-500">
                  신고만으로 덱이 자동 삭제되지는 않으며, 확인 후 필요한 조치가 이루어집니다.
                </p>
                <button
                  type="submit"
                  disabled={!reason || submitting}
                  className="w-full rounded-lg bg-blue-600 px-5 py-3 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-gray-300"
                >
                  {submitting ? '접수 중...' : '신고 접수하기'}
                </button>
              </form>
            )}
          </section>
        </div>
      )}
    </>
  )
}
