import Link from 'next/link'
import Script from 'next/script'
import { createElement } from 'react'
import PreviewSlider from "./PreviewSlider";
import ReportDeckButton from "./ReportDeckButton";
import DeckLikeButton from "./DeckLikeButton";
import DeckComments from "./DeckComments";

// app/decks/[id]/page.tsx · MyAnki 153-6
export const instant = false
type Deck = {
  id: number | string
  title: string
  description?: string | null
  category?: string | null
  file_url?: string | null
  uploader_id?: string | null
  created_at?: string | null
  download_count?: number | string | null
  apkg_card_count?: number | string | null
  apkg_size_bytes?: number | string | null
  apkg_has_images?: boolean | null
  apkg_has_audio?: boolean | null
  apkg_updated_at?: string | null
  deck_difficulty?: string | null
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

const uuidPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const dateFormat = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
})

function displayDate(value: string | null | undefined) {
  if (typeof value !== 'string' || !value.trim()) return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? dateFormat.format(time) : null
}

function downloadCount(value: Deck['download_count']) {
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return value.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '회'
  }
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value.toLocaleString('ko-KR') + '회'
    : '—'
}

// 홈과 같은 공개 프로필에서 현재 닉네임만 읽습니다. 계정 ID는 화면에 전달하지 않습니다.
async function creatorName(id: Deck['uploader_id']) {
  if (!id || !uuidPattern.test(id)) return null
  try {
    const url = new URL(`${supabaseUrl}/rest/v1/profiles`)
    url.searchParams.set('select', 'nickname')
    url.searchParams.set('id', `eq.${id}`)
    url.searchParams.set('limit', '1')
    const response = await fetch(url.toString(), {
      headers: { apikey: supabaseKey }, cache: 'no-store', signal: AbortSignal.timeout(3000),
    })
    if (!response.ok) return null
    const name = (await response.json())?.[0]?.nickname
    return typeof name === 'string' ? name.trim() || null : null
  } catch {
    return null
  }
}

async function getPublicDeck(id: string): Promise<Deck | null> {
  if (!uuidPattern.test(id)) return null
  const url = new URL(`${supabaseUrl}/rest/v1/decks`)
  const fields = 'id,title,description,category,file_url'
  const authorFields = fields + ',uploader_id,created_at,download_count'
  const detailFields = authorFields + ',apkg_card_count,apkg_size_bytes,apkg_has_images,apkg_has_audio,apkg_updated_at,deck_difficulty'
  url.searchParams.set('select', detailFields)
  url.searchParams.set('id', `eq.${id}`)
  url.searchParams.set('is_published', 'eq.true')
  url.searchParams.set('limit', '1')
  const read = () => fetch(url.toString(), { headers: { apikey: supabaseKey }, cache: 'no-store' })
  let response = await read()
  // 일부 열을 읽을 수 없으면 153-1에서 쓰던 항목부터 다시 요청합니다.
  // 모든 요청에 같은 덱 ID와 공개 조건을 유지합니다.
  for (const fallback of [authorFields, fields]) {
    if (response.status !== 400 && response.status !== 403) break
    url.searchParams.set('select', fallback)
    response = await read()
  }
  if (!response.ok) throw new Error('덱 정보를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.')
  const data: Deck[] = await response.json()
  return Array.isArray(data) && String(data[0]?.id).toLowerCase() === id.toLowerCase() ? data[0] : null
}

async function getPreviews(id: string): Promise<string[]> {
  try {
    const url = new URL(`${supabaseUrl}/rest/v1/deck_preview_images`)
    url.searchParams.set('select', 'id,deck_id,storage_path,display_order')
    url.searchParams.set('deck_id', `eq.${id}`)
    url.searchParams.set('order', 'display_order.asc')
    url.searchParams.set('limit', '5')
    const previews = await fetch(url.toString(), {
      headers: { apikey: supabaseKey }, cache: 'no-store',
    })
    if (!previews.ok) return []
    const images: PreviewImage[] = await previews.json()
    if (!images.length) return []
    const response = await fetch(`${supabaseUrl}/storage/v1/object/sign/deck-previews`, {
      method: 'POST',
      headers: { apikey: supabaseKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: images.map(image => image.storage_path), expiresIn: 3600 }),
      cache: 'no-store',
    })
    if (!response.ok) return []
    const signed: { signedURL?: string | null }[] = await response.json()
    return signed.flatMap(item => item?.signedURL ? [`${supabaseUrl}/storage/v1${item.signedURL}`] : [])
  } catch {
    // 미리보기 조회에 실패해도 덱 정보와 다운로드는 그대로 표시합니다.
    return []
  }
}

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

