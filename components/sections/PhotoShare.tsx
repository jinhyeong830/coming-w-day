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

const MAX_PHOTOS = 30;
const REQUEST_TIMEOUT_MS = 90_000;

class UploadError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

/**
 * 사이트 내부 업로드 UX (Google Drive는 사용자에게 절대 노출되지 않는다).
 *
 *   사용자 → 이 업로드 UI → (클라이언트에서 4MB 이하로 압축) → POST /api/photos (한 장씩)
 *          → 서버가 내 계정의 OAuth refresh token으로 Drive API 호출 → 지정 폴더에 저장
 *
 * Drive 자격 증명은 서버 환경변수에만 있고 브라우저로는 절대 내려오지 않는다.
 */
async function uploadOne(file: File, guestName: string): Promise<void> {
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

  if (res.ok) return;
  if (res.status === 413) throw new UploadError("사진 용량이 너무 커요.", false);
  // 호스팅의 413 등은 JSON이 아닐 수 있으므로 파싱 실패를 허용한다.
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  throw new UploadError(body?.error ?? "업로드에 실패했어요.", res.status >= 500 || res.status === 429);
}

/** 네트워크/서버 오류는 한 번 더 자동 재시도한다. */
async function uploadWithRetry(file: File, guestName: string): Promise<void> {
  try {
    await uploadOne(file, guestName);
  } catch (error) {
    if (error instanceof UploadError && error.retryable) {
      await new Promise((r) => setTimeout(r, 1500));
      await uploadOne(file, guestName);
      return;
    }
    throw error;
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
    const room = MAX_PHOTOS - photosRef.current.length;
    if (files.length > room) {
      showToast(`한 번에 최대 ${MAX_PHOTOS}장까지 올릴 수 있습니다.`);
    }
    const added = files.slice(0, Math.max(0, room)).map((file) => ({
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

  /** 대기/실패 상태의 사진만 한 장씩 순차 업로드한다(이미 올라간 사진은 다시 보내지 않는다). */
  async function runUpload() {
    const queue = photosRef.current.filter((p) => p.status !== "done");
    if (queue.length === 0) return;
    const name = guestName.trim();
    setStep("uploading");
    for (let i = 0; i < queue.length; i++) {
      const photo = queue[i];
      setProgress({ current: i + 1, total: queue.length });
      setStatus(photo.id, "uploading");
      try {
        await uploadWithRetry(photo.file, name);
        setStatus(photo.id, "done");
      } catch (error) {
        setStatus(photo.id, "error", error instanceof Error ? error.message : "업로드에 실패했어요.");
      }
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
              한 번에 최대 {MAX_PHOTOS}장 · {photos.length > 0 ? `${photos.length}장 선택됨` : "여러 장 선택할 수 있어요"}
            </p>

            {photos.length > 0 && (
              <div className="photo-preview-grid">
                {photos.map((p, i) => (
                  <div className="photo-thumb" key={p.id}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={p.url} alt={`선택한 사진 ${i + 1}`} />
                    <button
                      type="button"
                      className="photo-thumb-remove"
                      aria-label="사진 삭제"
                      onClick={() => removePhoto(p.id)}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}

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
            <div className="photo-preview-grid">
              {failed.map((p, i) => (
                <div className="photo-thumb is-error" key={p.id}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={p.url} alt={`실패한 사진 ${i + 1}`} />
                  <button
                    type="button"
                    className="photo-thumb-remove"
                    aria-label="이 사진 빼기"
                    onClick={() => removePhoto(p.id)}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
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
