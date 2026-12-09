import { json } from "./http/response.ts";
import type { Route } from "./http/router.ts";
import { adminRoutes } from "./routes/admin.ts";
import { askRoutes } from "./routes/ask.ts";
import { exportRoutes } from "./routes/export.ts";
import { maintenanceRoutes } from "./routes/maintenance.ts";
import { reindexRoutes } from "./routes/reindex.ts";
import { articleRoutes } from "./routes/articles.ts";
import { articleWriteRoutes } from "./routes/articles-write.ts";
import { attachmentRoutes } from "./routes/attachments.ts";
import { capacityRoutes } from "./routes/capacity.ts";
import { attachmentFolderRoutes } from "./routes/attachment-folders.ts";
import { taxonomyRoutes } from "./routes/taxonomy.ts";
import { relatedRoutes } from "./routes/related.ts";
import { searchRoutes } from "./routes/search.ts";
import { authRoutes } from "./routes/auth.ts";

export const routes: readonly Route[] = [
  { method: "GET", path: "/api/health", handler: () => json({ status: "ok" }) },
  ...authRoutes,
  ...articleRoutes,
  ...articleWriteRoutes,
  ...taxonomyRoutes,
  ...attachmentRoutes,
  ...capacityRoutes,
  ...attachmentFolderRoutes,
  ...searchRoutes,
  ...relatedRoutes,
  ...askRoutes,
  ...adminRoutes,
  ...reindexRoutes,
  ...maintenanceRoutes,
  ...exportRoutes,
];