// 현재 접속한 사이트의 상세 주소만 공유합니다. 검색 조건과 파일 주소는 포함하지 않습니다.
const deckShareScript = String.raw`
(() => {
  const tag = 'myanki-deck-share'
  if (!window.customElements || customElements.get(tag)) return
  customElements.define(tag, class extends HTMLElement {
    connectedCallback() {
      this.addEventListener('click', this.copyLink)
    }
    disconnectedCallback() {
      this.removeEventListener('click', this.copyLink)
      clearTimeout(this.timer)
    }
    async copyLink(event) {
      const button = this.querySelector('button')
      const status = this.querySelector('[role="status"]')
      const field = this.querySelector('input')
      const id = this.dataset.deckId
      if (!id || !button || !status || !field || !button.contains(event.target) || this.busy) return
      this.busy = true
      clearTimeout(this.timer)
      field.hidden = true
      status.textContent = ''
      const url = new URL('/decks/' + encodeURIComponent(id), window.location.origin).href
      try {
        await navigator.clipboard.writeText(url)
        if (!this.isConnected) return
        status.textContent = '덱 링크를 복사했어요.'
        this.timer = setTimeout(() => { status.textContent = '' }, 3000)
      } catch {
        if (!this.isConnected) return
        status.textContent = '아래 주소를 직접 복사해 주세요.'
        field.value = url
        field.hidden = false
        field.focus()
        field.select()
      } finally {
        this.busy = false
      }
    }
  })
})()
`

function DeckShare({ id }: { id: string }) {
  return (
    <>
      {createElement('myanki-deck-share', { key: id, 'data-deck-id': id, className: 'block min-w-0 max-w-full' },
        <div className="flex flex-col items-end">
          <button type="button" aria-label="덱 공유 링크 복사"
            className="inline-flex min-h-11 items-center gap-2 rounded-full border border-gray-200 bg-white px-4 py-2 text-sm font-semibold text-gray-700 transition-colors hover:border-blue-300 hover:text-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600">
            <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18"
              fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
            </svg>
            링크 복사
          </button>
          <span role="status" aria-live="polite" className="text-sm text-blue-700 empty:hidden [&:not(:empty)]:mt-2" />
          <input hidden readOnly type="text" aria-label="덱 공유 주소"
            className="mt-2 w-72 max-w-full rounded-lg border border-blue-300 bg-blue-50 px-3 py-2 text-sm text-gray-800" />
        </div>
      )}
      <Script id="myanki-deck-share-v1" strategy="afterInteractive">{deckShareScript}</Script>
    </>
  )
}

// 153-2에서 NULL은 아직 모르는 값입니다. 실제 카드가 0장인 경우와 구분합니다.
function wholeNumber(raw: number | string | null | undefined) {
  const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null
}

function fileSize(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB']
  let amount = bytes
  let unit = 0
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024
    unit++
  }
  return amount.toLocaleString('ko-KR', { maximumFractionDigits: unit >= 2 ? 2 : 1 }) + ' ' + units[unit]
}

