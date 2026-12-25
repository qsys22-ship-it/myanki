"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
);

type Upload = {
  id: string;
  uploader_id: string;
  title: string;
  description: string | null;
  category: string;
  status: string;
  published_deck_id: string | null;
  is_published: boolean | null;
  created_at: string;
};

const statusNames: Record<string, string> = {
  pending: "업로드 대기",
  processing: "검사 중",
  format_checked: "파일 검사 완료",
  published: "공개 완료",
  rejected: "반려됨",
  failed: "검사 실패",
};

function getStatusName(upload: Upload): string {
  if (upload.status === "published") {
    if (upload.is_published === true) {
      return "공개 중";
    }

    if (upload.is_published === false) {
      return "공개 중지됨";
    }

    return "공개 상태 확인 필요";
  }

  return statusNames[upload.status] || upload.status;
}

export default function AdminUploadsPage() {
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [pendingReportCount, setPendingReportCount] = useState<number | null>(null);
  const [reviewingId, setReviewingId] = useState<string | null>(
    null
  );

  // 관리자 신고 목록은 기존 관리자 API를 이용해 조회합니다.
  // 업로드 목록과 별도로 갱신하여 화면 전체가 깜빡이지 않도록 합니다.
  const loadPendingReports = useCallback(async (accessToken: string) => {
    try {
      const reportResponse = await fetch("/api/admin/reports", {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: "no-store",
      });

      if (!reportResponse.ok) {
        setPendingReportCount(null);
        return;
      }

      const reportResult: unknown = await reportResponse.json();
      if (
        reportResult &&
        typeof reportResult === "object" &&
        "reports" in reportResult &&
        Array.isArray(reportResult.reports)
      ) {
        setPendingReportCount(
          reportResult.reports.filter(
            (report: unknown) =>
              report !== null &&
              typeof report === "object" &&
              "status" in report &&
              report.status === "pending"
          ).length
        );
      } else {
        setPendingReportCount(null);
      }
    } catch {
      // 신고 건수 조회에 실패하더라도 업로드 관리 기능은 유지합니다.
      setPendingReportCount(null);
    }
  }, []);

  const loadUploads = useCallback(async () => {
    setLoading(true);
    setError("");

    try {
      const { data, error: sessionError } =
        await supabase.auth.getSession();

      if (sessionError || !data.session?.access_token) {
        throw new Error("먼저 MyAnki에 로그인해 주세요.");
      }

      const response = await fetch("/api/admin/uploads", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${data.session.access_token}`,
        },
        cache: "no-store",
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(
          result.error || "업로드 목록을 불러오지 못했습니다."
        );
      }

      setUploads(
        Array.isArray(result.uploads) ? result.uploads : []
      );

      await loadPendingReports(data.session.access_token);

    } catch (err) {
      setUploads([]);
      setPendingReportCount(null);
      setError(
        err instanceof Error
          ? err.message
          : "알 수 없는 오류가 발생했습니다."
      );
    } finally {
      setLoading(false);
    }
  }, [loadPendingReports]);

  useEffect(() => {
    void loadUploads();
  }, [loadUploads]);

  // 화면을 열어 둔 동안 2분마다 신고 대기 건수만 자동 새로고침합니다.
  // 백그라운드 탭에서는 불필요한 요청을 보내지 않습니다.
  useEffect(() => {
    async function refreshCount() {
      if (document.visibilityState !== "visible") return;

      try {
        const { data, error: sessionError } =
          await supabase.auth.getSession();

        if (sessionError || !data.session?.access_token) {
          setPendingReportCount(null);
          return;
        }

        await loadPendingReports(data.session.access_token);
      } catch {
        setPendingReportCount(null);
      }
    }

    const intervalId = window.setInterval(() => {
      void refreshCount();
    }, 2 * 60 * 1000);

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void refreshCount();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [loadPendingReports]);

  // 기존 승인 및 반려 기능
  async function reviewUpload(
    uploadId: string,
    action: "approve" | "reject"
  ) {
    if (reviewingId !== null) return;

    const actionName = action === "approve" ? "승인" : "반려";

    if (
      !window.confirm(
        `이 덱을 ${actionName}하시겠습니까?`
      )
    ) {
      return;
    }

    setReviewingId(uploadId);

    try {
      const { data, error: sessionError } =
        await supabase.auth.getSession();

      if (sessionError || !data.session?.access_token) {
        throw new Error("관리자 계정으로 로그인해 주세요.");
      }

      const response = await fetch(
        "/api/admin/uploads/review",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${data.session.access_token}`,
          },
          body: JSON.stringify({ uploadId, action }),
        }
      );

      const result = await response.json();

      if (!response.ok || !result.success) {
        throw new Error(
          result.error || `${actionName} 처리에 실패했습니다.`
        );
      }

      window.alert(
        result.message || `${actionName}되었습니다.`
      );

      await loadUploads();
    } catch (err) {
      window.alert(
        err instanceof Error
          ? err.message
          : "처리 중 오류가 발생했습니다."
      );
    } finally {
      setReviewingId(null);
    }
  }

  // 공개된 덱을 비공개 처리
  async function hideUpload(uploadId: string) {
    if (reviewingId !== null) return;

    if (
      !window.confirm(
        "이 덱의 공개를 중지하시겠습니까?\n\n" +
        "홈페이지에서 비공개 처리되고 공개 파일도 제거됩니다."
      )
    ) {
      return;
    }

    setReviewingId(uploadId);

    try {
      const { data, error: sessionError } =
        await supabase.auth.getSession();

      if (sessionError || !data.session?.access_token) {
        throw new Error("관리자 계정으로 로그인해 주세요.");
      }

      const response = await fetch(
        "/api/admin/uploads/hide",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${data.session.access_token}`,
          },
          body: JSON.stringify({ uploadId }),
        }
      );

      const result = await response.json();

      if (!response.ok || !result.success) {
        throw new Error(
          result.error || "공개 중지에 실패했습니다."
        );
      }

      window.alert(
        result.message || "덱 공개가 중지되었습니다."
      );

      // 서버에서 실제 공개 상태를 다시 가져오기
      await loadUploads();
    } catch (err) {
      window.alert(
        err instanceof Error
          ? err.message
          : "공개 중지 중 오류가 발생했습니다."
      );
    } finally {
      setReviewingId(null);
    }
  }

  return (
    <main className="min-h-screen bg-[#F3F4F6] px-4 py-10 text-gray-900">
      <div className="mx-auto max-w-5xl">
        <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
          <div>
            <Link
              href="/"
              className="text-sm font-semibold text-blue-600 hover:underline"
            >
              ← MyAnki 홈으로
            </Link>

            <h1 className="mt-4 text-3xl font-bold">
              덱 업로드 관리
            </h1>

            <p className="mt-2 text-sm text-gray-500">
              운영자 전용 · 회원이 업로드한 덱을 관리합니다.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Link
              href="/admin/reports"
              className="rounded-xl border border-blue-200 bg-white px-5 py-3 text-sm font-semibold text-blue-700 hover:bg-blue-50"
            >
              신고 관리{pendingReportCount !== null ? ` · 최근 대기 ${pendingReportCount}건` : ""} →
            </Link>
            <button
              type="button"
              onClick={() => void loadUploads()}
              disabled={loading || reviewingId !== null}
              className="rounded-xl bg-blue-600 px-5 py-3 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {loading ? "불러오는 중..." : "목록 새로고침"}
            </button>
          </div>
        </div>

        {loading ? (
          <div className="rounded-2xl border border-gray-200 bg-white p-10 text-center text-gray-500">
            업로드 목록을 불러오는 중입니다...
          </div>
        ) : error ? (
          <div className="rounded-2xl border border-red-200 bg-white p-8">
            <h2 className="font-bold text-red-600">
              접근 또는 조회 오류
            </h2>

            <p className="mt-3 text-sm text-gray-700">
              {error}
            </p>

            <p className="mt-4 text-sm text-gray-500">
              관리자 계정으로 로그인했는지 확인해 주세요.
            </p>
          </div>
        ) : (
          <>
            <div className="mb-5 rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
              <p className="text-sm text-gray-500">
                최근 업로드 기록
              </p>

              <p className="mt-2 text-3xl font-bold text-blue-600">
                {uploads.length}건
              </p>

              <p className="mt-2 text-xs text-gray-400">
                최신 기록 최대 50건 표시
              </p>
            </div>

            {uploads.length === 0 ? (
              <div className="rounded-2xl border border-gray-200 bg-white p-12 text-center shadow-sm">
                <h2 className="text-lg font-bold">
                  아직 업로드된 덱이 없습니다.
                </h2>

                <p className="mt-3 text-sm text-gray-500">
                  회원이 덱을 업로드하면 이곳에 표시됩니다.
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {uploads.map((upload) => (
                  <article
                    key={upload.id}
                    className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <span className="rounded-lg bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-700">
                          {upload.category}
                        </span>

                        <h2 className="mt-3 text-xl font-bold">
                          {upload.title}
                        </h2>
                      </div>

                      <span
                        className={
                          upload.status === "published" &&
                          upload.is_published === true
                            ? "rounded-lg bg-green-50 px-3 py-2 text-sm font-medium text-green-700"
                            : upload.status === "published" &&
                                upload.is_published === false
                              ? "rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-700"
                              : "rounded-lg bg-gray-100 px-3 py-2 text-sm font-medium text-gray-700"
                        }
                      >
                        {getStatusName(upload)}
                      </span>
                    </div>

                    <p className="mt-4 whitespace-pre-wrap text-sm leading-7 text-gray-600">
                      {upload.description ||
                        "덱 설명이 없습니다."}
                    </p>

                    <div className="mt-5 space-y-2 border-t border-gray-100 pt-4 text-xs text-gray-500">
                      <p>업로드 ID: {upload.id}</p>
                      <p>업로더 ID: {upload.uploader_id}</p>

                      <p>
                        업로드 일시:{" "}
                        {new Date(
                          upload.created_at
                        ).toLocaleString("ko-KR")}
                      </p>

                      {upload.status === "published" &&
                        upload.is_published === true &&
                        upload.published_deck_id && (
                          <p>
                            <Link
                              href={`/decks/${upload.published_deck_id}`}
                              className="font-semibold text-blue-600 hover:underline"
                            >
                              공개된 덱 보기 →
                            </Link>
                          </p>
                        )}

                      {upload.status === "published" &&
                        upload.is_published === false && (
                          <p className="font-medium text-red-600">
                            현재 비공개 상태입니다.
                          </p>
                        )}
                    </div>

                    {/* 기존 승인 및 반려 기능 */}
                    {upload.status === "format_checked" && (
                      <div className="mt-5 flex flex-wrap gap-3 border-t border-gray-100 pt-4">
                        <button
                          type="button"
                          onClick={() =>
                            void reviewUpload(
                              upload.id,
                              "approve"
                            )
                          }
                          disabled={reviewingId !== null}
                          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {reviewingId === upload.id
                            ? "처리 중..."
                            : "승인하고 공개"}
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            void reviewUpload(
                              upload.id,
                              "reject"
                            )
                          }
                          disabled={reviewingId !== null}
                          className="rounded-lg border border-red-200 bg-white px-4 py-2 text-sm font-semibold text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {reviewingId === upload.id
                            ? "처리 중..."
                            : "반려"}
                        </button>
                      </div>
                    )}

                    {/* 공개 중인 덱에만 공개 중지 버튼 표시 */}
                    {upload.status === "published" &&
                      upload.is_published === true &&
                      upload.published_deck_id && (
                        <div className="mt-5 border-t border-gray-100 pt-4">
                          <button
                            type="button"
                            onClick={() =>
                              void hideUpload(upload.id)
                            }
                            disabled={reviewingId !== null}
                            className="rounded-lg border border-red-200 bg-white px-4 py-2 text-sm font-semibold text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {reviewingId === upload.id
                              ? "공개 중지 중..."
                              : "공개 중지"}
                          </button>
                        </div>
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
