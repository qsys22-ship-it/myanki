'use client'

import { useEffect, useMemo, useState } from 'react'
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
type SortMode = 'latest' | 'downloads' | 'views'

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

function dateLabel(value?: string | null) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

function metricLabel(value?: number | null) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value.toLocaleString('ko-KR')
    : '—'
}

function metricValue(value?: number | null) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : -1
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
    async function loadDecks() {
      try {
        const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
        const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
        const response = await fetch(`${supabaseUrl}/rest/v1/decks?select=*&is_published=eq.true`, {
          headers: { apikey: supabaseKey },
          cache: 'no-store',
        })
        if (!response.ok) throw new Error(`서버 응답 오류: ${response.status}`)
        const data: Deck[] = await response.json()
        if (!active) return
        const list = Array.isArray(data) ? data : []
        setDecks(list)

        // 조회 권한이 있는 공개 프로필에 한해 업로더 닉네임을 표시합니다.
        // 권한이 없으면 닉네임을 추정하거나 이메일을 노출하지 않습니다.
        const ids = Array.from(new Set(list.map((deck) => deck.uploader_id).filter(
          (id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id),
        )))
        if (ids.length > 0) {
          try {
            const profileUrl = new URL(`${supabaseUrl}/rest/v1/profiles`)
            profileUrl.searchParams.set('select', 'id,nickname')
            profileUrl.searchParams.set('id', `in.(${ids.join(',')})`)
            const profileResponse = await fetch(profileUrl.toString(), {
              headers: { apikey: supabaseKey },
              cache: 'no-store',
            })
            if (profileResponse.ok) {
              const profiles = (await profileResponse.json()) as Profile[]
              if (active && Array.isArray(profiles)) {
                setNicknames(Object.fromEntries(profiles.filter((profile) =>
                  typeof profile.id === 'string' && typeof profile.nickname === 'string',
                ).map((profile) => [profile.id, profile.nickname || ''])))
              }
            }
          } catch {
            // 프로필 조회 실패가 덱 목록을 가리지 않도록 처리합니다.
          }
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : '데이터를 불러오지 못했어요.')
      } finally {
        if (active) setLoading(false)
      }
    }
    void loadDecks()
    return () => { active = false }
  }, [])

  const downloadSortAvailable = decks.length > 0 && decks.every((deck) => metricValue(deck.download_count) >= 0)
  const viewSortAvailable = decks.length > 0 && decks.every((deck) => metricValue(deck.view_count) >= 0)

  const visibleDecks = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const result = decks.filter((deck) => {
      const content = `${deck.title} ${deck.description || ''} ${deck.category || ''}`.toLowerCase()
      return matchesCategory(deck, selected) && (!keyword || content.includes(keyword))
    })
    result.sort((a, b) => {
      if (sort === 'downloads' && downloadSortAvailable) {
        const difference = metricValue(b.download_count) - metricValue(a.download_count)
        if (difference !== 0) return difference
      }
      if (sort === 'views' && viewSortAvailable) {
        const difference = metricValue(b.view_count) - metricValue(a.view_count)
        if (difference !== 0) return difference
      }
      const aTime = a.created_at ? new Date(a.created_at).getTime() : 0
      const bTime = b.created_at ? new Date(b.created_at).getTime() : 0
      return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0)
    })
    return result
  }, [decks, query, selected, sort, downloadSortAvailable, viewSortAvailable])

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
          <nav className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm font-medium">
            <a href="#decks" className="hover:text-blue-600">덱 탐색</a>
            <a href="#categories" className="hover:text-blue-600">카테고리</a>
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
            <div className="flex items-center gap-3">
              <span className="text-sm text-gray-500">검색 결과 {visibleDecks.length}개</span>
              <label className="flex items-center gap-2 text-sm text-gray-600">
                <span className="sr-only">덱 정렬</span>
                <select value={sort} onChange={(event) => { setSort(event.target.value as SortMode); setPage(1) }}
                  className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-700">
                  <option value="latest">최신순</option>
                  <option value="downloads" disabled={!downloadSortAvailable}>다운로드순{downloadSortAvailable ? '' : ' (집계 준비 중)'}</option>
                  <option value="views" disabled={!viewSortAvailable}>조회순{viewSortAvailable ? '' : ' (집계 준비 중)'}</option>
                </select>
              </label>
            </div>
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
                      <span className="hidden text-right text-sm tabular-nums text-gray-500 md:block" title="조회수 집계가 아직 연결되지 않았을 수 있어요">{metricLabel(deck.view_count)}</span>
                      <span className="hidden text-right text-sm tabular-nums font-semibold text-gray-700 md:block" title="다운로드 집계가 아직 연결되지 않았을 수 있어요">{metricLabel(deck.download_count)}</span>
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
          <p className="mt-3 text-xs text-gray-500">조회수·다운로드 수는 실제 집계값이 있는 덱에만 표시돼요. 아직 집계되지 않은 항목은 —로 표시합니다.</p>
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
