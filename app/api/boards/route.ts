import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "../../../lib/supabaseAdmin";
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "../../../lib/supabaseAdmin";

// app/api/boards/route.ts | MyAnki 152-2
// 모든 요청에 board=free 또는 board=request를 지정합니다.
// GET    ?board=free&page=1&q=검색어                    글 목록 (제목 검색)
// GET    ?board=free&postId=...                        글 상세
// GET    ?board=free&target=comment&postId=...&page=1  댓글 목록
// POST, PATCH, DELETE는 target=post 또는 target=comment를 반드시 지정합니다.
// 글 수정/삭제에는 postId, 댓글 작성에는 postId, 댓글 수정/삭제에는 postId와 commentId가 필요합니다.
// POST/PATCH는 글이면 {title, body}, 댓글이면 {body}를 JSON으로 보냅니다.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 20;
const MAX_BYTES = 65536;
type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Board = "free" | "request";
type Target = "post" | "comment";
type Options = {
  board: Board;
  target: Target;
  postId: string | null;
  commentId: string | null;
  page: number;
  q: string;
};
type AuthorRow = { id: string; user_id: string; created_at: string; edited_at: string | null };
type PostRow = AuthorRow & { title: string; board_comments: unknown };

function reply(data: Record<string, unknown>, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store", Vary: "Authorization" },
  });
}

function fail(error: string, status: number) {
  return reply({ success: false, error }, status);
}

function unavailable(code?: string) {
  console.error("게시판 요청 실패", code ?? "unknown");
  return fail("게시판 요청을 처리하지 못했어요. 잠시 후 다시 확인해 주세요.", 503);
}

function parseOptions(params: URLSearchParams, method: Method): Options | null {
  const board = params.get("board");
  const target = params.get("target") ?? (method === "GET" ? "post" : null);
  if (board !== "free" && board !== "request") return null;
  if (target !== "post" && target !== "comment") return null;

  const postId = params.get("postId")?.toLowerCase() ?? null;
  const commentId = params.get("commentId")?.toLowerCase() ?? null;
  const changing = method === "PATCH" || method === "DELETE";
  const needsPost = target === "comment" || changing;
  const needsComment = target === "comment" && changing;
  if (postId !== null && !UUID.test(postId)) return null;
  if (needsPost && !postId) return null;
  if (target === "post" && method === "POST" && postId) return null;
  if (needsComment ? !commentId || !UUID.test(commentId) : commentId !== null) return null;

  const listing = method === "GET" && (target === "comment" || !postId);
  const allowed = ["board", "target", "postId", "commentId"];
  if (listing) allowed.push("page");
  if (listing && target === "post") allowed.push("q");
  const keys = Array.from(params.keys());
  if (keys.length !== new Set(keys).size || keys.some(key => !allowed.includes(key))) return null;
  const rawPage = params.get("page") ?? "1";
  const q = (params.get("q") ?? "").trim();
  if (!/^[1-9]\d{0,5}$/.test(rawPage) || Array.from(q).length > 80 ||
      q.includes("*") || hasControl(q)) return null;
  return { board, target, postId, commentId, page: Number(rawPage), q };
}

function hasControl(value: string) {
  return Array.from(value).some(c => {
    const n = c.charCodeAt(0);
    return n < 32 || (n >= 127 && n <= 159) || n === 0x2028 || n === 0x2029;
  });
}

function hasContent(value: string) {
  return /[^\s\u200B-\u200F\u2060\uFEFF]/.test(value);
}

