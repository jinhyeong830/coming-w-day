import { NextResponse } from "next/server";
import { describeDriveError, missingDriveEnv, uploadToDrive } from "@/lib/googleDrive";

// googleapis는 Node.js API(stream 등)가 필요하다.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// 업로드 한 장 기준. Drive 응답이 느릴 때를 대비해 기본값보다 여유를 둔다.
export const maxDuration = 60;

/**
 * 하객 사진 업로드 — 요청 하나에 사진 한 장.
 * FormData: file (필수), guestName (선택)
 *
 * 클라이언트(PhotoShare.tsx)는 업로드 전에 이미지를 리사이즈·압축해 4MB 이하로 보낸다
 * (Vercel 서버리스 함수 요청 본문 제한 약 4.5MB 대응). 이 상한은 원본이 그대로 올라오는
 * 경우(압축 실패 등)를 위한 서버 측 최종 방어선이다.
 */
const MAX_BYTES = 15 * 1024 * 1024;
const NAME_MAX = 20;
const ORIGINAL_NAME_MAX = 80;

const ALLOWED_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/pjpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/heic-sequence": "heic",
  "image/heif-sequence": "heif",
};

/** 파일 앞부분 바이트로 실제 이미지인지 확인한다 (MIME 헤더만으로는 믿지 않는다). */
function sniffImageMime(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP")
    return "image/webp";
  if (buf.length >= 12 && buf.toString("ascii", 4, 8) === "ftyp") {
    const brand = buf.toString("ascii", 8, 12);
    if (["heic", "heix", "heim", "heis", "hevc", "hevx"].includes(brand)) return "image/heic";
    if (["mif1", "msf1", "heif"].includes(brand)) return "image/heif";
  }
  return null;
}

/** Drive 파일명으로 안전하게: 경로 구분자·제어문자 제거, 공백 정리, 길이 제한. */
function sanitize(value: string, max: number): string {
  return value
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** 서버(Vercel은 UTC)와 무관하게 한국 시간 기준 YYYYMMDD-HHmmss. */
function kstTimestamp(date = new Date()): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Seoul",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  return `${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}${parts.second}`;
}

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

  const guestNameRaw = form.get("guestName");
  const guestName = sanitize(typeof guestNameRaw === "string" ? guestNameRaw : "", NAME_MAX) || "하객";

  let originalName = sanitize(file.name || "", ORIGINAL_NAME_MAX);
  if (!originalName) originalName = `photo.${ALLOWED_MIME[sniffed]}`;

  const driveName = `${guestName}_${kstTimestamp()}_${originalName}`;

  try {
    const { id } = await uploadToDrive({ name: driveName, mimeType: sniffed, data: buffer });
    console.info("[photos:upload] ok", { id, bytes: buffer.length, mimeType: sniffed });
    return NextResponse.json({ success: true });
  } catch (error) {
    const info = describeDriveError(error);
    if (info.kind === "invalid_grant") {
      console.error(
        "[photos:auth] invalid_grant — GOOGLE_REFRESH_TOKEN이 만료되었거나 취소되었습니다. " +
          "OAuth Playground에서 refresh token을 다시 발급해 환경변수를 교체하고 재배포하세요.",
        { status: info.status, message: info.message }
      );
    } else if (info.kind === "folder_not_found") {
      console.error(
        "[photos:drive] 폴더를 찾을 수 없습니다(404). GOOGLE_DRIVE_FOLDER_ID가 맞는지, " +
          "drive.file 범위에서 같은 OAuth 클라이언트로 만든 폴더인지 확인하세요.",
        info
      );
    } else {
      console.error(`[photos:drive:${info.kind}]`, info);
    }
    const message =
      info.kind === "rate_limit"
        ? "요청이 많아 잠시 지연되고 있습니다. 잠시 후 다시 시도해주세요."
        : "업로드에 실패했습니다. 잠시 후 다시 시도해주세요.";
    return fail(info.kind === "rate_limit" ? 503 : 502, message);
  }
}
