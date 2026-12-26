"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
);

const categories = [
  "영어·외국어",
  "일본어·JLPT",
  "중국어",
  "기타어학",
  "공무원",
  "경찰·소방",
  "한국사",
  "기사·산업기사",
  "기능사·실무",
  "전문자격",
  "수능·내신",
  "초중등",
  "의학·간호",
  "대학 전공",
  "취업·IT",
  "교양·생활",
  "기타",
];

type PreviewEntry = { slot: number; file: File };
type PreviewUploadSummary = { savedSlots: number[]; failedSlots: number[] };

const MAX_PREVIEW_BYTES = 1_900_000;
const PREVIEW_TYPES = ["image/png", "image/jpeg", "image/webp"];

// 기존 수동 미리보기 API를 그대로 재사용합니다. 한 장 실패해도 다른 이미지는 처리합니다.
async function uploadPreviewEntries(
  deckId: string,
  accessToken: string,
  entries: PreviewEntry[],
): Promise<PreviewUploadSummary> {
  const summary: PreviewUploadSummary = { savedSlots: [], failedSlots: [] };
  for (const { slot, file } of entries) {
    try {
      const response = await fetch("/api/deck-previews", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": file.type,
          "x-deck-id": deckId,
          "x-preview-slot": String(slot),
        },
        body: file,
      });
      const result: unknown = await response.json().catch(() => null);
      const isSuccess =
        response.ok &&
        result !== null &&
        typeof result === "object" &&
        !Array.isArray(result) &&
        (result as Record<string, unknown>).success === true;
      if (isSuccess) {
        summary.savedSlots.push(slot);
      } else {
        summary.failedSlots.push(slot);
      }
    } catch (error) {
      console.warn(`미리보기 ${slot}번 업로드 실패:`, error);
      summary.failedSlots.push(slot);
    }
  }
  return summary;
}

