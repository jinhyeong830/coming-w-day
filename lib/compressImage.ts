/**
 * 업로드 전 클라이언트 이미지 리사이즈·압축.
 *
 * Vercel 서버리스 함수의 요청 본문 제한(약 4.5MB) 때문에 폰 원본 사진(보통 3~12MB)을 그대로 보내면
 * 413으로 실패한다. 긴 변 2560px / JPEG 0.85로 줄이고, 그래도 크면 단계적으로 더 줄인다.
 */
export const UPLOAD_TARGET_BYTES = 4 * 1024 * 1024;

const PASSTHROUGH_TYPES = ["image/jpeg", "image/png", "image/webp"];
// 이 크기 이하의 일반 형식 사진은 화질 보존을 위해 그대로 보낸다.
const PASSTHROUGH_MAX_BYTES = 2.5 * 1024 * 1024;

const ATTEMPTS: { maxSide: number; quality: number }[] = [
  { maxSide: 2560, quality: 0.85 },
  { maxSide: 2560, quality: 0.75 },
  { maxSide: 2048, quality: 0.8 },
  { maxSide: 1600, quality: 0.75 },
];

type Decoded = { source: CanvasImageSource; width: number; height: number; release: () => void };

async function decode(file: File): Promise<Decoded> {
  // createImageBitmap은 EXIF 회전을 반영한다(imageOrientation 기본값 from-image).
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    } catch {
      // 일부 WebView(구형 iOS/카카오톡 인앱)에서는 실패할 수 있다 → <img>로 재시도
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("decode failed"));
      img.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      release: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function toBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

function jpgName(name: string): string {
  const base = name.replace(/\.[^.]+$/, "") || "photo";
  return `${base}.jpg`;
}

export class ImagePrepareError extends Error {}

export async function prepareImageForUpload(file: File): Promise<File> {
  if (PASSTHROUGH_TYPES.includes(file.type) && file.size <= PASSTHROUGH_MAX_BYTES) {
    return file;
  }

  let decoded: Decoded;
  try {
    decoded = await decode(file);
  } catch {
    // 브라우저가 디코딩하지 못하는 형식(예: 안드로이드의 HEIC). 작으면 원본 그대로 보낸다.
    if (file.size <= UPLOAD_TARGET_BYTES) return file;
    throw new ImagePrepareError("이 사진은 변환할 수 없어요. 다른 사진을 선택해주세요.");
  }

  try {
    for (const { maxSide, quality } of ATTEMPTS) {
      const scale = Math.min(1, maxSide / Math.max(decoded.width, decoded.height));
      const w = Math.max(1, Math.round(decoded.width * scale));
      const h = Math.max(1, Math.round(decoded.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) break;
      // 투명 PNG가 JPEG에서 검게 변하지 않도록 흰 배경을 깐다.
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(decoded.source, 0, 0, w, h);
      const blob = await toBlob(canvas, quality);
      canvas.width = 0;
      canvas.height = 0; // iOS 캔버스 메모리 즉시 해제
      if (blob && blob.size > 0 && blob.size <= UPLOAD_TARGET_BYTES) {
        return new File([blob], jpgName(file.name), { type: "image/jpeg", lastModified: file.lastModified });
      }
    }
  } finally {
    decoded.release();
  }

  if (file.size <= UPLOAD_TARGET_BYTES) return file;
  throw new ImagePrepareError("사진 용량을 줄이지 못했어요. 다른 사진을 선택해주세요.");
}