function DeckSummary({ deck, creator }: { deck: Deck; creator: string | null }) {
  const cards = wholeNumber(deck.apkg_card_count)
  const bytes = wholeNumber(deck.apkg_size_bytes)
  const updated = displayDate(deck.apkg_updated_at)
  const difficulty = typeof deck.deck_difficulty === 'string' ? deck.deck_difficulty.trim() : ''
  const images = deck.apkg_has_images === true
  const audio = deck.apkg_has_audio === true
  const stats: { label: string; value: string; title?: string }[] = []
  if (cards !== null) stats.push({ label: '카드 수', value: cards.toLocaleString('ko-KR') + '장' })
  if (bytes !== null && bytes > 0) {
    stats.push({ label: '파일 용량', value: fileSize(bytes), title: bytes.toLocaleString('ko-KR') + '바이트' })
  }
  if (difficulty) stats.push({ label: '난이도', value: difficulty })
  const downloads = downloadCount(deck.download_count)
  // 분석 전 덱에서는 기존처럼 다운로드 수만 제작자 정보 옆에 표시합니다.
  if (stats.length) stats.push({ label: '다운로드', value: downloads })
  const columns = stats.length === 4 ? 'grid-cols-2 sm:grid-cols-4'
    : stats.length === 3 ? 'grid-cols-3' : 'grid-cols-2'

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <span className="inline-block rounded-lg bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-700">
          {deck.category || '기타'}
        </span>
        {(images || audio) && (
          <ul aria-label="덱에 포함된 미디어" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-medium text-gray-600">
            {images && (
              <li className="inline-flex items-center gap-1.5">
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="3" width="18" height="18" rx="3" />
                  <circle cx="8.5" cy="8.5" r="1.5" />
                  <path d="m4 18 5-5 3 3 5-6 4 4" />
                </svg>
                이미지 포함
              </li>
            )}
            {audio && (
              <li className="inline-flex items-center gap-1.5">
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 9h4l5-4v14l-5-4H3zM16 8a6 6 0 0 1 0 8M19 5a10 10 0 0 1 0 14" />
                </svg>
                오디오 포함
              </li>
            )}
          </ul>
        )}
      </div>
      <h1 className="mt-3 text-2xl font-extrabold leading-tight text-gray-900 sm:text-3xl">{deck.title}</h1>
      <dl className="mt-4 flex flex-wrap items-baseline gap-x-6 gap-y-2 text-sm">
        <div className="flex min-w-0 items-baseline gap-2 max-sm:basis-full">
          <dt className="shrink-0 text-gray-500 max-sm:w-24">제작자</dt>
          <dd className="min-w-0 font-semibold text-gray-800"><bdi>{creator || '작성자 정보 없음'}</bdi></dd>
        </div>
        <div className="flex items-baseline gap-2">
          <dt className="text-gray-500 max-sm:w-24">최초 등록일</dt>
          <dd className="font-medium tabular-nums text-gray-800">{displayDate(deck.created_at) || '—'}</dd>
        </div>
        {updated && (
          <div className="flex items-baseline gap-2" title="덱 파일을 마지막으로 교체한 날짜">
            <dt className="text-gray-500 max-sm:w-24">최근 업데이트</dt>
            <dd className="font-medium tabular-nums text-gray-800">{updated}</dd>
          </div>
        )}
        {!stats.length && (
          <div className="flex items-baseline gap-2">
            <dt className="text-gray-500 max-sm:w-24">다운로드</dt>
            <dd className="font-semibold tabular-nums text-blue-700">{downloads}</dd>
          </div>
        )}
      </dl>
      {stats.length > 0 && (
        <dl aria-label="덱 상세정보" className={`mt-5 grid ${columns} gap-y-4 rounded-xl bg-slate-50 py-4 text-center`}>
          {stats.map(item => (
            <div key={item.label} className="min-w-0 px-1 sm:px-3">
              <dt className="text-xs font-medium text-slate-600 sm:text-sm">{item.label}</dt>
              <dd title={item.title} className={`mt-1 font-bold tabular-nums sm:text-lg ${stats.length === 3 && item.value.length >= 9 ? 'text-xs leading-5 tracking-tight sm:tracking-normal' : 'text-sm'} ${item.label === '다운로드' ? 'text-blue-700' : 'text-slate-900'}`}>
                <bdi>{item.value}</bdi>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </>
  )
}

export default async function DeckDetailPage({ params }: PageProps) {
  const { id } = await params
  let deck: Deck | null = null
  let previewUrls: string[] = []
  let creator: string | null = null
  let error = ''

  try {
    deck = await getPublicDeck(id)
    if (deck) {
      const [name, urls] = await Promise.all([creatorName(deck.uploader_id), getPreviews(String(deck.id))])
      creator = name
      previewUrls = urls
    }
  } catch {
    error = '잠시 후 다시 시도해 주세요.'
  }

  return (
    <div className="min-h-screen bg-[#F3F4F6] text-[#1F2937]">
      <header className="border-b border-gray-200 bg-white">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-5 sm:px-6">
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
            <section className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm [overflow-wrap:anywhere] sm:p-8">
              <DeckSummary deck={deck} creator={creator} />
              <p className="mt-5 whitespace-pre-wrap text-sm leading-7 text-gray-600">{deck.description || '덱 설명은 아직 등록되지 않았어요.'}</p>
              <div className="mt-5 flex flex-wrap items-start justify-between gap-2 border-t border-gray-100 pt-4">
                <DeckLikeButton deckId={String(deck.id)} />
                <DeckShare id={String(deck.id)} />
              </div>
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