type Input = { title: string; body: string };
async function readInput(request: Request, target: Target): Promise<Input | Response> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return fail("글을 JSON 형식으로 보내 주세요.", 415);
  }
  if (!request.body) return fail("내용을 입력해 주세요.", 400);
  const tooLarge = () => fail("요청이 너무 커요. 입력한 내용을 확인해 주세요.", 413);
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return tooLarge();

  const reader = request.body.getReader();
  const buffer = new Uint8Array(MAX_BYTES);
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return tooLarge();
      }
      buffer.set(value, size);
      size += value.byteLength;
    }

    const raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
    const value: unknown = JSON.parse(raw);
    const post = target === "post";
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        !("body" in value) || typeof value.body !== "string" ||
        Object.keys(value).length !== (post ? 2 : 1)) {
      return fail("입력 항목을 확인해 주세요.", 400);
    }
    const title = "title" in value && typeof value.title === "string" ? value.title.trim() : "";
    const body = value.body.replace(/\r\n?/g, "\n").trim();
    if (post && (!hasContent(title) || Array.from(title).length > 80 || hasControl(title))) {
      return fail("제목은 한 줄로 1~80자까지 입력해 주세요.", 400);
    }
    if (!hasContent(body) || Array.from(body).length > (post ? 5000 : 500)) {
      return fail(post ? "본문은 1~5,000자까지 입력해 주세요." : "댓글은 1~500자까지 입력해 주세요.", 400);
    }
    const unpaired = /[\uD800-\uDFFF]/u;
    if (body.includes("\u0000") || unpaired.test(title) || unpaired.test(body)) {
      return fail("저장할 수 없는 문자가 포함되어 있어요.", 400);
    }
    return { title, body };
  } catch {
    return fail("입력한 내용을 다시 확인해 주세요.", 400);
  } finally {
    reader.releaseLock();
  }
}

function memberClient(token: string) {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: { headers: { Authorization: "Bearer " + token } },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    }
  );
}

// 한 페이지의 작성자를 한 번에 조회합니다. 응답에는 사용자 ID를 담지 않습니다.
async function authorLabels(rows: AuthorRow[], viewer: string | null) {
  const ids = Array.from(new Set(rows.map(row => row.user_id)));
  const names = new Map<string, string>();
  if (ids.length) {
    const { data, error } = await getSupabaseAdmin().from("profiles").select("id,nickname").in("id", ids);
    if (error) console.warn("게시판 닉네임 조회 실패", error.code);
    for (const profile of data ?? []) {
      const name = profile.nickname?.trim();
      if (name) names.set(profile.id, name);
    }
  }
  return (row: AuthorRow) => ({
    id: row.id,
    nickname: names.get(row.user_id) ?? "작성자 정보 없음",
    isMine: viewer !== null && viewer === row.user_id,
    createdAt: row.created_at,
    editedAt: row.edited_at,
  });
}

function postFields(row: PostRow) {
  const counts = row.board_comments;
  const n = Array.isArray(counts) ? Number(counts[0]?.count ?? 0) : NaN;
  return { title: row.title, commentCount: Number.isSafeInteger(n) && n >= 0 ? n : null };
}

function pageInfo(board: Board, viewer: string | null, page: number, total: number) {
  return {
    success: true, board, signedIn: viewer !== null, page, total,
    pageSize: PAGE_SIZE, hasMore: page * PAGE_SIZE < total,
  };
}

