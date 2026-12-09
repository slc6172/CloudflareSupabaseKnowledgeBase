// 已驗證的工作階段。accessToken 只存在於伺服器端(用來呼叫 Supabase 登出),絕不序列化給前端。
export type SessionMode = "default" | "short";
export interface Session {
  userId: string;
  /** access token 的到期時間(epoch 秒) */
  expiresAt: number;
  mode: SessionMode;
  accessToken: string;
}
