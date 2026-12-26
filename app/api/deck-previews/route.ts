import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "../../../lib/supabaseAdmin";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IMAGE_BYTES = 1_900_000;
const MIN_IMAGE_BYTES = 32;
const BUCKET = "deck-previews";
type SupportedImageType = "image/png" | "image/jpeg" | "image/webp";
const EXTENSIONS: Record<SupportedImageType, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
};
function reply(payload: Record<string, unknown>, status = 200) {
  return NextResponse.json(payload, { status, headers: { "Cache-Control": "no-store" } });
}
function fail(message: string, status: number) { return reply({ error: message }, status); }

async function authorize(request: Request, deckId: string) {
  const authorization = request.headers.get("authorization");
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token || token.length > 8192) return { ok: false as const, response: fail("로그인이 필요합니다.", 401) };
  if (!UUID_PATTERN.test(deckId)) return { ok: false as const, response: fail("덱 ID가 올바르지 않습니다.", 400) };
  const admin = getSupabaseAdmin();
  const { data: authData, error: authError } = await admin.auth.getUser(token);
  if (authError || !authData.user) return { ok: false as const, response: fail("로그인 정보가 만료되었습니다. 다시 로그인해 주세요.", 401) };
  const userId = authData.user.id;
  const { data: deck, error: deckError } = await admin.from("decks").select("id,uploader_id,is_published").eq("id", deckId).maybeSingle();
  if (deckError) return { ok: false as const, response: fail("덱 정보를 확인하지 못했습니다.", 503) };
  if (!deck || deck.uploader_id !== userId) return { ok: false as const, response: fail("본인이 업로드한 덱만 수정할 수 있습니다.", 403) };
  if (!deck.is_published) return { ok: false as const, response: fail("현재 공개 중인 덱만 미리보기를 수정할 수 있습니다.", 409) };
  return { ok: true as const, admin, userId };
}
function looksLikeImage(bytes: Buffer, mime: SupportedImageType): boolean {
  if (bytes.length < MIN_IMAGE_BYTES) return false;
  if (mime === "image/png") return bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && bytes.toString("ascii",12,16) === "IHDR" && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0;
  if (mime === "image/jpeg") return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes[bytes.length-2] === 255 && bytes[bytes.length-1] === 217;
  return bytes.toString("ascii",0,4) === "RIFF" && bytes.toString("ascii",8,12) === "WEBP" && bytes.readUInt32LE(4)+8 <= bytes.length;
}
async function readLimitedBody(request: Request): Promise<Buffer | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) { await reader.cancel().catch(() => undefined); return null; }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return total < MIN_IMAGE_BYTES ? null : Buffer.concat(chunks,total);
}

export async function GET(request: Request) {
  try {
    const deckId = request.headers.get("x-deck-id")?.trim() ?? "";
    const auth = await authorize(request, deckId);
    if (!auth.ok) return auth.response;
    const { admin } = auth;
    const { data, error } = await admin.from("deck_preview_images").select("storage_path,display_order").eq("deck_id",deckId).order("display_order",{ascending:true});
    if (error) return fail("미리보기 조회에 실패했습니다.",503);
    const images = await Promise.all((data ?? []).filter(row => row.display_order >= 1 && row.display_order <= 5).map(async row => {
      const { data: signed, error: signError } = await admin.storage.from(BUCKET).createSignedUrl(row.storage_path,3600);
      if (signError || !signed?.signedUrl) throw new Error("미리보기 주소 생성 실패");
      const name = row.storage_path.split("/").pop() ?? "";
      return { slot: row.display_order, url: signed.signedUrl, source: name.startsWith("manual-") ? "manual" : name.endsWith(".svg") ? "automatic" : "unknown" };
    }));
    return reply({success:true,deckId,images});
  } catch (error) { console.error("미리보기 조회 오류:",error); return fail("미리보기 조회 중 오류가 발생했습니다.",503); }
}