export default function UploadPage() {
  const [checking, setChecking] = useState(true);
  const [loggedIn, setLoggedIn] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  // 덱 업로드 전에 이미지 1~5장을 선택하고, 빈 슬롯은 자동 미리보기로 둡니다.
  const [previewFiles, setPreviewFiles] = useState<(File | null)[]>(
    () => Array(5).fill(null),
  );
  const [previewUrls, setPreviewUrls] = useState<(string | null)[]>(
    () => Array(5).fill(null),
  );
  const [previewInputError, setPreviewInputError] = useState("");
  const [previewOutcome, setPreviewOutcome] = useState<PreviewUploadSummary | null>(null);
  const [retryingPreviews, setRetryingPreviews] = useState(false);
  const previewRetryRef = useRef(false);
  const submittingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // 같은 업로드 작업을 재시도할 때도 동일한 요청 ID를 유지합니다.
  // 파일 또는 입력값이 바뀌면 새로운 업로드 작업으로 처리합니다.
  const uploadRequestRef = useRef<{
    clientRequestId: string;
    file: File;
    title: string;
    description: string;
    category: string;
  } | null>(null);
  const [uploadResult, setUploadResult] = useState<{
    title: string;
    published: boolean;
    deckId: string | null;
  } | null>(null);

  useEffect(() => {
    let active = true;

    supabase.auth.getUser().then(({ data, error }) => {
      if (!active) return;
      setLoggedIn(!error && !!data.user);
      setChecking(false);
    }).catch(() => {
      if (active) setChecking(false);
    });

    return () => {
      active = false;
    };
  }, []);

  const validFile =
    file !== null &&
    file.name.toLowerCase().endsWith(".apkg") &&
    file.size <= 50 * 1024 * 1024;

  // 미리보기 선택 항목의 이미지 URL은 파일이 바뀌면 해제합니다.
  useEffect(() => {
    const urls = previewFiles.map((item) => item ? URL.createObjectURL(item) : null);
    setPreviewUrls(urls);
    return () => { urls.forEach((url) => { if (url) URL.revokeObjectURL(url); }); };
  }, [previewFiles]);

  const selectedPreviewEntries: PreviewEntry[] = previewFiles.flatMap((item, index) =>
    item ? [{ slot: index + 1, file: item }] : [],
  );

  function choosePreview(slot: number, image: File | null) {
    setPreviewInputError("");
    if (image && !PREVIEW_TYPES.includes(image.type)) {
      setPreviewInputError("PNG, JPG, WebP 이미지만 선택할 수 있어요.");
      return;
    }
    if (image && (image.size < 32 || image.size > MAX_PREVIEW_BYTES)) {
      setPreviewInputError("미리보기 이미지는 각각 1.9MB 이하만 선택할 수 있어요.");
      return;
    }
    setPreviewFiles((previous) => previous.map((entry, index) => index === slot - 1 ? image : entry));
  }

  async function handleUpload() {
    if (submittingRef.current || uploadResult) return;

    setUploadError("");

    if (!validFile || !file || title.trim().length < 2 || !category || !agreed) {
      setUploadError("제목, 카테고리, 파일, 저작권 동의를 확인해 주세요.");
      return;
    }

    if (selectedPreviewEntries.some(({ file: image }) =>
      !PREVIEW_TYPES.includes(image.type) || image.size < 32 || image.size > MAX_PREVIEW_BYTES
    )) {
      setUploadError("미리보기 이미지 파일의 형식과 용량을 다시 확인해 주세요.");
      return;
    }

    submittingRef.current = true;
    setUploading(true);

    try {
      const {
        data: { session },
        error,
      } = await supabase.auth.getSession();

      if (error || !session?.access_token) {
        setUploadError("로그인 정보가 만료되었습니다. 다시 로그인해 주세요.");
        return;
      }

      // 같은 파일·입력값으로 재시도하면 서버가 이미 만든 기록을 재사용합니다.
      const normalizedTitle = title.trim();
      const normalizedDescription = description.trim();
      const previousRequest = uploadRequestRef.current;
      const retryingSameRequest =
        previousRequest !== null &&
        previousRequest.file === file &&
        previousRequest.title === normalizedTitle &&
        previousRequest.description === normalizedDescription &&
        previousRequest.category === category;

      const clientRequestId = retryingSameRequest && previousRequest
        ? previousRequest.clientRequestId
        : crypto.randomUUID();

      if (!retryingSameRequest) {
        uploadRequestRef.current = {
          clientRequestId,
          file,
          title: normalizedTitle,
          description: normalizedDescription,
          category,
        };
      }

      const prepareResponse = await fetch("/api/upload/prepare", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          title: title.trim(),
          description: description.trim(),
          category,
          fileName: file.name,
          fileSize: file.size,
          copyrightConfirmed: agreed,
          clientRequestId,
        }),
      });

      const prepareData = await prepareResponse.json();

      if (
        !prepareResponse.ok ||
        !prepareData.uploadId ||
        !prepareData.path ||
        !prepareData.token
      ) {
        throw new Error(prepareData.error || "업로드 준비 요청에 실패했습니다.");
      }

      const { error: storageError } = await supabase.storage
        .from("apkg-pending")
        .uploadToSignedUrl(prepareData.path, prepareData.token, file, {
          contentType: "application/octet-stream",
        });

      if (storageError) {
        // 이전 전송은 성공했지만 응답을 받지 못한 재시도에서만 409를 허용합니다.
        // 실제 파일 유효성은 complete API에서 다시 검사합니다.
        const statusCode = String(
          (storageError as { statusCode?: string | number }).statusCode ?? ""
        );
        if (!(retryingSameRequest && statusCode === "409")) {
          throw new Error(storageError.message || "덱 파일 전송에 실패했습니다.");
        }
      }

      const completeResponse = await fetch("/api/upload/complete", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ uploadId: prepareData.uploadId }),
      });

      const completeData = await completeResponse.json();

      if (!completeResponse.ok || completeData.valid !== true) {
        throw new Error(
          completeData.error ||
            completeData.reason ||
            completeData.message ||
            "덱 파일 검사에 실패했습니다."
        );
      }

      // 서버에서 저장한 실제 업로드 상태와 공개 덱 ID를 확인합니다.
      // 조회 오류가 나더라도 정상 업로드를 실패로 표시하지 않습니다.
      const { data: uploadRecord } = await supabase
        .from("deck_uploads")
        .select("status, published_deck_id")
        .eq("id", prepareData.uploadId)
        .maybeSingle();

      const published = uploadRecord
        ? uploadRecord.status === "published"
        : completeData.published === true || completeData.status === "published";

      const possibleDeckId =
        uploadRecord?.published_deck_id ??
        completeData.deckId ??
        completeData.publishedDeckId ??
        completeData.published_deck_id;

      const deckId =
        published &&
        typeof possibleDeckId === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(possibleDeckId)
          ? possibleDeckId
          : null;

      // 현재 서버는 덱을 먼저 공개합니다. 이어서 선택된 이미지를 자동으로 반영합니다.
      // 이미지 실패는 덱 업로드 실패로 표시하지 않고, 별도의 재시도 경로를 제공합니다.
      if (published && deckId && selectedPreviewEntries.length > 0) {
        try {
          const summary = await uploadPreviewEntries(
            deckId,
            session.access_token,
            selectedPreviewEntries,
          );
          setPreviewOutcome(summary);
        } catch (previewError) {
          console.warn("미리보기 적용 중 예기치 않은 오류:", previewError);
          setPreviewOutcome({
            savedSlots: [],
            failedSlots: selectedPreviewEntries.map(({ slot }) => slot),
          });
        }
      } else if (selectedPreviewEntries.length > 0) {
        setPreviewOutcome({
          savedSlots: [],
          failedSlots: selectedPreviewEntries.map(({ slot }) => slot),
        });
      }

      setUploadResult({ title: title.trim(), published, deckId });
    } catch (error) {
      setUploadError(
        error instanceof Error
          ? error.message
          : "덱 업로드 중 오류가 발생했습니다."
      );
    } finally {
      submittingRef.current = false;
      setUploading(false);
    }
  }

  // 덱 업로드는 성공했지만 일부 이미지 저장이 실패한 경우에만 재시도합니다.
  async function retryFailedPreviewImages() {
    if (
      previewRetryRef.current ||
      !uploadResult?.published ||
      !uploadResult.deckId ||
      !previewOutcome?.failedSlots.length
    ) return;

    previewRetryRef.current = true;
    setRetryingPreviews(true);
    setPreviewInputError("");
    try {
      const { data: { session }, error } = await supabase.auth.getSession();
      if (error || !session?.access_token) {
        setPreviewInputError("로그인이 만료됐어요. 다시 로그인해 주세요.");
        return;
      }
      const failedEntries = previewOutcome.failedSlots.flatMap((slot) => {
        const image = previewFiles[slot - 1];
        return image ? [{ slot, file: image }] : [];
      });
      if (failedEntries.length === 0) {
        setPreviewInputError("재시도할 미리보기 이미지가 남아 있지 않아요.");
        return;
      }
      const result = await uploadPreviewEntries(uploadResult.deckId, session.access_token, failedEntries);
      setPreviewOutcome({
        savedSlots: [...new Set([...previewOutcome.savedSlots, ...result.savedSlots])].sort(),
        failedSlots: result.failedSlots,
      });
    } catch (error) {
      setPreviewInputError(error instanceof Error ? error.message : "미리보기 재시도에 실패했어요.");
    } finally {
      previewRetryRef.current = false;
      setRetryingPreviews(false);
    }
  }

  if (checking) {
    return (
      <main className="mx-auto max-w-3xl px-5 py-20 text-center text-gray-500">
        로그인 상태를 확인하고 있어요...
      </main>
    );
  }

  if (!loggedIn) {
    return (
      <main className="mx-auto max-w-xl px-5 py-24 text-center">
        <h1 className="text-2xl font-bold text-gray-900">
          로그인이 필요해요
        </h1>
        <p className="mt-3 text-gray-500">
          덱을 공유하려면 먼저 로그인해 주세요.
        </p>
        <Link
          href="/login"
          className="mt-6 inline-block rounded-xl bg-blue-600 px-6 py-3 font-semibold text-white hover:bg-blue-700"
        >
          로그인하기
        </Link>
      </main>
    );
  }

  if (uploadResult) {
    return (
      <main className="min-h-screen bg-gray-50 px-4 py-16">
        <div className="mx-auto max-w-xl rounded-2xl border border-gray-200 bg-white p-8 text-center shadow-sm sm:p-10">
          <div
            aria-hidden="true"
            className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-green-100 text-3xl font-bold text-green-700"
          >
            ✓
          </div>
          <h1 className="mt-6 text-2xl font-bold text-gray-900">
            {uploadResult.published ? "덱이 공개되었습니다!" : "덱 업로드 완료!"}
          </h1>
          <p className="mt-3 leading-7 text-gray-600">
            {uploadResult.published
              ? "파일 검사를 통과하여 MyAnki에 덱이 공개되었습니다."
              : "파일 형식 검사를 통과했습니다. 공개 상태는 추가 확인이 필요합니다."}
          </p>
          <div className="mt-6 rounded-xl border border-gray-200 bg-gray-50 p-4">
            <p className="text-xs font-medium text-gray-500">업로드한 덱</p>
            <p className="mt-2 break-words font-semibold text-gray-900">
              {uploadResult.title}
            </p>
          </div>
          {selectedPreviewEntries.length === 0 ? (
            <p className="mt-5 text-sm text-gray-600">미리보기는 안키 카드에서 자동 생성됐어요.</p>
          ) : (
            <section className="mt-5 rounded-xl border border-blue-100 bg-blue-50/50 p-4 text-left">
              <h2 className="text-sm font-bold text-gray-900">직접 선택한 미리보기 이미지</h2>
              <p className="mt-2 text-sm leading-6 text-gray-700">
                {previewOutcome?.savedSlots.length ?? 0}장 저장 완료
                {previewOutcome?.failedSlots.length ? ` · ${previewOutcome.failedSlots.length}장 저장 실패` : ""}
              </p>
              {previewOutcome?.failedSlots.length ? (
                <>
                  <p role="alert" className="mt-2 text-xs leading-5 text-amber-800">
                    덱 업로드는 완료됐지만 {previewOutcome.failedSlots.join(", ")}번 미리보기 이미지가 반영되지 않았어요.
                    {uploadResult.deckId ? " 아래 버튼으로 이미지만 다시 저장할 수 있어요." : " 덱 링크를 확인하지 못했어요."}
                  </p>
                  {uploadResult.deckId && (
                    <button
                      type="button"
                      onClick={retryFailedPreviewImages}
                      disabled={retryingPreviews}
                      className="mt-3 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                    >
                      {retryingPreviews ? "이미지 다시 저장 중..." : "실패한 이미지만 다시 저장"}
                    </button>
                  )}
                </>
              ) : (
                <p role="status" className="mt-2 text-xs text-blue-700">선택한 이미지가 모두 적용됐어요. 상세 페이지에서 확인할 수 있어요.</p>
              )}
              {previewInputError && <p role="alert" className="mt-2 text-xs text-red-700">{previewInputError}</p>}
            </section>
          )}
          <div className="mt-7 flex flex-col gap-3">
            {uploadResult.published && uploadResult.deckId && (
              <a
                href={`/decks/${uploadResult.deckId}`}
                className="rounded-xl bg-blue-600 px-5 py-3 font-semibold text-white hover:bg-blue-700"
              >
                공개된 덱 보러 가기
              </a>
            )}
            <Link
              href="/"
              className="rounded-xl border border-gray-300 bg-white px-5 py-3 font-semibold text-gray-700 hover:bg-gray-50"
            >
              MyAnki 홈으로 돌아가기
            </Link>
          </div>
          {uploadResult.published && !uploadResult.deckId && (
            <p className="mt-4 text-sm text-gray-500">
              덱 상세 링크를 확인하지 못했습니다. 홈에서 덱 제목으로 검색해 주세요.
            </p>
          )}
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-gray-50 px-4 py-12">
      <div className="mx-auto max-w-3xl">
        <div className="mb-8">
          <Link
            href="/"
            className="text-sm font-medium text-blue-600 hover:underline"
          >
            ← 홈으로 돌아가기
          </Link>
          <h1 className="mt-5 text-3xl font-bold text-gray-900">
            덱 공유하기
          </h1>
          <p className="mt-2 text-gray-500">
            직접 만든 안키 덱을 다른 학습자들과 공유해 보세요.
          </p>
        </div>

        <div className="space-y-7 rounded-2xl border border-gray-200 bg-white p-6 shadow-sm sm:p-9">
          <div>
            <label htmlFor="deck-title" className="mb-2 block font-semibold text-gray-800">
              덱 제목 <span className="text-red-500">*</span>
            </label>
            <input
              id="deck-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={100}
              placeholder="예: 토익 필수 영단어 1000개"
              className="w-full rounded-xl border border-gray-300 px-4 py-3 text-gray-900 outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label htmlFor="deck-category" className="mb-2 block font-semibold text-gray-800">
              카테고리 <span className="text-red-500">*</span>
            </label>
            <select
              id="deck-category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="w-full rounded-xl border border-gray-300 bg-white px-4 py-3 text-gray-900 outline-none focus:border-blue-500"
            >
              <option value="">카테고리를 선택해 주세요</option>
              {categories.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="deck-description" className="mb-2 block font-semibold text-gray-800">
              덱 설명
            </label>
            <textarea
              id="deck-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={2000}
              rows={5}
              placeholder="덱의 학습 내용과 특징을 소개해 주세요."
              className="w-full resize-y rounded-xl border border-gray-300 px-4 py-3 text-gray-900 outline-none focus:border-blue-500"
            />
            <p className="mt-1 text-right text-xs text-gray-400">
              {description.length}/2000
            </p>
          </div>

          <div>
            <label htmlFor="deck-file" className="mb-2 block font-semibold text-gray-800">
              안키 덱 파일 <span className="text-red-500">*</span>
            </label>
            <div
              className={`rounded-xl border-2 border-dashed p-5 transition-colors ${
                isDragging
                  ? "border-blue-500 bg-blue-50"
                  : "border-gray-200 bg-gray-50"
              }`}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = "copy";
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const droppedFile = e.dataTransfer.files[0] ?? null;
                if (droppedFile) setFile(droppedFile);
              }}
            >
              <p className="mb-3 text-center text-sm font-medium text-blue-700">
                📂 안키 덱 파일을 여기에 끌어다 놓으세요
              </p>
              <input
                id="deck-file"
                ref={fileInputRef}
                type="file"
                accept=".apkg"
                aria-label="안키 덱 파일 선택"
                tabIndex={-1}
                disabled={uploading}
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  // 같은 파일을 다시 선택해도 변경 이벤트가 발생하도록 초기화합니다.
                  e.currentTarget.value = "";
                }}
                className="sr-only"
              />
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                  className="rounded-xl border border-blue-200 bg-white px-5 py-3 text-sm font-semibold text-blue-700 shadow-sm transition hover:border-blue-400 hover:bg-blue-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  📁 내 컴퓨터에서 파일 선택
                </button>
              </div>
              <p className="mt-3 text-xs text-gray-500">
                .apkg 파일만 선택할 수 있어요. 최대 50MB
              </p>
              {file && (
                <p className={`mt-2 text-sm ${validFile ? "text-blue-600" : "text-red-600"}`}>
                  {validFile
                    ? `선택한 파일: ${file.name}`
                    : "파일 형식 또는 크기를 확인해 주세요."}
                </p>
              )}
            </div>
          </div>

          <details className="group rounded-xl border border-gray-200 bg-white p-4">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 [&::-webkit-details-marker]:hidden">
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-gray-800">
                  🖼️ 미리보기 이미지 직접 등록 <span className="font-normal text-gray-500">(선택)</span>
                </span>
                <span className="mt-1 block text-xs text-gray-500">
                  {selectedPreviewEntries.length > 0
                    ? `직접 선택한 이미지 ${selectedPreviewEntries.length}장 · 눌러서 수정할 수 있어요.`
                    : "이미지를 넣지 않으면 안키 카드에서 자동으로 만들어 줘요."}
                </span>
              </span>
              <span aria-hidden="true" className="shrink-0 text-lg text-gray-500 transition-transform group-open:rotate-180">⌄</span>
            </summary>
            <div className="mt-4 border-t border-gray-100 pt-4">
            <p className="mt-2 text-sm leading-6 text-gray-600">
              덱을 공개하기 전에 이미지를 선택해 두세요. 선택한 순서에는 직접 고른 이미지를 넣고,
              비워둔 순서에는 안키 카드 미리보기를 자동 생성해요.
            </p>
            <p className="mt-2 text-xs text-gray-500">1~5번 중 원하는 곳만 선택 · PNG/JPG/WebP · 이미지당 최대 1.9MB</p>
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-5">
              {[1, 2, 3, 4, 5].map((slot) => {
                const image = previewFiles[slot - 1];
                const imageUrl = previewUrls[slot - 1];
                return (
                  <div key={slot} className="min-w-0">
                    <label
                      htmlFor={`preview-choice-${slot}`}
                      className={`flex cursor-pointer flex-col items-center gap-2 rounded-xl border bg-white p-2 text-center transition hover:border-blue-400 ${image ? "border-blue-300" : "border-gray-200"} ${uploading ? "cursor-not-allowed opacity-60" : ""}`}
                    >
                      <span className="flex aspect-[3/4] w-full items-center justify-center overflow-hidden rounded-lg bg-gray-50">
                        {imageUrl ? (
                          // 사용자가 방금 선택한 로컬 이미지이며 외부 URL을 사용하지 않습니다.
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={imageUrl} alt={`${slot}번 미리보기 선택 이미지`} className="h-full w-full object-contain" />
                        ) : (
                          <span className="flex flex-col items-center gap-1 text-gray-400"><span className="text-2xl">＋</span><span className="text-xs">이미지 선택</span></span>
                        )}
                      </span>
                      <span className="text-xs font-semibold text-blue-700">{slot}번 슬롯</span>
                      <input
                        id={`preview-choice-${slot}`}
                        type="file"
                        accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                        className="sr-only"
                        disabled={uploading}
                        onChange={(event) => {
                          choosePreview(slot, event.target.files?.[0] ?? null);
                          event.currentTarget.value = "";
                        }}
                      />
                    </label>
                    {image ? (
                      <>
                        <p title={image.name} className="mt-1 truncate text-center text-xs text-gray-600">{image.name}</p>
                        <button
                          type="button"
                          onClick={() => choosePreview(slot, null)}
                          disabled={uploading}
                          className="mt-1 w-full text-xs font-medium text-gray-600 underline hover:text-red-600 disabled:opacity-50"
                        >
                          제거
                        </button>
                      </>
                    ) : <p className="mt-1 text-center text-xs text-gray-400">자동 생성</p>}
                  </div>
                );
              })}
            </div>
            {previewInputError && <p role="alert" className="mt-3 text-sm text-red-700">{previewInputError}</p>}
            <p className="mt-3 text-xs text-gray-500">현재는 파일 검사 후 덱이 공개되고, 선택한 이미지를 이어서 저장해요.</p>
            </div>
          </details>

          <div className="rounded-xl border border-gray-200 bg-gray-50 p-4">
            <label className="flex items-start gap-3 text-sm text-gray-700">
              <input
                type="checkbox"
                checked={agreed}
                onChange={(e) => setAgreed(e.target.checked)}
                className="mt-1 h-4 w-4 accent-blue-600"
              />
              <span>
                직접 제작했거나 공유 권한이 있는 덱이며,
                타인의 저작권을 침해하지 않음을 확인합니다.
              </span>
            </label>
          </div>

          <div>
            <button
              type="button"
              onClick={handleUpload}
              disabled={uploading || !validFile || title.trim().length < 2 || !category || !agreed}
              className="w-full rounded-xl bg-blue-600 px-5 py-3.5 font-bold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-gray-300 disabled:text-gray-600"
            >
              {uploading ? "덱과 미리보기 처리 중..." : "덱 업로드"}
            </button>
            {uploadError && (
              <div
                role="alert"
                className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-center text-sm font-medium text-red-700"
              >
                {uploadError}
              </div>
            )}
            <p className="mt-3 text-center text-xs text-gray-500">
              업로드된 덱은 파일 형식 검사를 받습니다.
              공개 여부는 검사 결과와 운영 정책에 따라 결정됩니다.
            </p>
          </div>
        </div>
      </div>
    </main>
  );
}
