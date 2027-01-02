'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import AuthNav from './AuthNav'

type Deck = {
  id: string | number
  title: string
  description?: string | null
  category?: string | null
  created_at?: string | null
  uploader_id?: string | null
  // 통계가 실제 DB에 존재할 때만 사용합니다. 아직 없는 컬럼을 가정하지 않습니다.
  view_count?: number | null
  download_count?: number | null
}

type Profile = { id: string; nickname: string | null }
const sortOptions = [
  { value: 'latest', label: '최신순', title: '최근 등록된 덱부터' },
  { value: 'views', label: '조회순', title: '조회수가 많은 덱부터' },
  { value: 'downloads', label: '인기순', title: '다운로드 수가 많은 덱부터' },
] as const
type SortMode = (typeof sortOptions)[number]['value']

const categories = [
  '전체', '영어·외국어', '일본어·JLPT', '중국어', '기타어학', '공무원',
  '경찰·소방', '한국사', '기사·산업기사', '기능사·실무', '전문자격',
  '수능·내신', '초중등', '의학·간호', '대학 전공', '취업·IT', '교양·생활', '기타',
]

const PAGE_SIZE = 25

function matchesCategory(deck: Deck, selected: string) {
  if (selected === '전체') return true
  const category = (deck.category || '기타').toLowerCase()
  const text = `${deck.title} ${deck.description || ''} ${category}`.toLowerCase()
  const hasAny = (words: string[]) => words.some((word) => text.includes(word))
  if (selected === '영어·외국어') {
    return ['영어·외국어', '영어·영어시험'].includes(category) ||
      hasAny(['영어', '영단어', '토익', 'toeic', 'toefl', 'ielts', 'opic', '오픽', 'teps', 'english'])
  }
  if (selected === '일본어·JLPT') {
    return category === '일본어·jlpt' || hasAny(['일본어', 'jlpt', 'jpt', 'eju', '일본 한자'])
  }
  if (selected === '중국어') {
    return ['중국어', '중국어·hsk'].includes(category) || hasAny(['중국어', 'hsk', 'tsc', '중국 한자'])
  }
  if (selected === '기타어학') {
    const otherLanguages = ['기타 외국어', '기타어학', '프랑스어', '독일어', '스페인어', '러시아어', '베트남어', '태국어', '아랍어', '이탈리아어', '포르투갈어', '라틴어', 'topik']
    if (hasAny(otherLanguages)) return true
    return category === '외국어' && !hasAny(['영어', '영단어', '토익', 'toeic', 'toefl', 'ielts', 'opic', '오픽', 'teps', 'english', '일본어', 'jlpt', 'jpt', '중국어', 'hsk'])
  }
  if (selected === '기사·산업기사') {
    return ['기사', '산업기사', '기술자격'].some((word) => category.includes(word))
  }
  return category.includes(selected.toLowerCase())
}

// 덱 상세 페이지와 동일하게 접속 지역에 관계없이 한국 날짜로 표시합니다.
const deckDateFormat = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
})

// decks.created_at에 시간대가 없으면 UTC로 해석합니다.
// 이미 Z나 오프셋이 붙은 값은 그 시각을 그대로 사용합니다.
function deckTime(value?: string | null) {
  const raw = value?.trim()
  if (!raw) return NaN
  const parts = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(raw)
  if (!parts) return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? Date.parse(raw) : NaN
  const [, day, time, fraction = '', offset = 'Z'] = parts
  const ms = fraction.slice(0, 3).padEnd(3, '0')
  const zone = offset.length === 3 ? offset + ':00' : offset.toUpperCase()
  return Date.parse(`${day}T${time}.${ms}${zone}`)
}

function dateLabel(value?: string | null) {
  const time = deckTime(value)
  return Number.isFinite(time) ? deckDateFormat.format(time) : '—'
}

function metricLabel(value?: number | null) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value.toLocaleString('ko-KR')
    : '—'
}

function metricValue(value?: number | null) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : -1
}

