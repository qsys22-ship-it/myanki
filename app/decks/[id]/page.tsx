import Link from 'next/link'
import Script from 'next/script'
import { createElement } from 'react'
import PreviewSlider from "./PreviewSlider";
import ReportDeckButton from "./ReportDeckButton";
import DeckLikeButton from "./DeckLikeButton";
import DeckComments from "./DeckComments";
export const instant = false
type Deck = {
  id: number | string
  title: string
  description?: string | null
  category?: string | null
  file_url?: string | null
}
type PreviewImage = {
  id: string
  deck_id: string
  storage_path: string
  display_order: number
}
type PageProps = {
  params: Promise<{ id: string }>
}

// Railway에 설정된 현재 환경의 Supabase 프로젝트를 사용합니다.
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!

// 저장 경로는 유지하고 다운로드할 때만 현재 덱 제목을 사용합니다.
function getDownloadUrl(fileUrl: string, title: string): string {
  try {
    const url = new URL(fileUrl)
    if (url.origin !== new URL(supabaseUrl).origin ||
        !url.pathname.startsWith('/storage/v1/object/public/')) {
      return fileUrl
    }
    const cleaned = title.normalize('NFC')
      .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_')
      .trim()
      .replace(/\.apkg$/i, '')
      .replace(/[. ]+$/g, '')
    let name = Array.from(cleaned).slice(0, 80).join('') || 'MyAnki-deck'
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) {
      name = '_' + name
    }
    // 기존 파일 교체용 v 파라미터도 유지합니다.
    url.searchParams.set('download', `${name}.apkg`)
    return url.toString()
  } catch {
    return fileUrl
  }
}

// 집계 코드는 고정된 문자열입니다. 덱 ID는 React가 렌더링한 data 속성에서 읽습니다.
// Next.js에서 화면을 이동해도 새로 표시된 덱마다 연결하고, 떠날 때 리스너를 해제합니다.
const deckMetricsScript = String.raw`
(() => {
  const tag = 'myanki-deck-metrics'
  if (!window.customElements || customElements.get(tag)) return

  const storageKey = 'myanki.deckVisit.v1'
  const idleLimit = 30 * 60 * 1000
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const pending = new Set()
  let memoryVisit = null

  // 회원 정보와 무관한 임시 ID를 같은 사이트의 탭끼리 공유합니다.
  function getVisitId() {
    const now = Date.now()
    let visit = memoryVisit
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || 'null')
      if (saved && uuid.test(saved.id) && Number.isFinite(saved.last)) visit = saved
    } catch {
      // 저장소를 쓸 수 없으면 현재 화면의 메모리만 이용합니다.
    }
    if (!visit || visit.last > now || now - visit.last >= idleLimit) {
      visit = { id: crypto.randomUUID(), last: now }
    }
    memoryVisit = { id: visit.id, last: now }
    try {
      localStorage.setItem(storageKey, JSON.stringify(memoryVisit))
    } catch {
      // 저장 공간이 부족해도 파일 다운로드는 그대로 진행합니다.
    }
    return memoryVisit.id
  }

  async function record(deckId, type) {
    const key = deckId + ':' + type
    if (pending.has(key)) return
    pending.add(key)
    try {
      const response = await fetch('/api/deck-metrics', {
        method: 'POST',
        mode: 'same-origin',
        cache: 'no-store',
        keepalive: true,
        headers: {
          'x-deck-id': deckId,
          'x-deck-event': type,
          'x-deck-visit': getVisitId()
        }
      })
      if (!response.ok) console.warn('덱 집계 응답 오류', response.status)
    } catch {
      // 이미 서버에 반영됐을 수 있어 자동으로 다시 보내지 않습니다.
      console.warn('덱 집계 요청을 확인하지 못했어요.')
    } finally {
      pending.delete(key)
    }
  }

  customElements.define(tag, class extends HTMLElement {
    connectedCallback() {
      const deckId = this.dataset.deckId
      const section = this.parentElement
      if (!section || !uuid.test(deckId)) return

      const onDownload = (event) => {
        if (!event.isTrusted || event.defaultPrevented) return
        if (event.type === 'auxclick' && event.button !== 1) return
        if (!(event.target instanceof Element)) return
        const link = event.target.closest('a[data-deck-download][href]')
        if (link && section.contains(link)) void record(deckId, 'download')
      }
      section.addEventListener('click', onDownload)
      section.addEventListener('auxclick', onDownload)

      // 백그라운드 탭, 사전 렌더링, 숨겨진 이전 화면은 조회로 세지 않습니다.
      let sent = false
      let observer
      const onVisible = () => {
        if (sent || !this.isConnected || document.visibilityState !== 'visible') return
        if (document.prerendering || !section.getClientRects().length) return
        sent = true
        observer?.disconnect()
        void record(deckId, 'view')
      }
      const onPageShow = (event) => {
        if (event.persisted) {
          sent = false
          onVisible()
        }
      }
      document.addEventListener('visibilitychange', onVisible)
      document.addEventListener('prerenderingchange', onVisible)
      window.addEventListener('pageshow', onPageShow)
      if (window.ResizeObserver) {
        observer = new ResizeObserver(onVisible)
        observer.observe(section)
      }
      onVisible()

      this.cleanup = () => {
        observer?.disconnect()
        section.removeEventListener('click', onDownload)
        section.removeEventListener('auxclick', onDownload)
        document.removeEventListener('visibilitychange', onVisible)
        document.removeEventListener('prerenderingchange', onVisible)
        window.removeEventListener('pageshow', onPageShow)
      }
    }

    disconnectedCallback() {
      this.cleanup?.()
    }
  })
})()
`

