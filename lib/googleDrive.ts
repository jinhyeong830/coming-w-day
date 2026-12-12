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

let client: drive_v3.Drive | null = null;

function getDrive(): drive_v3.Drive {
  if (client) return client;
  const oauth2 = new auth.OAuth2(CLIENT_ID, CLIENT_SECRET);
  oauth2.setCredentials({ refresh_token: REFRESH_TOKEN });
  // access token은 OAuth2 클라이언트가 만료 시 refresh token으로 자동 갱신한다.
  client = drive({ version: "v3", auth: oauth2 });
  return client;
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