function newestFirst(a: Deck, b: Deck) {
  const aTime = deckTime(a.created_at)
  const bTime = deckTime(b.created_at)
  const difference = (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0)
  return difference || String(a.id).localeCompare(String(b.id))
}

// 목록 페이지를 나누기 전에 검색·카테고리에 해당하는 덱 전체를 정렬합니다.
// 집계값이 없는 덱은 실제 0회인 덱보다 뒤에 표시합니다.
function compareDecks(a: Deck, b: Deck, mode: SortMode) {
  if (mode === 'latest') return newestFirst(a, b)
  const key = mode === 'views' ? 'view_count' : 'download_count'
  return metricValue(b[key]) - metricValue(a[key]) || newestFirst(a, b)
}

function sortDescription(decks: Deck[], mode: SortMode) {
  if (mode === 'latest' || decks.length === 0) return ''
  const key = mode === 'views' ? 'view_count' : 'download_count'
  const metric = mode === 'views' ? '조회수' : '다운로드 수'
  if (metricValue(decks[0]?.[key]) < 0) {
    return `${metric} 기록이 없어 최신순으로 표시하고 있어요.`
  }
  const partial = metricValue(decks[decks.length - 1]?.[key]) < 0
  const intro = mode === 'views' ? '조회수가 많은 순서예요.' : '인기순은 다운로드 수가 많은 순서예요.'
  return intro + (partial ? ' 기록이 없는 덱은 맨 뒤에 표시해요.' : ' 같은 횟수라면 최근에 등록한 덱이 먼저 나와요.')
}

// 한 번에 받을 수 있는 행 수보다 덱이 많아도 목록 전체를 비교합니다.
async function fetchDecks(baseUrl: string, apiKey: string, signal: AbortSignal): Promise<Deck[]> {
  const url = new URL(`${baseUrl}/rest/v1/decks`)
  url.searchParams.set('select', '*')
  url.searchParams.set('is_published', 'eq.true')
  url.searchParams.set('order', 'id.asc')
  const limit = 500
  url.searchParams.set('limit', String(limit))
  const all: Deck[] = []
  let expected: number | undefined
  let cursor = ''

  while (true) {
    const headers: Record<string, string> = { apikey: apiKey }
    if (!cursor) headers.Prefer = 'count=exact'
    else url.searchParams.set('id', `gt.${cursor}`)
    const response = await fetch(url.toString(), { headers, cache: 'no-store', signal })
    if (!response.ok) throw new Error(`서버 응답 오류: ${response.status}`)
    const rows: Deck[] = await response.json()
    if (!Array.isArray(rows)) throw new Error('덱 목록을 확인하지 못했어요.')
    if (!rows.length) break
    if (!cursor) {
      const total = response.headers.get('content-range')?.split('/')[1]
      if (total && /^\d+$/.test(total)) expected = Number(total)
    }
    const next = String(rows[rows.length - 1].id)
    if (cursor && next === cursor) throw new Error('덱 목록을 다시 불러와 주세요.')
    all.push(...rows)
    if (expected !== undefined ? all.length >= expected : rows.length < limit) break
    cursor = next
  }
  return all
}

