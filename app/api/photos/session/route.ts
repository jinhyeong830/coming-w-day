import { NextResponse } from "next/server";
import { createResumableSession, logDriveError, missingDriveEnv, withRateLimitBackoff } from "@/lib/googleDrive";
import { buildDriveName, resolveImageMime } from "@/lib/photoUpload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * 원본 직접 업로드용 세션 발급 — 사진 한 장당 한 번 호출한다.
 * JSON: { fileName, mimeType, size, guestName? } → { uploadUrl }
 *
 * 브라우저는 받은 uploadUrl로 원본 파일을 Google Drive에 직접 PUT한다.
 * 사진 바이트가 Vercel을 거치지 않으므로 요청 본문 제한(약 4.5MB)이 없고, 원본이 그대로 저장된다.
 * Google 토큰/시크릿은 서버에만 있고, uploadUrl로는 이 파일 한 개만 올릴 수 있다.
 */
const MAX_BYTES = 100 * 1024 * 1024;

function fail(status: number, error: string) {
  return NextResponse.json({ success: false, error }, { status });
}

/** 이 사이트에서 온 요청인지 확인한다(Origin의 host가 요청 host와 같아야 함). */
function sameSiteOrigin(request: Request): string | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    return new URL(origin).host === host ? origin : null;
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  const missing = missingDriveEnv();
  if (missing.length > 0) {
    console.error("[photos-session:config] missing env:", missing.join(", "));
    return fail(500, "업로드 설정이 완료되지 않았습니다.");
  }

  const origin = sameSiteOrigin(request);
  if (!origin) {
    return fail(403, "잘못된 요청입니다.");
  }

  let body: { fileName?: unknown; mimeType?: unknown; size?: unknown; guestName?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail(400, "잘못된 요청입니다.");
  }

  const fileName = typeof body.fileName === "string" ? body.fileName : "";
  const size = typeof body.size === "number" && Number.isFinite(body.size) ? body.size : 0;
  if (size <= 0) {
    return fail(400, "빈 파일은 올릴 수 없습니다.");
  }
  if (size > MAX_BYTES) {
    return fail(413, "사진 용량이 너무 큽니다.");
  }
  const mimeType = resolveImageMime(typeof body.mimeType === "string" ? body.mimeType : "", fileName);
  if (!mimeType) {
    return fail(415, "사진 파일(JPG, PNG, WEBP, HEIC)만 올릴 수 있습니다.");
  }

  const driveName = buildDriveName(body.guestName, fileName, mimeType);

  try {
    const uploadUrl = await withRateLimitBackoff(
      () => createResumableSession({ name: driveName, mimeType, size, origin }),
      "photos-session"
    );
    return NextResponse.json({ success: true, uploadUrl, mimeType });
  } catch (error) {
    const info = logDriveError("photos-session", error);
    return fail(
      info.kind === "rate_limit" ? 503 : 502,
      info.kind === "rate_limit"
        ? "요청이 많아 잠시 지연되고 있습니다. 잠시 후 다시 시도해주세요."
        : "업로드에 실패했습니다. 잠시 후 다시 시도해주세요."
    );
  }
}
