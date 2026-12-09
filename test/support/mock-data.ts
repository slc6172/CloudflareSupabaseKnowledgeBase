// 假 Supabase 的種子資料(e2e 用):分類(含子分類)、標籤、兩篇已發布文章、一篇草稿。
export const SEED = {
  cat: { programming: "c0000000-0000-4000-8000-000000000001", frontend: "c0000000-0000-4000-8000-000000000002" },
  tag: { react: "a0000000-0000-4000-8000-000000000001", vue: "a0000000-0000-4000-8000-000000000002", secret: "a0000000-0000-4000-8000-000000000003" },
  article: { one: "d0000000-0000-4000-8000-000000000001", two: "d0000000-0000-4000-8000-000000000002", draft: "d0000000-0000-4000-8000-000000000003" },
} as const;

export interface SeedArticle {
  id: string;
  title: string;
  content_md: string;
  status: "draft" | "published";
  category_id: string | null;
  tag_ids: string[];
  created_at: string;
  updated_at: string;
}

export const CATEGORIES = [
  { id: SEED.cat.programming, name: "Programming", parent_id: null },
  { id: SEED.cat.frontend, name: "Frontend", parent_id: SEED.cat.programming },
];
export const TAGS = [
  { id: SEED.tag.react, name: "react" },
  { id: SEED.tag.vue, name: "vue" },
  { id: SEED.tag.secret, name: "secret-topic" },
];
export const ARTICLES: SeedArticle[] = [
  {
    id: SEED.article.one,
    title: "已發布文章一",
    content_md:
      "# 大標題\n\n內容 **粗體** 與 [安全連結](https://example.com)\n\n![外部圖片](https://evil.example/x.png)\n\n<script>window.__pwned = 1</script>\n\n<p onclick=\"window.__pwned = 2\">段落</p>\n",
    status: "published",
    category_id: SEED.cat.frontend,
    tag_ids: [SEED.tag.react, SEED.tag.vue],
    created_at: "2026-10-01T00:00:00+00:00",
    updated_at: "2026-10-01T00:00:00+00:00",
  },
  {
    id: SEED.article.two,
    title: "已發布文章二",
    content_md: "第二篇的內容",
    status: "published",
    category_id: null,
    tag_ids: [SEED.tag.react],
    created_at: "2026-10-02T00:00:00+00:00",
    updated_at: "2026-10-02T00:00:00+00:00",
  },
  {
    id: SEED.article.draft,
    title: "草稿文章",
    content_md: "只有擁有者看得到的草稿",
    status: "draft",
    category_id: SEED.cat.frontend,
    tag_ids: [SEED.tag.secret],
    created_at: "2026-10-03T00:00:00+00:00",
    updated_at: "2026-10-03T00:00:00+00:00",
  },
];