export default async function DeckDetailPage({ params }: PageProps) {
  const { id } = await params
  let deck: Deck | null = null
  let previewImages: PreviewImage[] = []
  let previewUrls: string[] = []
  let error = ''

  try {
    const url = new URL(`${supabaseUrl}/rest/v1/decks`)
    url.searchParams.set('select', 'id,title,description,category,file_url')
    url.searchParams.set('id', `eq.${id}`)
    url.searchParams.set('is_published', 'eq.true')
    url.searchParams.set('limit', '1')

    const response = await fetch(url.toString(), {
      headers: { apikey: supabaseKey },
      cache: 'no-store',
    })

    if (!response.ok) throw new Error(`서버 응답 오류: ${response.status}`)
    const data: Deck[] = await response.json()
    deck = data[0] ?? null
    if (deck) {
  const previewsUrl = new URL(`${supabaseUrl}/rest/v1/deck_preview_images`)
  previewsUrl.searchParams.set('select', 'id,deck_id,storage_path,display_order')
  previewsUrl.searchParams.set('deck_id', `eq.${id}`)
  previewsUrl.searchParams.set('order', 'display_order.asc')
  previewsUrl.searchParams.set('limit', '5')

  const previewsResponse = await fetch(previewsUrl.toString(), {
    headers: { apikey: supabaseKey },
    cache: 'no-store',
  })

  if (previewsResponse.ok) {
    previewImages = (await previewsResponse.json()) as PreviewImage[]
    if (previewImages.length > 0) {
  const signedResponse = await fetch(
    `${supabaseUrl}/storage/v1/object/sign/deck-previews`,
    {
      method: 'POST',
      headers: {
        apikey: supabaseKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        paths: previewImages.map((image) => image.storage_path),
        expiresIn: 3600,
      }),
      cache: 'no-store',
    }
  )

  if (signedResponse.ok) {
    const signed = (await signedResponse.json()) as {
      signedURL?: string
    }[]

    previewUrls = signed.flatMap((item) =>
      item.signedURL
        ? [`${supabaseUrl}/storage/v1${item.signedURL}`]
        : []
    )
  }
}
  }
}
  } catch (err) {
    error = err instanceof Error ? err.message : '알 수 없는 오류가 발생했어요.'
  }

  return (
    <div className="min-h-screen bg-[#F3F4F6] text-[#1F2937]">
      <header className="border-b border-gray-200 bg-white">
        <div className="mx-auto max-w-5xl items-center justify-between px-4 py-5 sm:px-6">
          <Link href="/" className="text-2xl font-extrabold text-blue-600">📚 MyAnki</Link>
          <Link href="/" className="text-sm font-medium text-gray-600 hover:text-blue-600">← 덱 목록으로</Link>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-10 sm:px-6">
        {error ? (
          <div className="rounded-2xl border border-red-200 bg-white p-8">
            <h1 className="text-xl font-bold">덱을 불러오지 못했어요.</h1>
            <p className="mt-2 text-sm text-red-700">{error}</p>
            <Link href="/" className="mt-6 inline-block text-sm font-semibold text-blue-600">홈으로 돌아가기 →</Link>
          </div>
        ) : !deck ? (
          <div className="rounded-2xl border border-gray-200 bg-white p-8">
            <h1 className="text-xl font-bold">해당 덱을 찾을 수 없어요.</h1>
            <p className="mt-2 text-sm text-gray-500">삭제되었거나 주소가 변경되었을 수 있어요.</p>
            <Link href="/" className="mt-6 inline-block text-sm font-semibold text-blue-600">전체 덱 보기 →</Link>
          </div>
        ) : (
          <div className="space-y-6">
            <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm sm:p-8">
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                <span className="inline-block rounded-lg bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-700">{deck.category || '기타'}</span>
                <DeckLikeButton deckId={String(deck.id)} />
              </div>
              <h1 className="mt-4 text-2xl font-extrabold text-gray-900 sm:text-3xl">{deck.title}</h1>
              <p className="mt-4 whitespace-pre-wrap text-sm leading-7 text-gray-600">{deck.description || '덱 설명은 아직 등록되지 않았어요.'}</p>
            </section>

            <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm sm:p-8">
              <h2 className="text-lg font-bold">덱 미리보기</h2>
              <PreviewSlider images={previewUrls} title={deck.title} />
            </section>

            <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm sm:p-8">
              <h2 className="text-lg font-bold">덱 다운로드</h2>
              <p className="mt-2 text-sm text-gray-600">
                {deck.file_url
                  ? "이 덱의 Anki 파일(.apkg)을 다운로드할 수 있습니다."
                  : "아직 다운로드 파일이 등록되지 않았습니다."}
              </p>
              {deck.file_url ? (
                <a
                  data-deck-download="true"
                  href={getDownloadUrl(deck.file_url, deck.title)}
                  className="mt-5 inline-block rounded-lg bg-blue-600 px-5 py-3 text-sm font-semibold text-white hover:bg-blue-700"
                >
                  덱 다운로드 (.apkg)
                </a>
              ) : (
                <button
                  type="button"
                  disabled
                  className="mt-5 cursor-not-allowed rounded-lg bg-gray-200 px-5 py-3 text-sm font-semibold text-gray-500"
                >
                  다운로드 준비 중
                </button>
              )}
              {createElement('myanki-deck-metrics', {
                key: String(deck.id),
                hidden: true,
                'data-deck-id': String(deck.id),
              })}
              <Script id="myanki-deck-metrics-v1" strategy="afterInteractive">
                {deckMetricsScript}
              </Script>
            </section>

            <DeckComments deckId={String(deck.id)} />

            <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm sm:p-8">
              <h2 className="text-lg font-bold">이 덱에 문제가 있나요?</h2>
              <p className="mt-2 text-sm leading-6 text-gray-600">
                저작권, 파일 안전성 등 확인이 필요한 내용을 알려주세요.
              </p>
              <div className="mt-4">
                <ReportDeckButton deckId={String(deck.id)} />
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  )
}
