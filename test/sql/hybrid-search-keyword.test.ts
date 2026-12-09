import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_USER_ID, OWNER_ID, asRole, createTestDatabase, describeSql, seedBasic, type TestDb } from "./helpers.ts";

// 關鍵字那一路:原本只用 pg_trgm 的 similarity(整篇文章, 查詢) >= 0.3。
// 長文章裡的一句短語,相似度只有 0.0x(整篇的三元組集合很大,查詢只佔一小部分),所以**文章裡明明有這幾個字卻搜不到**;
// 而且 pg_trgm 以「字」為單位切三元組,中文沒有空白,2 個字的查詢甚至幾乎不可能命中。
// 修正:子字串(ILIKE,每個詞都要出現)為主、相似度只當「容錯」的後備。這份測試用 p_embedding = NULL(只做關鍵字),不碰 AI。
type Row = Record<string, unknown>;
type Who = "anon" | "owner";

// 約 2,000 字的填充文章(確定性的偽隨機,字的組合變化大,像真實長文;不是「同一句重複」——重複會讓三元組集合很小,相似度被拉高,就測不到真實情況)。
// 字庫刻意不含測試查詢用的字(角 色 固 定 安 排 於 畫 面 側 魔 法 冷 卻 時 間 連 擊 獨 獸 戰 鬥),所以填充本身絕不會讓查詢意外命中。
const QUERY_CHARS = Array.from("角色固定安排於畫面側魔法冷卻時間連擊獨獸戰鬥");
const POOL = Array.from("的一是不了人我在有他這中大來上國個到說們為子和你地出道也年得就那要下以生會自著去之過家學對可她裡後小麼心多天而能好都然沒日起還發成事只作當想看文無開手十用主行又如前所本見經頭公同三已老從動兩長知民樣現分將外但身些與高意進把法此實回二理美點月其種聲全工己話兒者向情部正名問力機給等幾很業最新什打便位因重被走電四第門相次東政海口使教西再平真聽世氣信北少關並內加化由代軍產入先山五太水萬市眼體別處總才場師書比住員九笑性通目華報立馬張活難神數件安表原車白應路期叫死常提感金何更反合放做系").filter((ch) => !QUERY_CHARS.includes(ch));
const filler = (seed: number, length = 2000): string => {
  let x = seed;
  let out = "";
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    out += POOL[x % POOL.length];
  }
  return out;
};
const FILLER = filler(7);

