import { NextResponse } from "next/server";
import { logDriveError, missingDriveEnv, uploadToDrive, withRateLimitBackoff } from "@/lib/googleDrive";
import { ALLOWED_MIME, buildDriveName, sniffImageMime } from "@/lib/photoUpload";

// googleapis는 Node.js API(stream 등)가 필요하다.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 하객 사진 업로드 — 압축본 경로(폴백). 요청 하나에 사진 한 장.
 * FormData: file (필수), guestName (선택)
 *
 * 기본 경로는 원본 직접 업로드(/api/photos/session)이고, 그게 실패한 사진만 클라이언트가
 * 4MB 이하로 압축해 이 경로로 보낸다(Vercel 요청 본문 제한 약 4.5MB).
 */
const MAX_BYTES = 15 * 1024 * 1024;

function fail(status: number, error: string) {
  return NextResponse.json({ success: false, error }, { status });
}

export async function POST(request: Request) {
  const missing = missingDriveEnv();
  if (missing.length > 0) {
    // 값은 출력하지 않고 비어 있는 변수 "이름"만 남긴다.
    console.error("[photos:config] missing env:", missing.join(", "));
    return fail(500, "업로드 설정이 완료되지 않았습니다.");
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch (error) {
    console.error("[photos:parse-body]", error instanceof Error ? error.message : error);
    return fail(400, "잘못된 요청입니다.");
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return fail(400, "사진 파일이 없습니다.");
  }
  if (file.size === 0) {
    return fail(400, "빈 파일은 올릴 수 없습니다.");
  }
  if (file.size > MAX_BYTES) {
    return fail(413, "사진 용량이 너무 큽니다.");
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const sniffed = sniffImageMime(buffer);
  const declared = (file.type || "").toLowerCase();
  // 실제 바이트가 허용된 이미지 형식이어야 한다. 선언된 타입이 비어 있거나(일부 안드로이드 HEIC)
  // 허용 목록에 있으면 통과, 그 외 타입을 선언했다면 거부한다.
  if (!sniffed || (declared && !ALLOWED_MIME[declared])) {
    return fail(415, "사진 파일(JPG, PNG, WEBP, HEIC)만 올릴 수 있습니다.");
  }

  const driveName = buildDriveName(form.get("guestName"), file.name, sniffed);

  try {
    const { id } = await withRateLimitBackoff(
      () => uploadToDrive({ name: driveName, mimeType: sniffed, data: buffer }),
      "photos"
    );
    console.info("[photos:upload] ok", { id, bytes: buffer.length, mimeType: sniffed });
    return NextResponse.json({ success: true });
  } catch (error) {
    const info = logDriveError("photos", error);
    const message =
      info.kind === "rate_limit"
        ? "요청이 많아 잠시 지연되고 있습니다. 잠시 후 다시 시도해주세요."
        : "업로드에 실패했습니다. 잠시 후 다시 시도해주세요.";
    return fail(info.kind === "rate_limit" ? 503 : 502, message);
  }
}
