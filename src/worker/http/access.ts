import type { Route } from "./router.ts";

// 存取等級:public 任何人;owner 必須是已登入的擁有者(app 在進入 handler 之前強制,未登入回 401)。
export type Access = "public" | "owner";
export type AccessList = Readonly<Record<string, Access>>;

export const routeKey = (route: Pick<Route, "method" | "path">) => `${route.method} ${route.path}`;

// fail closed:每條路由都必須在存取清單明確登記,清單也不得留有已不存在的路由。
// 組裝(createApp)時執行,所以忘了登記的路由根本無法上線,不是等到執行期才發現。
export function assertRoutesRegistered(routes: readonly Route[], accessList: AccessList): void {
  const registered = new Set(Object.keys(accessList));
  const actual = new Set(routes.map(routeKey));

  const missing = [...actual].filter((key) => !registered.has(key));
  const stale = [...registered].filter((key) => !actual.has(key));

  if (missing.length > 0) {
    throw new Error(`路由未登記於存取清單:${missing.join(", ")}`);
  }
  if (stale.length > 0) {
    throw new Error(`存取清單含不存在的路由:${stale.join(", ")}`);
  }
}
