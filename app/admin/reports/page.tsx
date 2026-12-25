"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@supabase/supabase-js";

// app/admin/reports/page.tsx
const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
);

type Status = "pending" | "reviewing" | "resolved" | "dismissed";
type Filter = "all" | Status;
type Report = {
  id: string;
  deck_id: string;
  deck_title: string;
  is_published: boolean | null;
  upload_id: string | null;
  reason: string;
  details: string;
  status: Status;
  created_at: string;
};

const reasonNames: Record<string, string> = {
  copyright: "저작권 침해 의심",
  malware: "악성 파일 의심",
  inappropriate: "부적절한 콘텐츠",
  other: "기타",
};
const statusNames: Record<Status, string> = {
  pending: "접수 대기",
  reviewing: "확인 중",
  resolved: "처리 완료",
  dismissed: "기각",
};
const filters: { value: Filter; label: string }[] = [
  { value: "pending", label: "접수 대기" },
  { value: "reviewing", label: "확인 중" },
  { value: "all", label: "전체" },
  { value: "resolved", label: "처리 완료" },
  { value: "dismissed", label: "기각" },
];

async function getAccessToken() {
  const { data, error } = await supabase.auth.getSession();
  if (error || !data.session?.access_token) {
    throw new Error("관리자 계정으로 로그인해 주세요.");
  }
  return data.session.access_token;
}