async function readBoard(options: Options, viewer: string | null): Promise<Response> {
  const { board, target, postId, page, q } = options;
  const admin = getSupabaseAdmin();
  const start = (page - 1) * PAGE_SIZE;
  const end = start + PAGE_SIZE - 1;
  const missing = () => fail("공개된 게시글을 찾을 수 없어요.", 404);

  if (target === "comment" && postId) {
    // 부모 글의 게시판과 공개 여부까지 같은 요청에서 확인합니다.
    const { data, error, count } = await admin.from("board_comments")
      .select("id,user_id,body,created_at,edited_at,board_posts!inner(id)", { count: "exact" })
      .eq("post_id", postId).eq("is_hidden", false)
      .eq("board_posts.board", board).eq("board_posts.is_hidden", false)
      .order("created_at", { ascending: false }).order("id", { ascending: false })
      .range(start, end);
    if (page > 1 && (error?.code === "PGRST103" || (!error && data?.length === 0))) {
      return readBoard({ ...options, page: 1 }, viewer);
    }
    if (error || !data || count === null) return unavailable(error?.code);
    if (!data.length) {
      const parent = await admin.from("board_posts").select("id")
        .eq("id", postId).eq("board", board).eq("is_hidden", false).maybeSingle();
      if (parent.error) return unavailable(parent.error.code);
      if (!parent.data) return missing();
    }
    const rows: (AuthorRow & { body: string })[] = data;
    const author = await authorLabels(rows, viewer);
    return reply({
      ...pageInfo(board, viewer, page, count), postId,
      comments: rows.map(row => ({ ...author(row), body: row.body })),
    });
  }

  if (postId) {
    const { data, error } = await admin.from("board_posts")
      .select("id,user_id,title,body,created_at,edited_at,board_comments(count)")
      .eq("board", board).eq("id", postId).eq("is_hidden", false)
      .eq("board_comments.is_hidden", false).maybeSingle();
    if (error) return unavailable(error.code);
    if (!data) return missing();
    const row: PostRow & { body: string } = data;
    const author = await authorLabels([row], viewer);
    return reply({
      success: true, board, signedIn: viewer !== null,
      post: { ...author(row), ...postFields(row), body: row.body },
    });
  }

  // 목록에서는 본문을 전송하지 않습니다. 댓글이 없는 글도 표시합니다.
  let query = admin.from("board_posts")
    .select("id,user_id,title,created_at,edited_at,board_comments(count)", { count: "exact" })
    .eq("board", board).eq("is_hidden", false).eq("board_comments.is_hidden", false);
  if (q) query = query.ilike("title", "%" + q.replace(/[\\%_]/g, "\\$&") + "%");
  const { data, error, count } = await query
    .order("created_at", { ascending: false }).order("id", { ascending: false })
    .range(start, end);
  if (page > 1 && (error?.code === "PGRST103" || (!error && data?.length === 0))) {
    return readBoard({ ...options, page: 1 }, viewer);
  }
  if (error || !data || count === null) return unavailable(error?.code);
  const rows: PostRow[] = data;
  const author = await authorLabels(rows, viewer);
  return reply({
    ...pageInfo(board, viewer, page, count), q,
    posts: rows.map(row => ({ ...author(row), ...postFields(row) })),
  });
}

type WriteResult = { data: { id: string }[] | null; error: { code: string; message?: string } | null };

function written(options: Options, method: Method, result: WriteResult) {
  const { board, target, postId } = options;
  if (result.error) {
    const code = result.error.code;
    if (method === "POST" && code === "PT429") {
      const message = result.error.message;
      if (message === "작성 간격 제한") {
        return fail(target === "post" ? "게시글은 60초에 한 번 작성할 수 있어요." : "댓글은 10초에 한 번 작성할 수 있어요.", 429);
      }
      if (message === "일일 작성 제한") {
        return fail(target === "post" ? "오늘 게시글 작성 한도(20개)를 초과했어요. 내일 다시 작성해 주세요." : "오늘 댓글 작성 한도(100개)를 초과했어요. 내일 다시 작성해 주세요.", 429);
      }
      if (message === "동일 내용 반복 등록 제한") {
        return fail("동일한 내용을 반복해서 등록할 수 없어요.", 429);
      }
      return fail("작성 제한에 도달했어요. 잠시 후 다시 시도해 주세요.", 429);
    }
    if (code === "23514") return fail("글자 수와 입력 내용을 확인해 주세요.", 400);
    if (code === "23503") return fail("게시글을 찾을 수 없어요.", 404);
    if (code === "42501") return fail("이 작업을 할 권한이 없어요.", 403);
    if (code === "PGRST301" || code === "PGRST303") return fail("다시 로그인해 주세요.", 401);
    return unavailable(code);
  }
  const id = result.data?.[0]?.id;
  if (!id) {
    if (method === "POST") return fail("저장 여부를 확인하지 못했어요. 목록을 확인해 주세요.", 503);
    return fail("변경할 수 있는 글이나 댓글을 찾지 못했어요.", 404);
  }
  const ids = target === "post" ? { postId: id } : { postId, commentId: id };
  return reply({ success: true, target, board, ...ids }, method === "POST" ? 201 : 200);
}