describeSql("hybrid_search_articles:關鍵字(子字串為主,相似度為容錯)", () => {
  let db: TestDb;
  const ids: Record<string, string> = {};

  // 排名相同時資料庫以 id 決勝負。下面的排序測試**刻意讓「應該排前面」的文章 id 比較大**:
  // 如果加分機制(標題 / 出現次數 / 子字串優先於相似度)被拿掉,決勝負會把另一篇排前面,測試就會變紅——
  // 不會因為隨機 UUID 碰巧有利而「假綠」。
  const BIG = "ffffffff-ffff-4fff-8fff-ffffffffff";
  const SMALL = "00000000-0000-4000-8000-0000000000";
  const insert = async (key: string, title: string, content: string, status: "published" | "draft" = "published", fixedId: string | null = null) => {
    ids[key] = (await db.client.query("insert into articles (id, title, content_md, status) values (coalesce($4::uuid, gen_random_uuid()), $1,$2,$3) returning id", [title, content, status, fixedId])).rows[0].id as string;
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedBasic(db.client);
    await db.client.query("delete from articles");
    // 長文章:短語藏在中間,標題完全不含
    await insert("long", "設計筆記", `${FILLER}\n\n角色固定安排於畫面一側,避免遮住主要內容。\n\n${FILLER}`);
    // 標題命中(內文只有短短一句;id 刻意最小)vs. 內文命中 5 次(id 最大):標題加分必須壓過出現次數
    await insert("title", "角色設計指南", "概要", "published", `${SMALL}01`);
    await insert("fivex", "雜記丙", `${FILLER} 角色 ${FILLER} 角色 ${FILLER} 角色 ${FILLER} 角色 ${FILLER} 角色 ${FILLER}`, "published", `${BIG}01`);
    // 內文命中多次 vs. 一次(次數多的 id 刻意比較大)
    await insert("many", "雜記甲", `${FILLER} 魔法 ${FILLER} 魔法 ${FILLER} 魔法 ${FILLER}`, "published", `${BIG}02`);
    await insert("once", "雜記乙", `${FILLER} 魔法 ${FILLER}`, "published", `${SMALL}02`);
    // 多個詞:兩個詞都在、只有一個在
    await insert("both", "戰鬥系統", `${FILLER} 冷卻時間 ${FILLER} 連擊 ${FILLER}`);
    await insert("one", "戰鬥備忘", `${FILLER} 冷卻時間 ${FILLER}`);
    // 元字元
    await insert("percent", "折扣", "全館 100% 折扣,限時三天");
    await insert("thousand", "數量", "庫存 1000 件");
    await insert("underscore", "命名", "請使用 snake_case 命名");
    await insert("noscore", "命名二", "請使用 snakeXcase 命名");
    await insert("backslash", "路徑", "安裝在 C:\\tools\\kb 底下");
    // 英文與大小寫
    await insert("en", "PostgreSQL Tuning", "Notes about postgres indexing and vacuum.");
    // 英文容錯對照組:查詢 POSTGRES 不是它的子字串(只有 postgre),只能靠相似度命中;id 刻意最大
    await insert("pgtypo", "postgre guide", "postgre guide ".repeat(8), "published", `${BIG}04`);
    // 只有相似度能命中(查詢有錯字,不是任何文章的子字串)。內容重複 30 次:出現次數多,所以「如果相似度命中被錯當成子字串命中」就會因為次數加分而排到前面
    await insert("typo", "kubernetes deployment guide", "kubernetes deployment guide ".repeat(30), "published", `${BIG}03`);
    // 草稿
    await insert("draft", "草稿", `${FILLER} 獨角獸 ${FILLER}`, "draft");
  });
  afterAll(async () => db?.drop());

  async function search(who: Who, query: string, minSim = 0.3): Promise<Row[]> {
    let rows: Row[] = [];
    await asRole(db.client, who === "anon" ? "anon" : "authenticated", who === "anon" ? null : { sub: OWNER_ID }, async (q) => {
      rows = (await (q as unknown as (s: string, p: unknown[]) => Promise<{ rows: Row[] }>)(
        "select * from public.hybrid_search_articles(p_query => $1, p_embedding => null, p_max_distance => 0.35, p_min_similarity => $2, p_match_count => 30)",
        [query, minSim],
      )).rows;
    });
    return rows;
  }
  const titles = (rows: Row[]) => rows.map((r) => r.title as string);

  it("前提:填充文章不含任何查詢用的字(否則「找得到」可能只是填充碰巧含有)", () => {
    for (const ch of QUERY_CHARS) expect(POOL.includes(ch), ch).toBe(false);
    expect(POOL.length).toBeGreaterThan(200); // 字庫夠大,填充才有變化
    expect(FILLER.length).toBe(2000);
  });

  it("長文章裡的短語:整篇相似度很低(證明這個情境真的是舊邏輯的盲點),但關鍵字搜尋要找得到——11 字 / 4 字 / 2 字的查詢都是", async () => {
    const { rows } = await db.client.query("select extensions.similarity(title || ' ' || content_md, '角色固定安排於畫面一側') as s from articles where id = $1", [ids.long]);
    expect(Number(rows[0]!.s)).toBeLessThan(0.1); // 前提:舊的門檻 0.3 絕對過不了
    for (const query of ["角色固定安排於畫面一側", "安排於畫", "畫面"]) {
      expect(titles(await search("anon", query)), query).toContain("設計筆記");
    }
  });

  it("標題命中的排在只有內文命中的前面", async () => {
    const result = titles(await search("anon", "角色"));
    expect(result.slice(0, 3)).toEqual(["角色設計指南", "雜記丙", "設計筆記"]); // 標題命中 > 內文 5 次 > 內文 1 次
  });

  it("同樣只有內文命中:出現次數多的排前面", async () => {
    const result = titles(await search("anon", "魔法"));
    expect(result).toEqual(["雜記甲", "雜記乙"]);
  });

  it("多個詞(以空白分隔)每一個都要出現,但不必相鄰;缺一個就不算", async () => {
    const result = titles(await search("anon", "冷卻時間 連擊"));
    expect(result).toEqual(["戰鬥系統"]);
    expect(titles(await search("anon", "冷卻時間"))).toEqual(expect.arrayContaining(["戰鬥系統", "戰鬥備忘"]));
  });

  it("前後 / 中間多餘的空白不影響;只有第 8 個詞之前的詞被要求(之後的忽略,避免超長查詢拖慢)", async () => {
    expect(titles(await search("anon", "   冷卻時間    連擊   "))).toEqual(["戰鬥系統"]);
    const nine = "冷卻時間 連擊 戰鬥 戰鬥 戰鬥 戰鬥 戰鬥 戰鬥 這個詞根本不存在於任何文章";
    expect(titles(await search("anon", nine, 1))).toEqual(["戰鬥系統"]); // 第 9 個詞被忽略
  });

  it("LIKE 的元字元一律當成字面:% 與 _ 與 \\ 不是萬用字元", async () => {
    expect(titles(await search("anon", "100%", 1))).toEqual(["折扣"]); // 不會因為 % 變成萬用字元而命中 1000
    expect(titles(await search("anon", "snake_case", 1))).toEqual(["命名"]); // 不會把 _ 當成任一字元而命中 snakeXcase
    expect(titles(await search("anon", "C:\\tools", 1))).toEqual(["路徑"]);
    expect(titles(await search("anon", "%", 1))).toEqual(["折扣"]); // 只有真的含 % 字元的
  });

  it("大小寫不同的子字串命中仍是「子字串命中」:排在只靠相似度命中的前面(不是被當成容錯命中而排序混亂)", async () => {
    const { rows } = await db.client.query("select extensions.similarity(title || ' ' || content_md, 'POSTGRES') as s, title from articles where title in ('PostgreSQL Tuning', 'postgre guide') order by title");
    const sim = Object.fromEntries(rows.map((r) => [r.title as string, Number(r.s)]));
    expect(sim["postgre guide"]!).toBeGreaterThanOrEqual(0.3); // 前提:容錯命中成立
    expect(sim["postgre guide"]!).toBeGreaterThan(sim["PostgreSQL Tuning"]!); // 前提:如果被當成容錯命中,它的分數會比較低 → 排在後面
    const result = titles(await search("anon", "POSTGRES"));
    expect(result.indexOf("PostgreSQL Tuning")).toBeGreaterThanOrEqual(0);
    expect(result.indexOf("postgre guide")).toBeGreaterThan(result.indexOf("PostgreSQL Tuning"));
  });

  it("英文不分大小寫", async () => {
    expect(titles(await search("anon", "POSTGRES", 1))).toEqual(["PostgreSQL Tuning"]);
    expect(titles(await search("anon", "postgresql", 1))).toEqual(["PostgreSQL Tuning"]);
  });

  it("相似度仍是容錯的後備:查詢有錯字(不是任何文章的子字串)時,短文章仍可由相似度命中,而且排在子字串命中之後", async () => {
    const typo = await search("anon", "kubernets deployment");
    expect(titles(typo)).toContain("kubernetes deployment guide");
    // 與一個子字串命中的文章同時出現時,子字串命中排前面
    await insert("sub", "雜項", "這裡有 kubernets deployment 的拼錯寫法", "published", `${SMALL}03`);
    const both = titles(await search("anon", "kubernets deployment"));
    expect(both.indexOf("雜項")).toBeLessThan(both.indexOf("kubernetes deployment guide"));
  });

  it("p_min_similarity = 1(關掉容錯):錯字查詢找不到;子字串查詢不受影響", async () => {
    expect(titles(await search("anon", "kubernets deploymnt", 1))).toEqual([]);
    expect(titles(await search("anon", "角色固定", 1))).toContain("設計筆記");
  });

  it("可見性不變:草稿對匿名不可見(即使子字串完全相符),擁有者看得到", async () => {
    expect(titles(await search("anon", "獨角獸"))).toEqual([]);
    expect(titles(await search("owner", "獨角獸"))).toEqual(["草稿"]);
  });

  it("沒有任何命中 → 空陣列(不是錯誤)", async () => {
    expect(await search("anon", "完全不存在的詞彙組合zzzqqq")).toEqual([]);
  });

  it("非擁有者的登入者與匿名相同:看不到草稿", async () => {
    let rows: Row[] = [];
    await asRole(db.client, "authenticated", { sub: OTHER_USER_ID }, async (q) => {
      rows = (await (q as unknown as (s: string, p: unknown[]) => Promise<{ rows: Row[] }>)("select * from public.hybrid_search_articles('獨角獸', null, 0.35, 0.3)", [])).rows;
    });
    expect(rows).toEqual([]);
  });
});
