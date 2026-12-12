// 서버 전용 — app/api/**/route.ts에서만 import한다. 절대 "use client" 컴포넌트에서 import하지 않는다.
import { Readable } from "node:stream";
import { auth, drive, type drive_v3 } from "@googleapis/drive";

/**
 * 개인 Gmail 계정의 OAuth2 refresh token으로 서버에서 Drive에 업로드한다.
 * (개인 계정은 서비스 계정에 저장 용량이 없어 storageQuotaExceeded가 나므로 서비스 계정을 쓰지 않는다.)
 *
 * - 범위: https://www.googleapis.com/auth/drive.file
 *   → 이 앱(같은 OAuth 클라이언트)이 만든 폴더/파일에만 접근 가능. 업로드 폴더도 같은 토큰으로 생성한 것이어야 한다.
 * - 아래 환경변수는 서버에서만 읽는다. NEXT_PUBLIC_ 접두사를 붙이지 않는다.
 */
const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN;
export const DRIVE_FOLDER_ID = process.env.GOOGLE_DRIVE_FOLDER_ID;

/** 값은 절대 출력하지 않고, 어떤 이름의 변수가 비었는지만 알려준다. */
export function missingDriveEnv(): string[] {
  const missing: string[] = [];
  if (!CLIENT_ID) missing.push("GOOGLE_CLIENT_ID");
  if (!CLIENT_SECRET) missing.push("GOOGLE_CLIENT_SECRET");
  if (!REFRESH_TOKEN) missing.push("GOOGLE_REFRESH_TOKEN");
  if (!DRIVE_FOLDER_ID) missing.push("GOOGLE_DRIVE_FOLDER_ID");
  return missing;
}

let oauth2: InstanceType<typeof auth.OAuth2> | null = null;
let client: drive_v3.Drive | null = null;

function getOAuth2() {
  if (oauth2) return oauth2;
  oauth2 = new auth.OAuth2(CLIENT_ID, CLIENT_SECRET);
  oauth2.setCredentials({ refresh_token: REFRESH_TOKEN });
  // access token은 OAuth2 클라이언트가 만료 시 refresh token으로 자동 갱신·캐시한다.
  return oauth2;
}

function getDrive(): drive_v3.Drive {
  if (client) return client;
  client = drive({ version: "v3", auth: getOAuth2() });
  return client;
}

/**
 * 원본 직접 업로드용 resumable 세션을 만든다.
 * 반환되는 세션 URL로는 이 파일 한 개만 올릴 수 있고(약 1주일 유효), 토큰은 포함되지 않는다.
 * origin을 함께 보내야 Google이 해당 origin의 브라우저 PUT에 CORS 헤더를 붙여준다.
 */
export async function createResumableSession(params: {
  name: string;
  mimeType: string;
  size: number;
  origin: string;
}): Promise<string> {
  const { token } = await getOAuth2().getAccessToken();
  const res = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": params.mimeType,
        "X-Upload-Content-Length": String(params.size),
        Origin: params.origin,
      },
      body: JSON.stringify({ name: params.name, parents: [DRIVE_FOLDER_ID] }),
    }
  );
  const location = res.headers.get("location");
  if (!res.ok || !location) {
    // describeDriveError가 그대로 해석할 수 있는 형태로 던진다(토큰은 포함하지 않는다).
    const data = await res.json().catch(() => ({}));
    throw Object.assign(new Error(`resumable session failed (${res.status})`), {
      response: { status: res.status, data },
    });
  }
  return location;
}

/**
 * 모든 하객의 업로드가 한 계정으로 몰리므로, 식 직후 동시에 많이 올리면 Drive 쓰기 속도 제한
 * (429 / rateLimitExceeded)에 걸릴 수 있다. 그 경우에만 1s → 2s → 4s(+지터) 기다렸다가 다시 시도한다.
 */
export async function withRateLimitBackoff<T>(fn: () => Promise<T>, tag: string): Promise<T> {
  const delays = [1000, 2000, 4000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (describeDriveError(error).kind !== "rate_limit" || attempt >= delays.length) throw error;
      console.warn(`[${tag}:rate_limit] retry ${attempt + 1}/${delays.length}`);
      await new Promise((r) => setTimeout(r, delays[attempt] + Math.random() * 500));
    }
  }
}