async function writeBoard(
  request: Request, method: Exclude<Method, "GET">, options: Options,
  member: ReturnType<typeof memberClient>
) {
  const { board, postId, commentId, target } = options;
  // 회원의 로그인 토큰으로만 변경합니다. 작성자와 숨김 여부는 149-1의 DB 정책이 확인합니다.
  // 회원 토큰에는 user_id 열 접근 권한이 없으므로 해당 열을 읽거나 필터로 쓰지 않습니다.
  const input = method === "DELETE" ? null : await readInput(request, target);
  if (input instanceof Response) return input;

  if (target === "post") {
    if (method === "POST" && input) {
      const result = await member.from("board_posts")
        .insert({ board, title: input.title, body: input.body }).select("id");
      return written(options, method, result);
    }
    if (!postId) return fail("게시글 ID가 필요해요.", 400);
    const result = input
      ? await member.from("board_posts").update({ title: input.title, body: input.body })
          .eq("id", postId).eq("board", board).eq("is_hidden", false).select("id")
      : await member.from("board_posts").delete()
          .eq("id", postId).eq("board", board).eq("is_hidden", false).select("id");
    return written(options, method, result);
  }

  if (!postId) return fail("게시글 ID가 필요해요.", 400);
  const parent = await member.from("board_posts").select("id")
    .eq("id", postId).eq("board", board).eq("is_hidden", false).maybeSingle();
  if (parent.error) return unavailable(parent.error.code);
  if (!parent.data) return fail("공개된 게시글을 찾을 수 없어요.", 404);

  if (method === "POST" && input) {
    const result = await member.from("board_comments")
      .insert({ post_id: postId, body: input.body }).select("id");
    return written(options, method, result);
  }
  if (!commentId) return fail("댓글 ID가 필요해요.", 400);
  const result = input
    ? await member.from("board_comments").update({ body: input.body })
        .eq("id", commentId).eq("post_id", postId).select("id")
    : await member.from("board_comments").delete()
        .eq("id", commentId).eq("post_id", postId).select("id");
  return written(options, method, result);
}

async function handle(request: Request, method: Method) {
  const params = new URL(request.url).searchParams;
  const authorization = request.headers.get("authorization");
  try {
    const options = parseOptions(params, method);
    if (!options) return fail("게시판 종류, 글 번호, 검색어 또는 페이지 번호를 확인해 주세요.", 400);
    if (method === "GET" && authorization === null) return await readBoard(options, null);

    const token = authorization?.match(/^Bearer ([^\s,]+)$/i)?.[1];
    if (!token || token.length > 8192) return fail("로그인이 필요해요.", 401);
    const member = memberClient(token);
    const { data, error } = await member.auth.getUser(token);
    if (error || !data.user || ("is_anonymous" in data.user && data.user.is_anonymous)) {
      if (error?.status === 429 || (error?.status ?? 0) >= 500) {
        return fail("로그인 확인이 지연되고 있어요. 잠시 후 다시 시도해 주세요.", 503);
      }
      return fail("다시 로그인해 주세요.", 401);
    }
    if (method === "GET") return await readBoard(options, data.user.id);
    return await writeBoard(request, method, options, member);
  } catch {
    return unavailable();
  }
}

export async function GET(request: Request) {
  return handle(request, "GET");
}

export async function POST(request: Request) {
  return handle(request, "POST");
}

export async function PATCH(request: Request) {
  return handle(request, "PATCH");
}

export async function DELETE(request: Request) {
  return handle(request, "DELETE");
}