// 상단 게시판 메뉴. 두 탭의 고유 주소로 바로 이동합니다.
function BoardDropdown() {
  const [mode, setMode] = useState<'closed' | 'hover' | 'open'>('closed')
  const open = mode !== 'closed'
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const timer = useRef<number | null>(null)

  const cancelClose = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
  }, [])

  const close = useCallback(() => {
    cancelClose()
    setMode('closed')
  }, [cancelClose])

  useEffect(() => {
    if (!open) return
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) close()
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      if (root.current?.contains(document.activeElement)) {
        event.preventDefault()
        trigger.current?.focus()
      }
      close()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape)
    window.addEventListener('blur', close)
    return () => {
      cancelClose()
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('blur', close)
    }
  }, [open, close, cancelClose])

  const itemClass = 'flex min-h-11 items-center gap-3 whitespace-nowrap rounded-lg px-3 py-2.5 text-sm font-medium text-gray-800 transition-colors hover:bg-blue-50 hover:text-blue-700 focus-visible:bg-blue-50 focus-visible:text-blue-700 focus-visible:outline-2 focus-visible:outline-blue-600'

  return (
    <div
      ref={root}
      className="relative shrink-0"
      onPointerEnter={(event) => {
        if (event.pointerType !== 'mouse') return
        cancelClose()
        setMode(value => value === 'closed' ? 'hover' : value)
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== 'mouse' || !open) return
        cancelClose()
        // 메뉴 쪽으로 비스듬히 이동해도 바로 닫히지 않도록 합니다.
        timer.current = window.setTimeout(() => {
          timer.current = null
          if (!panel.current?.contains(document.activeElement)) setMode('closed')
        }, 160)
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) close()
      }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        const down = event.key === 'ArrowDown'
        cancelClose()
        setMode('open')
        window.requestAnimationFrame(() => {
          if (!panel.current || panel.current.hidden) return
          const links = Array.from(panel.current.querySelectorAll('a'))
          const index = links.findIndex(link => link === document.activeElement)
          const next = index < 0 ? (down ? 0 : links.length - 1) : (index + (down ? 1 : -1) + links.length) % links.length
          links[next]?.focus()
        })
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls="home-board-links"
        onClick={() => {
          cancelClose()
          // 마우스를 올린 뒤 처음 클릭해도 목록이 닫히지 않습니다.
          setMode(value => value === 'open' ? 'closed' : 'open')
        }}
        className={`inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2.5 text-sm font-semibold transition-colors hover:bg-blue-50 hover:text-blue-700 focus-visible:outline-2 focus-visible:outline-blue-600 lg:min-h-10 ${open ? 'bg-blue-50 text-blue-700' : 'text-gray-800'}`}
      >
        게시판
        <svg aria-hidden="true" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
          className={`transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}>
          <path d="m4 6 4 4 4-4" />
        </svg>
      </button>

      {/* 버튼과 목록 사이의 여백도 마우스가 지나갈 수 있는 영역입니다. */}
      <div ref={panel} id="home-board-links" hidden={!open}
        className="absolute left-1/2 top-full z-50 w-48 -translate-x-1/2 pt-2">
        <div className="rounded-xl border border-gray-200 bg-white p-1.5 shadow-lg">
          <Link href="/boards?board=free" prefetch={false} className={itemClass} onClick={close}>
            <svg aria-hidden="true" className="shrink-0 text-blue-600" viewBox="0 0 24 24" width="18" height="18"
              fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 4h14a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-9l-6 4v-4a3 3 0 0 1-2-3V7a3 3 0 0 1 3-3ZM7 11h.1m4.8 0h.1m4.8 0h.1" />
            </svg>
            자유게시판
          </Link>
          <Link href="/boards?board=request" prefetch={false} className={itemClass} onClick={close}>
            <svg aria-hidden="true" className="shrink-0 text-blue-600" viewBox="0 0 24 24" width="18" height="18"
              fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 2h10l5 5v15H5zM14 2v6h6M9 12h7m-7 4h5" />
            </svg>
            자료 요청게시판
          </Link>
        </div>
      </div>
    </div>
  )
}

export default function Home() {
  const [decks, setDecks] = useState<Deck[]>([])
  const [nicknames, setNicknames] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState('전체')
  const [sort, setSort] = useState<SortMode>('latest')
  const [page, setPage] = useState(1)

  useEffect(() => {
    let active = true
    let current: AbortController | undefined
    async function loadDecks() {
      current?.abort()
      const controller = new AbortController()
      current = controller
      const { signal } = controller
      try {
        const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
        const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
        const list = await fetchDecks(supabaseUrl, supabaseKey, signal)
        if (!active || signal.aborted) return
        setDecks(list)
        setError('')
        setLoading(false)

        // 공개 프로필만 조회합니다. 닉네임 요청이 실패해도 덱 목록은 유지합니다.
        const ids = Array.from(new Set(list.map((deck) => deck.uploader_id).filter(
          (id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id),
        )))
        const names: Record<string, string> = {}
        for (let i = 0; i < ids.length; i += 50) {
          if (signal.aborted) return
          const profileUrl = new URL(`${supabaseUrl}/rest/v1/profiles`)
          profileUrl.searchParams.set('select', 'id,nickname')
          profileUrl.searchParams.set('id', `in.(${ids.slice(i, i + 50).join(',')})`)
          try {
            const response = await fetch(profileUrl.toString(), {
              headers: { apikey: supabaseKey }, cache: 'no-store', signal,
            })
            if (!response.ok) continue
            const profiles: Profile[] = await response.json()
            if (!Array.isArray(profiles)) continue
            for (const profile of profiles) {
              if (typeof profile.id === 'string' && typeof profile.nickname === 'string') {
                names[profile.id] = profile.nickname
              }
            }
          } catch {
            if (signal.aborted) return
          }
        }
        if (active && !signal.aborted) setNicknames(names)
      } catch (err) {
        if (active && !signal.aborted) setError(err instanceof Error ? err.message : '데이터를 불러오지 못했어요.')
      } finally {
        if (active && !signal.aborted) setLoading(false)
      }
    }

    // 상세 화면에서 뒤로 가기로 복귀했을 때 통계를 다시 읽습니다.
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) void loadDecks()
    }
    void loadDecks()
    window.addEventListener('pageshow', onPageShow)
    return () => {
      active = false
      current?.abort()
      window.removeEventListener('pageshow', onPageShow)
    }
  }, [])

  const visibleDecks = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const result = decks.filter((deck) => {
      const content = `${deck.title} ${deck.description || ''} ${deck.category || ''}`.toLowerCase()
      return matchesCategory(deck, selected) && (!keyword || content.includes(keyword))
    })
    return result.sort((a, b) => compareDecks(a, b, sort))
  }, [decks, query, selected, sort])

  const sortHint = sortDescription(visibleDecks, sort)
  const totalPages = Math.max(1, Math.ceil(visibleDecks.length / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const pageDecks = visibleDecks.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)
  const authorLabel = (deck: Deck) => deck.uploader_id ? (nicknames[deck.uploader_id] || '작성자 정보 없음') : '작성자 정보 없음'

  return (
    <div className="min-h-screen bg-[#F3F4F6] text-[#1F2937]">
      <header className="border-b border-gray-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-6">
          <a href="/" className="flex items-center gap-2 text-2xl font-extrabold tracking-tight text-blue-600">
            <span aria-hidden="true">📚</span> MyAnki
          </a>
          <nav aria-label="주요 메뉴" className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm font-medium">
            <div className="flex items-center gap-3 whitespace-nowrap sm:gap-4">
              <a href="#categories" className="inline-flex min-h-11 items-center hover:text-blue-600 lg:min-h-10">덱 탐색</a>
              <BoardDropdown />
            </div>
            <a href="https://docs.ankiweb.net/" target="_blank" rel="noopener noreferrer" className="hover:text-blue-600">안키 가이드 ↗</a>
            <a href="https://apps.ankiweb.net/" target="_blank" rel="noopener noreferrer" className="rounded-lg bg-blue-50 px-3 py-2 text-blue-700 hover:bg-blue-100">안키 설치 ↗</a>
            <a href="/upload" className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-700">덱 업로드</a>
            <AuthNav />
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 pb-20 pt-12 sm:px-6">
        <section className="mx-auto mb-12 max-w-3xl text-center">
          <span className="mb-4 inline-block rounded-full bg-blue-100 px-4 py-1.5 text-xs font-semibold text-blue-700">한국어 안키 덱 공유 플랫폼</span>
          <h1 className="text-3xl font-extrabold tracking-tight text-gray-900 sm:text-4xl">공부에 필요한 안키 덱, 한곳에서.</h1>
          <p className="mt-4 text-sm leading-7 text-gray-600 sm:text-base">과목과 시험에 맞는 덱을 쉽게 찾고, 무료로 공유하며 함께 공부해요.</p>
          <label className="mt-7 flex items-center gap-3 rounded-2xl border border-gray-200 bg-white px-5 py-4 shadow-sm focus-within:border-blue-500">
            <span aria-hidden="true" className="text-lg">🔎</span>
            <span className="sr-only">안키 덱 검색</span>
            <input value={query} onChange={(event) => { setQuery(event.target.value); setPage(1) }} className="w-full bg-transparent text-sm text-gray-900 outline-none placeholder:text-gray-400" placeholder="토익, JLPT, 공무원, 기사시험 등 검색" />
          </label>
        </section>

        <section id="categories" className="mb-12 scroll-mt-8">
          <div className="mb-4 flex items-end justify-between gap-2">
            <h2 className="text-xl font-bold">분야별 카테고리</h2>
            <p className="text-xs text-gray-500">분야를 누르면 아래 덱을 찾아줘요</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {categories.map((category) => (
              <button key={category} type="button" onClick={() => { setSelected(category); setPage(1); document.getElementById('decks')?.scrollIntoView({ behavior: 'smooth' }) }}
                aria-pressed={selected === category}
                className={`rounded-xl border px-4 py-2.5 text-sm transition ${selected === category ? 'border-blue-600 bg-blue-600 font-semibold text-white' : 'border-gray-200 bg-white text-gray-700 hover:border-blue-300 hover:bg-blue-50'}`}>
                {category}
              </button>
            ))}
          </div>
        </section>

        <section id="decks" className="scroll-mt-8">
          <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="text-xl font-bold">무료 안키 덱 둘러보기</h2>
              <p className="mt-1 text-sm text-gray-500">제목을 누르면 덱 설명과 미리보기를 볼 수 있어요.</p>
            </div>
            <div className="ml-auto flex w-full flex-wrap items-center justify-between gap-2 sm:w-auto sm:justify-end sm:gap-3">
              <span className="text-sm text-gray-500">검색 결과 {visibleDecks.length}개</span>
              <div role="group" aria-label="덱 정렬" className="ml-auto inline-flex rounded-xl border border-gray-200 bg-white p-1">
                {sortOptions.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    title={option.title}
                    aria-pressed={sort === option.value}
                    onClick={() => { setSort(option.value); setPage(1) }}
                    className={`min-h-10 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 sm:px-4 ${sort === option.value
                      ? 'bg-blue-600 text-white'
                      : 'text-gray-600 hover:bg-blue-50 hover:text-blue-700'}`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div role="status" aria-live="polite">
            {sortHint && <p className="-mt-2 mb-4 text-right text-xs leading-5 text-gray-500">{sortHint}</p>}
          </div>

          {error && <div role="alert" className="mb-5 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">연결 오류: {error}</div>}
          {loading ? (
            <div className="rounded-2xl bg-white p-8 text-center text-gray-500">덱 목록을 불러오는 중이에요...</div>
          ) : visibleDecks.length === 0 ? (
            <div className="rounded-2xl border border-gray-200 bg-white p-10 text-center">
              <p className="font-semibold text-gray-800">조건에 맞는 덱이 아직 없어요.</p>
              <p className="mt-2 text-sm text-gray-500">검색어를 바꾸거나 다른 카테고리를 선택해 보세요.</p>
              <button type="button" onClick={() => { setQuery(''); setSelected('전체'); setPage(1) }} className="mt-5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700">전체 덱 보기</button>
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm">
              <div className="hidden grid-cols-[minmax(0,1fr)_140px_105px_80px_85px] gap-3 border-b border-gray-200 bg-gray-50 px-5 py-3 text-xs font-semibold text-gray-500 md:grid">
                <span>덱 제목</span><span>작성자</span><span>등록일</span><span className="text-right">조회</span><span className="text-right">다운로드</span>
              </div>
              <div className="divide-y divide-gray-100">
                {pageDecks.map((deck) => (
                  <a key={String(deck.id)} href={`/decks/${encodeURIComponent(String(deck.id))}`}
                    className="block px-4 py-4 transition hover:bg-blue-50/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-600 sm:px-5">
                    <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_140px_105px_80px_85px] md:items-center md:gap-3">
                      <div className="min-w-0">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="shrink-0 rounded-md bg-blue-50 px-2 py-1 text-[11px] font-semibold text-blue-700">{deck.category || '기타'}</span>
                          <h3 className="truncate text-sm font-semibold text-gray-900 hover:text-blue-700 sm:text-base">{deck.title || '제목 없는 덱'}</h3>
                        </div>
                        {deck.description && <p className="mt-1 truncate text-xs text-gray-500">{deck.description}</p>}
                      </div>
                      <span className="hidden truncate text-sm text-gray-600 md:block" title={authorLabel(deck)}>{authorLabel(deck)}</span>
                      <span className="hidden text-xs text-gray-500 md:block">{dateLabel(deck.created_at)}</span>
                      <span className="hidden text-right text-sm tabular-nums text-gray-500 md:block">{metricLabel(deck.view_count)}</span>
                      <span className="hidden text-right text-sm tabular-nums font-semibold text-gray-700 md:block">{metricLabel(deck.download_count)}</span>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500 md:hidden">
                        <span className="max-w-[140px] truncate">{authorLabel(deck)}</span>
                        <span>{dateLabel(deck.created_at)}</span>
                        <span>조회 {metricLabel(deck.view_count)}</span>
                        <span>다운 {metricLabel(deck.download_count)}</span>
                      </div>
                    </div>
                  </a>
                ))}
              </div>
            </div>
          )}

          {!loading && visibleDecks.length > PAGE_SIZE && (
            <nav aria-label="덱 목록 페이지 이동" className="mt-5 flex items-center justify-center gap-3">
              <button type="button" disabled={currentPage <= 1}
                onClick={() => { setPage((value) => Math.max(1, value - 1)); document.getElementById('decks')?.scrollIntoView() }}
                className="rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-medium disabled:opacity-40">이전</button>
              <span className="text-sm text-gray-600">{currentPage} / {totalPages}</span>
              <button type="button" disabled={currentPage >= totalPages}
                onClick={() => { setPage((value) => Math.min(totalPages, value + 1)); document.getElementById('decks')?.scrollIntoView() }}
                className="rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-medium disabled:opacity-40">다음</button>
            </nav>
          )}
          <p className="mt-3 text-xs text-gray-500">아직 집계되지 않은 항목은 —로 표시해요.</p>
        </section>

        <section className="mt-14 rounded-2xl bg-blue-50 p-6 sm:p-8">
          <h2 className="text-xl font-bold text-blue-900">안키가 처음이신가요?</h2>
          <p className="mt-2 text-sm leading-6 text-blue-900/80">안키 설치부터 복습까지, 공식 안내를 참고해 쉽게 시작해 보세요.</p>
          <div className="mt-5 flex flex-wrap gap-3">
            <a href="https://apps.ankiweb.net/" target="_blank" rel="noopener noreferrer" className="rounded-lg bg-blue-600 px-4 py-3 text-sm font-semibold text-white hover:bg-blue-700">안키 설치하기 ↗</a>
            <a href="https://docs.ankiweb.net/" target="_blank" rel="noopener noreferrer" className="rounded-lg border border-blue-200 bg-white px-4 py-3 text-sm font-semibold text-blue-700 hover:bg-blue-100">사용법 알아보기 ↗</a>
          </div>
        </section>
      </main>
      <footer className="border-t border-gray-200 bg-white px-4 py-8 text-center text-xs leading-6 text-gray-500">
        <p>© MyAnki · 학습 덱 공유 플랫폼</p>
        <p>MyAnki는 Anki 및 AnkiWeb 공식 운영 서비스가 아닌 독립 플랫폼입니다.</p>
      </footer>
    </div>
  )
}