export async function DELETE(request: Request) {
  try {
    const deckId = request.headers.get("x-deck-id")?.trim() ?? "";
    const slotText = request.headers.get("x-preview-slot")?.trim() ?? "";
    if (!/^[1-5]$/.test(slotText)) return fail("미리보기 순서가 올바르지 않습니다.",400);
    const slot = Number(slotText);
    const auth = await authorize(request,deckId);
    if (!auth.ok) return auth.response;
    const {admin,userId} = auth;
    const {data: previous,error} = await admin.from("deck_preview_images").select("storage_path").eq("deck_id",deckId).eq("display_order",slot).maybeSingle();
    if (error) return fail("기존 미리보기 조회에 실패했습니다.",503);
    if (!previous) return reply({success:true,deckId,slot,deleted:false});
    const oldPath = previous.storage_path;
    const {data: removed,error: deleteError} = await admin.from("deck_preview_images").delete().eq("deck_id",deckId).eq("display_order",slot).eq("storage_path",oldPath).select("storage_path");
    if (deleteError) return fail("미리보기 삭제에 실패했습니다.",503);
    if (!removed?.length) return fail("이미지가 변경되었습니다. 다시 조회해 주세요.",409);
    let cleanupWarning = false;
    if (oldPath.startsWith(`${userId}/${deckId}/`)) {
      const {data: refs,error: refError} = await admin.from("deck_preview_images").select("storage_path").eq("storage_path",oldPath).limit(1);
      if (refError) cleanupWarning = true;
      else if (!refs?.length) {
        const {error: cleanupError} = await admin.storage.from(BUCKET).remove([oldPath]);
        cleanupWarning = Boolean(cleanupError);
      }
    } else cleanupWarning = true;
    return reply({success:true,deckId,slot,deleted:true,cleanupWarning});
  } catch (error) { console.error("미리보기 삭제 오류:",error); return fail("미리보기 삭제 중 오류가 발생했습니다.",503); }
}

export async function POST(request: Request) {
  try {
    const deckId = request.headers.get("x-deck-id")?.trim() ?? "";
    const slotText = request.headers.get("x-preview-slot")?.trim() ?? "";
    if (!/^[1-5]$/.test(slotText)) return fail("미리보기 순서가 올바르지 않습니다.",400);
    const slot = Number(slotText);
    const mime = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!mime || !Object.prototype.hasOwnProperty.call(EXTENSIONS,mime)) return fail("PNG, JPG, WebP 이미지만 업로드할 수 있습니다.",415);
    const imageType = mime as SupportedImageType;
    const lengthHeader = request.headers.get("content-length");
    if (lengthHeader !== null) {
      const length = Number(lengthHeader);
      if (!Number.isSafeInteger(length) || length < MIN_IMAGE_BYTES || length > MAX_IMAGE_BYTES) return fail("이미지 파일은 1.9MB 이하만 허용됩니다.",413);
    }
    const auth = await authorize(request,deckId);
    if (!auth.ok) return auth.response;
    const {admin,userId} = auth;
    const bytes = await readLimitedBody(request);
    if (!bytes) return fail("이미지 파일을 확인해 주세요. 최대 1.9MB입니다.",413);
    if (!looksLikeImage(bytes,imageType)) return fail("이미지의 실제 파일 형식이 올바르지 않습니다.",422);
    const {data: previous,error: previousError} = await admin.from("deck_preview_images").select("storage_path").eq("deck_id",deckId).eq("display_order",slot).maybeSingle();
    if (previousError) return fail("기존 미리보기 정보를 확인하지 못했습니다.",503);
    const newPath = `${userId}/${deckId}/manual-${slot}-${crypto.randomUUID()}.${EXTENSIONS[imageType]}`;
    const {error: storageError} = await admin.storage.from(BUCKET).upload(newPath,bytes,{contentType:imageType,cacheControl:"3600",upsert:false});
    if (storageError) return fail("이미지 파일 저장에 실패했습니다.",503);
    const {error: rowError} = await admin.from("deck_preview_images").upsert({deck_id:deckId,display_order:slot,storage_path:newPath},{onConflict:"deck_id,display_order"});
    if (rowError) {
      const {error: cleanupError} = await admin.storage.from(BUCKET).remove([newPath]);
      if (cleanupError) console.error("새 이미지 정리 실패:",cleanupError);
      return fail("이미지 기록 저장에 실패했습니다.",503);
    }
    let cleanupWarning = false;
    const oldPath = previous?.storage_path;
    if (oldPath && oldPath !== newPath && oldPath.startsWith(`${userId}/${deckId}/`)) {
      const {data: refs,error: refError} = await admin.from("deck_preview_images").select("storage_path").eq("storage_path",oldPath).limit(1);
      if (refError) cleanupWarning = true;
      else if (!refs?.length) {
        const {error: removeError} = await admin.storage.from(BUCKET).remove([oldPath]);
        cleanupWarning = Boolean(removeError);
      }
    }
    return reply({success:true,deckId,slot,replaced:Boolean(previous),cleanupWarning,message:"미리보기 이미지가 저장되었습니다."});
  } catch (error) { console.error("수동 미리보기 API 오류:",error); return fail("미리보기 처리 중 서버 오류가 발생했습니다.",503); }
}
