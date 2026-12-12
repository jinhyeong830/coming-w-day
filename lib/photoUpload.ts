// 서버 전용 — app/api/photos/**/route.ts에서만 import한다.
// 원본 직접 업로드(/api/photos/session)와 압축 업로드(/api/photos)가 같은 규칙을 쓰도록 모아둔다.

export const ALLOWED_MIME: Record<string, string> = {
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

const EXT_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
};

/**
 * 선언된 MIME(없으면 확장자)으로 허용 여부와 Drive에 기록할 MIME을 정한다.
 * 일부 안드로이드는 HEIC의 file.type을 빈 문자열로 넘기므로 확장자로 보완한다.
 */
export function resolveImageMime(declared: string, fileName: string): string | null {
  const type = (declared || "").toLowerCase();
  if (type) return ALLOWED_MIME[type] ? (type === "image/jpg" || type === "image/pjpeg" ? "image/jpeg" : type) : null;
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  return EXT_MIME[ext] ?? null;
}

/** 파일 앞부분 바이트로 실제 이미지인지 확인한다 (MIME 헤더만으로는 믿지 않는다). */
export function sniffImageMime(buf: Buffer): string | null {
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

const NAME_MAX = 20;
const ORIGINAL_NAME_MAX = 80;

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

/** `{하객이름 또는 "하객"}_{YYYYMMDD-HHmmss}_{원본파일명}` */
export function buildDriveName(guestName: unknown, originalName: string, mimeType: string): string {
  const guest = sanitize(typeof guestName === "string" ? guestName : "", NAME_MAX) || "하객";
  const original = sanitize(originalName || "", ORIGINAL_NAME_MAX) || `photo.${ALLOWED_MIME[mimeType] ?? "jpg"}`;
  return `${guest}_${kstTimestamp()}_${original}`;
}
