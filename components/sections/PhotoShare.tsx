"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { createPortal } from "react-dom";
import Reveal from "@/components/ui/Reveal";
import { lockBodyScroll, unlockBodyScroll } from "@/lib/scrollLock";
import { copyText } from "@/lib/copyText";
import { showToast } from "@/lib/toast";
import { weddingInfo } from "@/data/wedding";
import { ImagePrepareError, prepareImageForUpload } from "@/lib/compressImage";

type PhotoStatus = "pending" | "uploading" | "done" | "error";
type SelectedPhoto = { id: number; file: File; url: string; status: PhotoStatus; error?: string };
type Step = "select" | "uploading" | "result";

const MAX_PHOTOS = 200;
// 선택한 원본 합계 기준(업로드 전 압축되므로 실제 전송량은 훨씬 작다).
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
// 동시에 처리(압축+전송)하는 장수. 휴대폰 메모리와 Drive 쓰기 속도 제한을 고려해 3장으로 둔다.
const CONCURRENCY = 3;
// 미리보기는 이 개수까지만 그린다. 원본 수백 장을 한꺼번에 디코딩하면 iOS/인앱 브라우저가 튕길 수 있다.
const PREVIEW_LIMIT = 24;
const REQUEST_TIMEOUT_MS = 90_000;

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)}GB`;
  return `${Math.max(1, Math.round(bytes / 1024 / 1024))}MB`;
}

type WakeLockLike = { release: () => Promise<void> };

/** 업로드 중 화면이 꺼지면 전송이 멈추므로 가능하면 화면 켜짐을 유지한다(미지원 브라우저는 무시). */
async function requestWakeLock(): Promise<WakeLockLike | null> {
  try {
    const nav = navigator as Navigator & { wakeLock?: { request: (type: "screen") => Promise<WakeLockLike> } };
    return (await nav.wakeLock?.request("screen")) ?? null;
  } catch {
    return null;
  }
}

class UploadError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

/**
 * 사이트 내부 업로드 UX (Google Drive는 사용자에게 절대 노출되지 않는다).
 *
 * 기본: 원본 그대로 업로드 (화질·EXIF·색상 프로필 보존)
 *   1) POST /api/photos/session → 서버가 내 계정의 OAuth refresh token으로 Drive resumable 세션 생성
 *   2) 브라우저가 받은 세션 URL로 원본 파일을 Google Drive에 직접 PUT (Vercel을 거치지 않아 크기 제한 없음)
 * 폴백: 원본 업로드가 실패한 사진만 4MB 이하로 압축해 POST /api/photos (서버가 Drive에 업로드)
 *
 * 요청당 한 장, 3장씩 동시. Drive 자격 증명은 서버 환경변수에만 있고 브라우저로는 절대 내려오지 않는다.
 * 세션 URL로는 그 파일 한 개만 올릴 수 있다.
 */
async function postJson(url: string, data: unknown): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
  } catch {
    throw new UploadError("네트워크 연결이 불안정해요.", true);
  }
}

async function failFromResponse(res: Response): Promise<never> {
  if (res.status === 413) throw new UploadError("사진 용량이 너무 커요.", false);
  // 호스팅의 413 등은 JSON이 아닐 수 있으므로 파싱 실패를 허용한다.
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  throw new UploadError(body?.error ?? "업로드에 실패했어요.", res.status >= 500 || res.status === 429);
}

/** 원본 업로드: 세션을 받아 Drive로 직접 PUT. */
async function uploadOriginal(file: File, guestName: string): Promise<void> {
  const res = await postJson("/api/photos/session", {
    fileName: file.name,
    mimeType: file.type,
    size: file.size,
    guestName,
  });
  if (!res.ok) await failFromResponse(res);
  const { uploadUrl, mimeType } = (await res.json()) as { uploadUrl: string; mimeType: string };

  // 느린 회선에서도 큰 원본이 끊기지 않도록 용량에 비례해 넉넉히 기다린다(약 64KB/s 기준 + 60초).
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000 + Math.ceil(file.size / 64));
  let put: Response;
  try {
    put = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": mimeType },
      body: file,
      signal: controller.signal,
    });
  } catch {
    throw new UploadError("네트워크 연결이 불안정해요.", true);
  } finally {
    clearTimeout(timer);
  }
  if (!put.ok) throw new UploadError("업로드에 실패했어요.", put.status >= 500 || put.status === 429);
}

/** 압축 업로드(폴백): 4MB 이하로 줄여 서버를 거쳐 업로드. */
async function uploadCompressed(file: File, guestName: string): Promise<void> {
  let prepared: File;
  try {
    prepared = await prepareImageForUpload(file);
  } catch (error) {
    throw new UploadError(
      error instanceof ImagePrepareError ? error.message : "사진을 준비하지 못했어요.",
      false
    );
  }

  const formData = new FormData();
  formData.append("file", prepared, prepared.name);
  if (guestName) formData.append("guestName", guestName);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch("/api/photos", { method: "POST", body: formData, signal: controller.signal });
  } catch {
    throw new UploadError("네트워크 연결이 불안정해요.", true);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) await failFromResponse(res);
}

/** 네트워크/서버 오류는 1.5초 뒤 한 번 더 시도한다. */
async function retryOnce(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    if (!(error instanceof UploadError && error.retryable)) throw error;
    await new Promise((r) => setTimeout(r, 1500));
    await fn();
  }
}

/** 원본 업로드를 먼저 시도하고, 끝내 실패하면 압축본으로라도 보낸다. */
async function uploadWithRetry(file: File, guestName: string): Promise<void> {
  try {
    await retryOnce(() => uploadOriginal(file, guestName));
  } catch (error) {
    console.warn("[photo-share] 원본 업로드 실패 → 압축 업로드로 재시도", error);
    await retryOnce(() => uploadCompressed(file, guestName));
  }
}

export default function PhotoShare() {
  const [isOpen, setIsOpen] = useState(false);

  function openModal() {
    setIsOpen(true);
    lockBodyScroll();
  }
  function closeModal() {
    setIsOpen(false);
    unlockBodyScroll();
  }

  return (
    <section id="share" className="section share" data-theme="dark">
      <div className="share-inner section-pad">
        <Reveal as="p" className="eyebrow">
          Share
        </Reveal>
        <Reveal as="button" className="photo-cta" id="btnPhotoShare" type="button" onClick={openModal}>
          <span className="photo-cta-label">Photo</span>
          <span className="photo-cta-text">사진 공유하기</span>
          <span className="photo-cta-arrow" aria-hidden="true">
            →
          </span>
        </Reveal>
        {/* <Reveal
          as="button"
          className="text-link"
          id="btnCopyLink"
          type="button"
          onClick={async () => {
            await copyText(window.location.href);
            showToast("링크가 복사되었습니다.");
          }}
        >
          링크 복사
        </Reveal> */}
      </div>
      <footer className="site-footer">
        <p className="footer-names">
          <span>{weddingInfo.groomNameEn}</span>
          <span className="amp">&amp;</span>
          <span>{weddingInfo.brideNameEn}</span>
        </p>
        <p className="footer-date">{weddingInfo.dateLabel}</p>
        <p className="footer-thanks">Thank you for being part of our story.</p>
      </footer>

      {isOpen && <PhotoModal onClose={closeModal} />}
    </section>
  );
}

function PhotoModal({ onClose }: { onClose: () => void }) {
  const [step, setStep] = useState<Step>("select");
  const [photos, setPhotos] = useState<SelectedPhoto[]>([]);
  const [guestName, setGuestName] = useState("");
  const [progress, setProgress] = useState({ current: 0, total: 0 });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const nextId = useRef(0);
  const photosRef = useRef(photos);
  photosRef.current = photos;
  const stepRef = useRef(step);
  stepRef.current = step;

  function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length === 0) return;
    let count = photosRef.current.length;
    let total = photosRef.current.reduce((sum, p) => sum + p.file.size, 0);
    const accepted: File[] = [];
    let hitCount = false;
    let hitSize = false;
    for (const file of files) {
      if (count >= MAX_PHOTOS) {
        hitCount = true;
        break;
      }
      if (total + file.size >= MAX_TOTAL_BYTES) {
        hitSize = true;
        continue; // 더 작은 사진은 아직 들어갈 수 있으므로 계속 본다.
      }
      accepted.push(file);
      count++;
      total += file.size;
    }
    if (hitCount) showToast(`한 번에 최대 ${MAX_PHOTOS}장까지 올릴 수 있습니다.`);
    else if (hitSize) showToast("한 번에 1GB 미만까지 올릴 수 있어 일부 사진은 제외했습니다.");
    // object URL은 미리보기에 실제로 그려질 때만 디코딩되므로 만들어 두는 것 자체는 가볍다.
    const added = accepted.map((file) => ({
      id: nextId.current++,
      file,
      url: URL.createObjectURL(file),
      status: "pending" as PhotoStatus,
    }));
    setPhotos((prev) => [...prev, ...added]);
  }

  function removePhoto(id: number) {
    setPhotos((prev) => {
      const target = prev.find((p) => p.id === id);
      if (target) URL.revokeObjectURL(target.url);
      return prev.filter((p) => p.id !== id);
    });
  }

  function setStatus(id: number, status: PhotoStatus, error?: string) {
    setPhotos((prev) => prev.map((p) => (p.id === id ? { ...p, status, error } : p)));
  }

  /**
   * 대기/실패 상태의 사진만 업로드한다(이미 올라간 사진은 다시 보내지 않는다).
   * 요청 하나에 한 장씩, CONCURRENCY장씩 동시에 처리한다.
   */
  async function runUpload() {
    const queue = photosRef.current.filter((p) => p.status !== "done");
    if (queue.length === 0) return;
    const name = guestName.trim();
    setStep("uploading");
    setProgress({ current: 0, total: queue.length });
    const wakeLock = await requestWakeLock();

    let next = 0;
    let finished = 0;
    async function worker() {
      while (next < queue.length) {
        const photo = queue[next++];
        setStatus(photo.id, "uploading");
        try {
          await uploadWithRetry(photo.file, name);
          setStatus(photo.id, "done");
        } catch (error) {
          setStatus(photo.id, "error", error instanceof Error ? error.message : "업로드에 실패했어요.");
        }
        finished++;
        setProgress({ current: finished, total: queue.length });
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
    } finally {
      wakeLock?.release().catch(() => {});
    }
    setStep("result");
  }

  function handleClose() {
    // 업로드 중에는 닫지 않는다(닫으면 남은 사진 전송이 중단된다).
    if (stepRef.current === "uploading") return;
    photosRef.current.forEach((p) => URL.revokeObjectURL(p.url));
    onClose();
  }

  function resetForMore() {
    photosRef.current.forEach((p) => URL.revokeObjectURL(p.url));
    setPhotos([]);
    setStep("select");
  }

  useEffect(() => {
    function handleKeydown(e: KeyboardEvent) {
      if (e.key === "Escape") handleClose();
    }
    document.addEventListener("keydown", handleKeydown);
    return () => document.removeEventListener("keydown", handleKeydown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 업로드 중 페이지를 벗어나려 하면 브라우저 기본 확인창을 띄운다.
  useEffect(() => {
    if (step !== "uploading") return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [step]);

  const doneCount = photos.filter((p) => p.status === "done").length;
  const failed = photos.filter((p) => p.status === "error");
  const totalBytes = photos.reduce((sum, p) => sum + p.file.size, 0);

  return createPortal(
    <div className="photo-modal is-open" aria-hidden="false">
      <div className="photo-modal-backdrop" onClick={handleClose} />
      <div className="photo-sheet" role="dialog" aria-modal="true" aria-labelledby="photoModalTitle">
        {step === "select" && (
          <div>
            <div className="photo-sheet-head">
              <p className="eyebrow" style={{ marginBottom: 0 }}>
                Photo
              </p>
              <button className="photo-close" type="button" aria-label="닫기" onClick={handleClose}>
                CLOSE ✕
              </button>
            </div>
            <h3 id="photoModalTitle" className="photo-sheet-title">
              사진 공유하기
            </h3>
            <p className="photo-sheet-desc">
              우리의 특별한 순간을
              <br />
              사진으로 남겨주세요.
            </p>

            <div className="field photo-name-field">
              <label htmlFor="photoGuestName">이름 (선택)</label>
              <input
                id="photoGuestName"
                type="text"
                maxLength={20}
                autoComplete="name"
                placeholder="보내시는 분의 이름"
                value={guestName}
                onChange={(e) => setGuestName(e.target.value)}
              />
            </div>

            <button
              className="photo-add-btn"
              type="button"
              disabled={photos.length >= MAX_PHOTOS}
              onClick={() => fileInputRef.current?.click()}
            >
              + 사진 추가하기
            </button>
            <input type="file" accept="image/*" multiple hidden ref={fileInputRef} onChange={handleFileChange} />
            <p className="photo-hint">
              {photos.length > 0
                ? `${photos.length}장 선택됨 · ${formatBytes(totalBytes)}`
                : `한 번에 최대 ${MAX_PHOTOS}장 · 1GB 미만까지 올릴 수 있어요`}
              {photos.length > 0 && (
                <button type="button" className="photo-clear-link" onClick={resetForMore}>
                  전체 지우기
                </button>
              )}
            </p>

            <PreviewGrid photos={photos} onRemove={removePhoto} />

            <button
              className="btn btn-primary photo-upload-btn"
              type="button"
              disabled={photos.length === 0}
              onClick={runUpload}
            >
              사진 올리기
            </button>
          </div>
        )}

        {step === "uploading" && (
          <div className="photo-sheet-status" aria-live="polite">
            <span className="photo-spinner" aria-hidden="true" />
            <p className="photo-status-text">
              {progress.total > 1 ? `${progress.current}/${progress.total} 올리는 중` : "사진을 보내는 중입니다…"}
            </p>
            <p className="photo-hint">업로드가 끝날 때까지 이 화면을 유지해주세요.</p>
          </div>
        )}

        {step === "result" && failed.length === 0 && (
          <div className="photo-sheet-status">
            <p className="photo-sheet-title">사진이 공유되었습니다.</p>
            <p className="photo-sheet-desc">
              소중한 사진 {doneCount}장을 보내주셔서
              <br />
              감사합니다.
            </p>
            <button className="btn btn-primary" type="button" onClick={handleClose}>
              닫기
            </button>
            <button className="photo-more-link" type="button" onClick={resetForMore}>
              사진 더 올리기
            </button>
          </div>
        )}

        {step === "result" && failed.length > 0 && (
          <div>
            <div className="photo-sheet-head">
              <p className="eyebrow" style={{ marginBottom: 0 }}>
                Photo
              </p>
              <button className="photo-close" type="button" aria-label="닫기" onClick={handleClose}>
                CLOSE ✕
              </button>
            </div>
            <p className="photo-sheet-title">
              {doneCount > 0 ? `${doneCount}장을 보냈습니다.` : "사진을 보내지 못했습니다."}
            </p>
            <p className="photo-sheet-desc">
              {failed.length}장은 올리지 못했어요. 아래 사진만 다시 시도할 수 있습니다.
              <br />
              <span className="photo-error-text">{failed[0].error}</span>
            </p>
            <PreviewGrid photos={failed} onRemove={removePhoto} isError />
            <button className="btn btn-primary photo-upload-btn" type="button" onClick={runUpload}>
              실패한 사진 다시 올리기
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

/** 앞쪽 일부만 썸네일로 그리고, 나머지는 "+N" 타일로 묶는다(수백 장 디코딩 방지). */
function PreviewGrid({
  photos,
  onRemove,
  isError = false,
}: {
  photos: SelectedPhoto[];
  onRemove: (id: number) => void;
  isError?: boolean;
}) {
  if (photos.length === 0) return null;
  const overflow = photos.length > PREVIEW_LIMIT;
  const visible = overflow ? photos.slice(0, PREVIEW_LIMIT - 1) : photos;
  return (
    <div className="photo-preview-grid">
      {visible.map((p, i) => (
        <div className={isError ? "photo-thumb is-error" : "photo-thumb"} key={p.id}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={p.url} alt={`${isError ? "실패한" : "선택한"} 사진 ${i + 1}`} loading="lazy" decoding="async" />
          <button
            type="button"
            className="photo-thumb-remove"
            aria-label={isError ? "이 사진 빼기" : "사진 삭제"}
            onClick={() => onRemove(p.id)}
          >
            ✕
          </button>
        </div>
      ))}
      {overflow && (
        <div className="photo-thumb photo-thumb-more" aria-label={`외 ${photos.length - visible.length}장`}>
          +{photos.length - visible.length}
        </div>
      )}
    </div>
  );
}