/** Drive 오류를 kind별로 서버 로그에 남긴다(민감 정보 없이). */
export function logDriveError(tag: string, error: unknown) {
  const info = describeDriveError(error);
  if (info.kind === "invalid_grant") {
    console.error(
      `[${tag}:auth] invalid_grant — GOOGLE_REFRESH_TOKEN이 만료되었거나 취소되었습니다. ` +
        "OAuth Playground에서 refresh token을 다시 발급해 환경변수를 교체하고 재배포하세요.",
      { status: info.status, message: info.message }
    );
  } else if (info.kind === "folder_not_found") {
    console.error(
      `[${tag}:drive] 폴더를 찾을 수 없습니다(404). GOOGLE_DRIVE_FOLDER_ID가 맞는지, ` +
        "drive.file 범위에서 같은 OAuth 클라이언트로 만든 폴더인지 확인하세요.",
      info
    );
  } else if (info.kind === "quota") {
    console.error(`[${tag}:drive:quota] 드라이브 저장 공간이 가득 찼습니다.`, info);
  } else {
    console.error(`[${tag}:drive:${info.kind}]`, info);
  }
  return info;
}

export async function uploadToDrive(params: {
  name: string;
  mimeType: string;
  data: Buffer;
}): Promise<{ id: string }> {
  const res = await getDrive().files.create({
    requestBody: { name: params.name, parents: [DRIVE_FOLDER_ID as string] },
    media: { mimeType: params.mimeType, body: Readable.from(params.data) },
    fields: "id",
  });
  if (!res.data.id) throw new Error("Drive files.create returned no id");
  return { id: res.data.id };
}

export type DriveErrorInfo = {
  kind: "invalid_grant" | "auth" | "folder_not_found" | "quota" | "rate_limit" | "other";
  status?: number;
  reason?: string;
  message?: string;
};

/**
 * Google API 오류를 로그용으로 요약한다.
 * GaxiosError 객체 전체(config.data / headers)에는 client_secret, refresh_token, access token이
 * 들어 있으므로 절대 그대로 console에 넘기지 않고, 여기서 뽑은 안전한 필드만 남긴다.
 */
export function describeDriveError(error: unknown): DriveErrorInfo {
  const e = (error ?? {}) as {
    message?: unknown;
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown; data?: unknown };
  };
  const status =
    typeof e.response?.status === "number"
      ? e.response.status
      : typeof e.status === "number"
        ? e.status
        : undefined;

  const data = (e.response?.data ?? {}) as {
    error?: unknown;
    error_description?: unknown;
  };
  // 토큰 엔드포인트 오류: { error: "invalid_grant", error_description: "..." }
  // Drive API 오류: { error: { code, message, errors: [{ reason }] } }
  const tokenError = typeof data.error === "string" ? data.error : undefined;
  const apiError =
    data.error && typeof data.error === "object"
      ? (data.error as { message?: unknown; errors?: { reason?: unknown }[] })
      : undefined;
  const reason =
    tokenError ??
    (typeof apiError?.errors?.[0]?.reason === "string" ? apiError.errors[0].reason : undefined);
  const message =
    typeof data.error_description === "string"
      ? data.error_description
      : typeof apiError?.message === "string"
        ? apiError.message
        : typeof e.message === "string"
          ? e.message
          : undefined;

  let kind: DriveErrorInfo["kind"] = "other";
  if (reason === "invalid_grant" || (typeof e.message === "string" && e.message.includes("invalid_grant"))) {
    kind = "invalid_grant";
  } else if (reason === "invalid_client" || reason === "unauthorized_client" || status === 401) {
    kind = "auth";
  } else if (status === 404) {
    kind = "folder_not_found";
  } else if (reason === "storageQuotaExceeded" || reason === "quotaExceeded") {
    kind = "quota";
  } else if (status === 429 || reason === "rateLimitExceeded" || reason === "userRateLimitExceeded") {
    kind = "rate_limit";
  }
  return { kind, status, reason, message };
}
