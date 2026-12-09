// 唯一對 Supabase Auth 發請求的模組。
// - 底層 fetch 以參數注入(測試用假實作;正式環境傳入全域 fetch)。
// - 不信任上游:回應形狀不對一律視為上游錯誤;對外只回「類別」,絕不帶上游訊息(可能夾帶帳號、金鑰或內部細節)。
// - 帳密只放 JSON 主體,不進網址(網址會出現在各種日誌)。
export interface AuthSession {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

// invalid_credentials:上游拒絕這個憑證(密碼錯誤、refresh token 已用過、access token 已失效)。
export type AuthFailure = "invalid_credentials" | "upstream_error" | "network_error";
export type AuthResult = { ok: true; session: AuthSession } | { ok: false; reason: AuthFailure };

export type SignOutScope = "local" | "global" | "others";

export interface SupabaseClient {
  signInWithPassword(email: string, password: string): Promise<AuthResult>;
  refreshSession(refreshToken: string): Promise<AuthResult>;
  signOut(accessToken: string, scope: SignOutScope): Promise<{ ok: true } | { ok: false; reason: AuthFailure }>;
}

export function createSupabaseClient(options: {
  url: string;
  publishableKey: string;
  fetch: typeof fetch;
}): SupabaseClient {
  const authUrl = (path: string) => new URL(`/auth/v1/${path}`, options.url).toString();

  async function tokenRequest(grantType: string, body: Record<string, string>): Promise<AuthResult> {
    let response: Response;
    try {
      response = await options.fetch(authUrl(`token?grant_type=${grantType}`), {
        method: "POST",
        headers: { apikey: options.publishableKey, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      return { ok: false, reason: "network_error" };
    }
    // GoTrue 對錯誤的帳密 / refresh token 回 400(格式不合回 422)。401 / 403 是閘道拒絕「我們的金鑰」(設定問題),
    // 不是使用者的錯,必須算上游錯誤:否則錯誤的金鑰會被顯示成「密碼錯誤」,刷新時還會把使用者無端登出。
    if (response.status === 400 || response.status === 422) {
      return { ok: false, reason: "invalid_credentials" };
    }
    if (!response.ok) return { ok: false, reason: "upstream_error" };

    const data: unknown = await response.json().catch(() => null);
    if (
      typeof data !== "object" || data === null ||
      typeof (data as Record<string, unknown>).access_token !== "string" ||
      typeof (data as Record<string, unknown>).refresh_token !== "string" ||
      typeof (data as Record<string, unknown>).expires_in !== "number"
    ) {
      return { ok: false, reason: "upstream_error" };
    }
    const d = data as { access_token: string; refresh_token: string; expires_in: number };
    return { ok: true, session: { accessToken: d.access_token, refreshToken: d.refresh_token, expiresIn: d.expires_in } };
  }

  return {
    signInWithPassword: (email, password) => tokenRequest("password", { email, password }),
    refreshSession: (refreshToken) => tokenRequest("refresh_token", { refresh_token: refreshToken }),
    async signOut(accessToken, scope) {
      try {
        const response = await options.fetch(authUrl(`logout?scope=${scope}`), {
          method: "POST",
          headers: { apikey: options.publishableKey, authorization: `Bearer ${accessToken}` },
        });
        if (response.ok) return { ok: true };
        return { ok: false, reason: response.status === 401 || response.status === 403 ? "invalid_credentials" : "upstream_error" };
      } catch {
        return { ok: false, reason: "network_error" };
      }
    },
  };
}