export default function AdminReportsPage() {
  const [reports, setReports] = useState<Report[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [filter, setFilter] = useState<Filter>("pending");
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadReports = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const token = await getAccessToken();
      const response = await fetch("/api/admin/reports", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || "신고 목록을 불러오지 못했습니다.");
      }
      setReports(Array.isArray(result.reports) ? result.reports : []);
    } catch (err) {
      setReports([]);
      setError(err instanceof Error ? err.message : "목록을 불러오지 못했습니다.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadReports();
  }, [loadReports]);

  const visibleReports = useMemo(
    () => reports.filter((item) => filter === "all" || item.status === filter),
    [reports, filter]
  );

  async function changeStatus(report: Report, nextStatus: Status) {
    if (busyId) return;
    if (nextStatus === "dismissed" && !window.confirm("이 신고를 기각하시겠습니까?")) return;
    setBusyId(report.id);
    setNotice("");
    try {
      const token = await getAccessToken();
      const response = await fetch("/api/admin/reports", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ reportId: report.id, status: nextStatus }),
      });
      const result = await response.json();
      if (!response.ok || !result.success) {
        throw new Error(result.error || "신고 상태 변경에 실패했습니다.");
      }
      setNotice(`신고 상태가 '${statusNames[nextStatus]}'(으)로 변경됐어요.`);
      await loadReports();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "처리 중 오류가 발생했습니다.");
    } finally {
      setBusyId(null);
    }
  }

  async function hideDeck(report: Report) {
    if (busyId || !report.upload_id) return;
    if (!window.confirm(
      `다음 덱의 공개를 중지하시겠습니까?\n\n${report.deck_title}\n\n기존 관리자 공개 중지 기능을 실행합니다.`
    )) return;
    setBusyId(report.id);
    setNotice("");
    try {
      const token = await getAccessToken();
      const response = await fetch("/api/admin/uploads/hide", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ uploadId: report.upload_id }),
      });
      const result = await response.json();
      if (!response.ok || !result.success) {
        throw new Error(result.error || "공개 중지 요청에 실패했습니다.");
      }
      setNotice(result.message || "공개 중지를 요청했어요. 다운로드 차단 상태도 확인해 주세요.");
      await loadReports();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "공개 중지 중 오류가 발생했습니다.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <main className="min-h-screen bg-[#F3F4F6] px-4 py-10 text-gray-900">
      <div className="mx-auto max-w-5xl">
        <header className="mb-8 flex flex-wrap items-center justify-between gap-4">
          <div>
            <Link href="/admin/uploads" className="text-sm font-semibold text-blue-600 hover:underline">
              ← 기존 업로드 관리
            </Link>
            <h1 className="mt-4 text-3xl font-bold">덱 신고 관리</h1>
            <p className="mt-2 text-sm text-gray-500">
              운영자 전용 · 신고된 덱을 확인하고 처리합니다.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadReports()}
            disabled={loading || busyId !== null}
            className="rounded-xl bg-blue-600 px-5 py-3 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {loading ? "불러오는 중..." : "목록 새로고침"}
          </button>
        </header>

        {notice && (
          <p role="status" className="mb-5 rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-800">
            {notice}
          </p>
        )}

        {loading ? (
          <div className="rounded-2xl bg-white p-10 text-center text-gray-500">신고 목록을 불러오는 중이에요...</div>
        ) : error ? (
          <div role="alert" className="rounded-2xl border border-red-200 bg-white p-8">
            <h2 className="font-bold text-red-700">신고 목록 접근 또는 조회 오류</h2>
            <p className="mt-3 text-sm">{error}</p>
            <p className="mt-2 text-xs text-gray-500">관리자 계정과 Railway 서버 환경변수를 확인해 주세요.</p>
          </div>
        ) : (
          <>
            <section className="mb-6 rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
              <p className="text-sm text-gray-500">최근 신고 기록 (최대 100건)</p>
              <p className="mt-2 text-3xl font-bold text-blue-600">{reports.length}건</p>
              <p className="mt-2 text-sm text-gray-500">
                처리 대기 {reports.filter((item) => item.status === "pending").length}건 · 확인 중 {reports.filter((item) => item.status === "reviewing").length}건
              </p>
            </section>

            <div className="mb-5 flex flex-wrap gap-2" aria-label="신고 상태 필터">
              {filters.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  aria-pressed={filter === item.value}
                  onClick={() => setFilter(item.value)}
                  className={`rounded-lg border px-4 py-2 text-sm font-medium ${
                    filter === item.value
                      ? "border-blue-600 bg-blue-600 text-white"
                      : "border-gray-200 bg-white text-gray-700 hover:bg-blue-50"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            {visibleReports.length === 0 ? (
              <div className="rounded-2xl border border-gray-200 bg-white p-10 text-center text-gray-500">
                해당 상태의 신고 내역이 없어요.
              </div>
            ) : (
              <div className="space-y-4">
                {visibleReports.map((report) => (
                  <article key={report.id} className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <span className="rounded-lg bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-800">
                          {reasonNames[report.reason] || report.reason}
                        </span>
                        <h2 className="mt-3 break-words text-xl font-bold">{report.deck_title}</h2>
                      </div>
                      <span className="rounded-lg bg-gray-100 px-3 py-2 text-sm font-semibold text-gray-700">
                        {statusNames[report.status] || report.status}
                      </span>
                    </div>

                    <p className="mt-4 whitespace-pre-wrap rounded-xl bg-gray-50 p-4 text-sm leading-7 text-gray-700">
                      {report.details || "신고자가 상세 내용을 입력하지 않았습니다."}
                    </p>

                    <div className="mt-4 space-y-2 text-xs text-gray-500">
                      <p>신고 시각: {new Date(report.created_at).toLocaleString("ko-KR")}</p>
                      <p>공개 상태: {report.is_published === true ? "공개 중" : report.is_published === false ? "비공개" : "확인 필요"}</p>
                      <p className="break-all">신고 ID: {report.id}</p>
                      {report.is_published === true && (
                        <p>
                          <Link href={`/decks/${report.deck_id}`} className="font-semibold text-blue-600 hover:underline">
                            해당 덱 확인하기 →
                          </Link>
                        </p>
                      )}
                    </div>

                    <div className="mt-5 flex flex-wrap gap-2 border-t border-gray-100 pt-4">
                      {report.status !== "reviewing" && (
                        <button type="button" disabled={busyId !== null}
                          onClick={() => void changeStatus(report, "reviewing")}
                          className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-semibold hover:bg-gray-50 disabled:opacity-50">
                          확인 중으로 변경
                        </button>
                      )}
                      {report.is_published === true && report.upload_id && (
                        <button type="button" disabled={busyId !== null}
                          onClick={() => void hideDeck(report)}
                          className="rounded-lg border border-red-300 bg-white px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50">
                          {busyId === report.id ? "처리 중..." : "덱 공개 중지"}
                        </button>
                      )}
                      {report.status !== "resolved" && (
                        <button type="button" disabled={busyId !== null}
                          onClick={() => void changeStatus(report, "resolved")}
                          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
                          처리 완료
                        </button>
                      )}
                      {report.status !== "dismissed" && (
                        <button type="button" disabled={busyId !== null}
                          onClick={() => void changeStatus(report, "dismissed")}
                          className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-semibold text-gray-600 hover:bg-gray-50 disabled:opacity-50">
                          기각
                        </button>
                      )}
                      {report.status !== "pending" && (
                        <button type="button" disabled={busyId !== null}
                          onClick={() => void changeStatus(report, "pending")}
                          className="rounded-lg px-4 py-2 text-sm font-semibold text-gray-500 hover:bg-gray-100 disabled:opacity-50">
                          접수 대기로 복구
                        </button>
                      )}
                    </div>
                    {report.is_published === true && !report.upload_id && (
                      <p className="mt-3 text-xs text-amber-700">연결된 업로드 기록이 없어 여기서 공개 중지할 수 없습니다. 기존 관리자 페이지에서 확인해 주세요.</p>
                    )}
                  </article>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </main>
  );
}
