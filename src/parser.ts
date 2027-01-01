import type { BreezeApi, BreezeSelection, FilterOption } from "breeze-plugin-kit";
import { createComicItem, toStringMap } from "./common";

const load = BreezeHtml.load;

export function normalizeUrl(input: string, baseUrl: string) {
  const raw = String(input ?? "").trim();
  if (!raw) {
    return "";
  }
  if (raw.startsWith("//")) {
    return `https:${raw}`;
  }
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return "";
  }
}

export function parsePageNumberFromHref(href: string) {
  const value = String(href ?? "").trim();
  const match = value.match(/[?&]p=(\d+)/i);
  return Number(match?.[1] ?? 0) || 0;
}

export function parseSearchMaxPage(html: string) {
  const $ = load(html);
  const pageValues = $(".paginator a")
    .toArray()
    .map((a) => parsePageNumberFromHref(String($(a).attr("href") ?? "")))
    .filter((value) => value > 0);
  return Math.max(...pageValues, 1);
}

const FN_OFFSET_BASIS = 2166136261;
const FN_PRIME = 16777619;
const ENC_KEY_SALT = "|rM9#kL2$vP7!qX4";
const ENC_SIG_SALT = "|wN5@cG8^tB3&zH6";

function fnv32(input: string): number {
  let hash = FN_OFFSET_BASIS;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, FN_PRIME);
  }
  return hash >>> 0;
}

function normalizeReaderHost(sourceUrl: string): string {
  const raw = String(sourceUrl ?? "").trim();
  if (!raw) {
    return "";
  }
  try {
    const hostname = new URL(raw).hostname;
    return hostname
      .toLowerCase()
      .replace(/:\d+$/, "")
      .replace(/\.+$/, "")
      .replace(/^www\./, "");
  } catch {
    return "";
  }
}

function decodeBase64Bytes(input: string): Uint8Array {
  const cleaned = String(input ?? "")
    .replace(/\s+/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const output: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === "=") {
      break;
    }
    const val = alphabet.indexOf(ch);
    if (val === -1) {
      continue;
    }
    buffer = (buffer << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output.push((buffer >>> bits) & 0xff);
    }
  }
  return new Uint8Array(output);
}

function decodeUtf8Bytes(bytes: Uint8Array): string {
  let result = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      result += String.fromCharCode(b0);
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < bytes.length) {
      const cp = ((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f);
      result += String.fromCharCode(cp);
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < bytes.length) {
      const cp = ((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      result += String.fromCharCode(cp);
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < bytes.length) {
      const cp =
        ((b0 & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      result += String.fromCodePoint(cp);
      i += 4;
    } else {
      result += String.fromCharCode(b0);
      i += 1;
    }
  }
  return result;
}

function decryptEncryptedPageUrls(
  baseCount: number,
  pEnc: unknown[],
  hMap: unknown[],
  hSig: string,
  sourceUrl: string,
): string[] {
  const curHost = normalizeReaderHost(sourceUrl);
  if (!curHost) {
    throw new Error("无法获取当前阅读页域名，无法解密后续图片");
  }
  const curSig = fnv32(`${curHost}${ENC_SIG_SALT}`).toString(16).padStart(8, "0");
  if (hSig && curSig !== hSig.toLowerCase()) {
    throw new Error("图片域名签名校验失败，请切换线路或重新初始化域名");
  }

  const k1 = fnv32(`${curHost}${ENC_KEY_SALT}`);
  const decrypted: string[] = [];

  for (let j = 0; j < pEnc.length; j += 1) {
    const entry = pEnc[j];
    if (!Array.isArray(entry) || entry.length < 2) {
      continue;
    }
    const hIdx = Number(entry[0]);
    const b64 = String(entry[1] ?? "");
    const bytes = decodeBase64Bytes(b64);
    const idx = baseCount + j;
    let x = (k1 ^ Math.imul(idx | 0, 2654435761)) >>> 0;
    if (x === 0) {
      x = 0x9e3779b9;
    }
    const out = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      out[i] = bytes[i] ^ (x & 0xff);
    }
    const relPath = decodeUtf8Bytes(out).trim();
    if (!relPath) {
      continue;
    }
    const host = String(hMap[hIdx] ?? "")
      .trim()
      .replace(/\/+$/, "");
    const fullUrl =
      relPath.startsWith("http://") || relPath.startsWith("https://")
        ? relPath
        : relPath.startsWith("//")
          ? `https:${relPath}`
          : host
            ? `${host}${relPath.startsWith("/") ? relPath : `/${relPath}`}`
            : relPath;
    if (fullUrl) {
      decrypted.push(fullUrl);
    }
  }

  return decrypted;
}

export function parsePhotoItemPageUrls(html: string, sourceUrl = ""): string[] {
  const prefix = "mReader.initData(";
  const startIdx = html.indexOf(prefix);
  if (startIdx === -1) {
    throw new Error("无法解析图片列表数据");
  }
  const jsonStart = html.indexOf("{", startIdx);
  if (jsonStart === -1) {
    throw new Error("无法定位JSON起始位置");
  }
  let depth = 0;
  let jsonEnd = jsonStart;
  for (let i = jsonStart; i < html.length; i += 1) {
    if (html[i] === "{") {
      depth += 1;
    } else if (html[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        jsonEnd = i + 1;
        break;
      }
    }
  }
  let jsonStr = html.slice(jsonStart, jsonEnd);
  jsonStr = jsonStr.replace(/,\s*([\]}])/g, "$1");
  let data: {
    page_url?: string[];
    p_enc?: unknown[];
    h_map?: unknown[];
    h_sig?: string;
  };
  try {
    data = JSON.parse(jsonStr);
  } catch {
    throw new Error("图片列表JSON解析失败");
  }
  if (!Array.isArray(data.page_url) || data.page_url.length === 0) {
    throw new Error("图片列表为空");
  }
  if (Array.isArray(data.p_enc) && data.p_enc.length > 0) {
    const hMap = Array.isArray(data.h_map) ? data.h_map : [];
    const hSig = String(data.h_sig ?? "").trim();
    const extraUrls = decryptEncryptedPageUrls(
      data.page_url.length,
      data.p_enc,
      hMap,
      hSig,
      sourceUrl,
    );
    return [...data.page_url, ...extraUrls];
  }
  return data.page_url;
}

export type PhotoIndexPreviewItem = {
  id: string;
  name: string;
  thumbnailUrl: string;
  viewUrl: string;
};

export function parsePhotoIndexPreviewItems(
  html: string,
  baseUrl: string,
  comicId: string,
  page: number,
): PhotoIndexPreviewItem[] {
  const $ = load(html);
  return $(".gallary_wrap .gallary_item")
    .toArray()
    .map((node, index) => {
      const item = $(node);
      const viewHref = String(item.find(".pic_box a").first().attr("href") ?? "").trim();
      const viewUrl = normalizeUrl(viewHref, baseUrl);
      const viewId = viewHref.match(/photos-view-id-(\d+)/i)?.[1] ?? "";
      const image = item.find("img").first();
      const thumbnailUrl = getImageUrlFromNode(image, baseUrl);
      const name =
        item.find(".name").first().text().replace(/\s+/g, " ").trim() ||
        String(index + 1).padStart(4, "0");

      if (!thumbnailUrl) {
        return null;
      }

      return {
        id: viewId || `${comicId}-preview-${page}-${index + 1}`,
        name,
        thumbnailUrl,
        viewUrl,
      };
    })
    .filter((item): item is PhotoIndexPreviewItem => item !== null);
}

export function buildSeriesIndexUrl(baseUrl: string, comicId: string, page: number) {
  const path =
    page <= 1
      ? `/photos-index-aid-${comicId}.html`
      : `/photos-index-aid-${comicId}-page-${page}.html`;
  return normalizeUrl(path, baseUrl);
}

export type SeriesIndexPagination = {
  maxPage: number;
  totalChapters: number;
};

export function parseSeriesIndexPagination(
  html: string,
  currentPage: number,
): SeriesIndexPagination {
  const $ = load(html);
  // 单话索引页没有章节分页,只有图片分页(.paginator 指向 photos-index-page-N-aid-);
  // 无章节标记时直接返回 1,避免把图片分页误判为章节分页。
  if ($(".sr_count").length === 0 && $("[data-chid]").length === 0) {
    return { maxPage: 1, totalChapters: 0 };
  }
  // 章节分页固定为新格式 /photos-index-aid-{aid}-page-{n}.html。
  const pageValues = $(".paginator a")
    .toArray()
    .map((node) => String($(node).attr("href") ?? ""))
    .map((href) => href.match(/photos-index-aid-\d+-page-(\d+)\.html/i)?.[1] ?? "")
    .map((value) => Number(value) || 0)
    .filter((value) => value > 0);
  const maxPage = Math.max(currentPage, ...pageValues, 1);
  const countText = $(".sr_count").first().text().replace(/\s+/g, " ").trim();
  const totalChapters = Number(countText.match(/(\d+)\s*話/)?.[1] ?? 0) || 0;
  return { maxPage, totalChapters };
}

export function hasNextSeriesIndexPage(html: string, comicId: string, currentPage: number) {
  const $ = load(html);
  const nextPage = currentPage + 1;
  return $(".paginator a")
    .toArray()
    .some((node) =>
      String($(node).attr("href") ?? "").includes(
        `/photos-index-aid-${comicId}-page-${nextPage}.html`,
      ),
    );
}

export function parsePhotoIndexMaxPage(html: string, currentPage: number) {
  const $ = load(html);
  const pageValues = $("a")
    .toArray()
    .map((node) => String($(node).attr("href") ?? ""))
    .map((href) => href.match(/photos-index-page-(\d+)-aid-/i)?.[1] ?? "")
    .map((value) => Number(value) || 0)
    .filter((value) => value > 0);
  return Math.max(currentPage, ...pageValues, 1);
}

export function hasPhotoIndexNextPage(html: string, comicId: string, currentPage: number) {
  const $ = load(html);
  const nextPage = currentPage + 1;
  return $("a")
    .toArray()
    .some((node) => {
      const href = String($(node).attr("href") ?? "");
      return href.includes(`/photos-index-page-${nextPage}-aid-${comicId}.html`);
    });
}

export function parsePhotoIndexTotalCount(html: string) {
  const $ = load(html);
  const labelText = $(".uwconn label")
    .toArray()
    .map((item) => $(item).text().replace(/\s+/g, " ").trim())
    .join(" | ");
  return Number(labelText.match(/頁數[:：]\s*(\d+)\s*P?/u)?.[1] ?? 0) || 0;
}

function getImageUrlFromNode(
  imageNode: { attr: (name: string) => string | undefined },
  baseUrl: string,
) {
  const raw = [
    String(imageNode.attr("data-src") ?? "").trim(),
    String(imageNode.attr("data-original") ?? "").trim(),
    String(imageNode.attr("data-lazyload") ?? "").trim(),
    String(imageNode.attr("src") ?? "").trim(),
  ].find((item) => item.length > 0);

  return normalizeUrl(raw ?? "", baseUrl);
}

const RELEASE_BASE_URL = "https://wnacglink.com/";

function addReleaseUrl(urlSet: Set<string>, raw: unknown) {
  const href = String(raw ?? "").trim();
  if (!href) {
    return;
  }
  const absolute = normalizeUrl(href, RELEASE_BASE_URL);
  if (absolute.startsWith("http://") || absolute.startsWith("https://")) {
    urlSet.add(absolute.replace(/\/+$/, ""));
  }
}

/** 发布页 config.json / __INITIAL_CONFIG__ 的 sites 数组 → 漫画站地址列表。 */
export function parseReleaseConfigSites(value: unknown) {
  const config =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const sites = Array.isArray(config.sites) ? config.sites : [];
  const urlSet = new Set<string>();
  for (const site of sites) {
    if (site && typeof site === "object" && !Array.isArray(site)) {
      addReleaseUrl(urlSet, (site as Record<string, unknown>).url);
    }
  }
  return Array.from(urlSet);
}

export function parseLatestComicUrls(html: string) {
  const $ = load(html);
  const urlSet = new Set<string>();

  // 旧发布页：li 文本 + 链接。
  $("li").each((_, li) => {
    const liText = $(li).text();
    if (!liText.includes("紳士漫畫最新地址")) {
      return;
    }
    $(li)
      .find("a[href]")
      .each((__, a) => {
        addReleaseUrl(urlSet, $(a).attr("href"));
      });
  });

  // 新发布页（2026-12）：window.__INITIAL_CONFIG__ = { sites: [{ url }] }。
  // 注入配置是当周最新线路，命中后不再读页面里过期的 DEFAULT_CONFIG。
  const initialConfig = html.match(/__INITIAL_CONFIG__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
  let fromInlineConfig = false;
  if (initialConfig) {
    try {
      for (const url of parseReleaseConfigSites(JSON.parse(initialConfig[1]))) {
        addReleaseUrl(urlSet, url);
        fromInlineConfig = true;
      }
    } catch {
      // ignore malformed inline config
    }
  }

  // 静态部署兜底：DEFAULT_CONFIG 的 sites: [ { url: '...' } ]（JS 对象字面量）。
  const sitesBlock =
    !fromInlineConfig && html.match(/\bsites:\s*\[([\s\S]*?)\]\s*,\s*androidApp\b/);
  if (sitesBlock) {
    for (const match of sitesBlock[1].matchAll(/\burl:\s*['"]([^'"]+)['"]/g)) {
      addReleaseUrl(urlSet, match[1]);
    }
  }

  return Array.from(urlSet);
}

export type SeriesChapter = {
  id: string;
  slideUrl: string;
  name: string;
  order: number;
  aid: string;
  sid: string;
  pageCount: number;
};

export function parseSeriesChapters(html: string, baseUrl: string, comicId: string) {
  const $ = load(html);
  const chapters: SeriesChapter[] = [];
  const seen: Record<string, true> = {};
  const pushChapter = (aid: string, href: string, name: string) => {
    if (!aid || seen[aid]) {
      return;
    }
    const slideUrl = normalizeUrl(href, baseUrl);
    if (!slideUrl) {
      return;
    }
    const sid = href.match(/-sid-(\d+)/i)?.[1] ?? comicId;
    seen[aid] = true;
    chapters.push({
      id: aid,
      slideUrl,
      name: name || `第${chapters.length + 1}話`,
      order: chapters.length + 1,
      aid,
      sid,
      pageCount: Number(name.match(/(\d+)\s*P/i)?.[1] ?? 0) || 0,
    });
  };
  // 列表模式:章节锚点挂 data-chid,按容器作用域取,不依赖属性顺序。
  $(".sr_compact a")
    .toArray()
    .forEach((node) => {
      const $a = $(node);
      const aid = String($a.attr("data-chid") ?? "").trim();
      if (!aid) {
        return;
      }
      const href = String($a.attr("href") ?? "").trim();
      const title = String($a.attr("title") ?? "").trim();
      const name = $a.text().replace(/\s+/g, " ").trim();
      pushChapter(aid, href, title || name);
    });
  // 縮略圖模式:data-chid 挂在 li.gallary_item 上。
  $("li.gallary_item")
    .toArray()
    .forEach((node) => {
      const $li = $(node);
      const aid = String($li.attr("data-chid") ?? "").trim();
      if (!aid) {
        return;
      }
      let href = "";
      $li
        .find("a")
        .toArray()
        .forEach((anchor) => {
          if (href) {
            return;
          }
          const candidate = String($(anchor).attr("href") ?? "").trim();
          if (candidate.includes("photos-slide")) {
            href = candidate;
          }
        });
      const ep = $li.find(".sr_ep").first().text().replace(/\s+/g, " ").trim();
      const titleName = $li.find(".name").first().text().replace(/\s+/g, " ").trim();
      const infoCol = $li.find(".info_col").first().text().replace(/\s+/g, " ").trim();
      const name =
        ep && titleName && !titleName.startsWith(ep) ? `${ep} ${titleName}` : ep || titleName;
      const pageCount = infoCol.match(/(\d+)\s*P/i)?.[1] ?? "";
      pushChapter(
        aid,
        href,
        pageCount && !/(\d+)\s*P/i.test(name) ? `${name} ${pageCount}P` : name,
      );
    });
  // 服务端按展示偏好(正序/倒序)渲染,按 aid 升序归一化为时间正序。
  chapters.sort((a, b) => Number(a.aid) - Number(b.aid));
  chapters.forEach((chapter, index) => {
    chapter.order = index + 1;
  });
  return chapters;
}

export function hasLoginForm(html: string) {
  return load(html)("#login_form").length > 0;
}

export function isLoginRequiredPage(html: string) {
  return (
    hasLoginForm(html) ||
    html.includes("您沒有權限，需要登錄") ||
    html.includes("您没有权限，需要登录")
  );
}

const FAVORITE_TAB_SELECTORS = [".wn-fav-tabs a", ".fav_nav .nav_list a"];
const FAVORITE_CARD_SELECTORS = [".wn-fav-card", ".asTB"];

function pickFavoriteCards($: BreezeApi) {
  for (const selector of FAVORITE_CARD_SELECTORS) {
    const cards = $(selector).toArray();
    if (cards.length > 0) {
      return cards;
    }
  }
  return [];
}

function favoriteEntryIdOf($: BreezeApi, $card: BreezeSelection) {
  const onclick = String(
    $card.find('a[onclick*="users-fav_del-id-"]').first().attr("onclick") ?? "",
  );
  return onclick.match(/users-fav_del-id-(\d+)/)?.[1] ?? "";
}

export function parseFavoriteCategories(html: string, baseUrl: string) {
  const $ = load(html);
  const seen = new Set<string>();
  const categories: { id: string; name: string; url: string }[] = [];
  for (const selector of FAVORITE_TAB_SELECTORS) {
    for (const a of $(selector).toArray()) {
      const $a = $(a);
      const href = String($a.attr("href") ?? "").trim();
      const match = href.match(/\/users-users_fav(?:-c-(\d+))?\s*\.html/);
      if (!match) {
        continue;
      }
      const id = match[1] ?? "0";
      if (seen.has(id)) {
        continue;
      }
      const name = $a.text().trim() || String($a.attr("title") ?? "").trim();
      if (!name && id !== "0") {
        continue;
      }
      seen.add(id);
      categories.push({ id, name: name || "全部", url: normalizeUrl(href, baseUrl) });
    }
    if (categories.length > 0) {
      break;
    }
  }
  return categories;
}

export function parseFavoriteComics(html: string, baseUrl: string) {
  const $ = load(html);
  return pickFavoriteCards($)
    .map((el) => {
      const $el = $(el);
      const titleAnchor =
        $el.find(".wn-fav-title").first().length > 0
          ? $el.find(".wn-fav-title").first()
          : $el.find(".l_title a").first();
      const title = titleAnchor.text().trim() || String(titleAnchor.attr("title") ?? "").trim();
      const href = String(
        titleAnchor.attr("href") ?? $el.find(".wn-fav-cover").first().attr("href") ?? "",
      ).trim();
      const detailUrl = normalizeUrl(href, baseUrl);
      const comicId =
        String($el.attr("data-aid") ?? "").trim() ||
        detailUrl.split("aid-")[1]?.split(".html")[0]?.trim() ||
        "";
      if (!comicId) return null;

      const coverRaw = String(
        $el.find(".wn-fav-cover img").first().attr("src") ??
          $el.find(".asTBcell.thumb img").attr("src") ??
          "",
      ).trim();
      const coverUrl = normalizeUrl(coverRaw, baseUrl);
      const category =
        $el.find(".wn-fav-cat").first().text().trim() || $el.find(".l_catg a").text().trim();
      const detailText = $el.find(".l_detla").text().replace(/\s+/g, " ").trim();
      const favoriteEntryId = favoriteEntryIdOf($, $el);
      const favoriteAt = String($el.find(".wn-fav-date").first().attr("title") ?? "")
        .replace(/^收藏(?:於|于)\s*/, "")
        .trim();
      const tags = $el
        .find(".wn-fav-tag")
        .toArray()
        .map((tag) => $(tag).text().replace(/^#\s*/, "").trim())
        .filter((tag) => tag.length > 0);

      const item = createComicItem(comicId, title || comicId);
      return {
        ...item,
        subtitle: category || detailText || item.subtitle,
        cover: {
          ...item.cover,
          url: coverUrl || item.cover.url,
          path: `comic/${comicId}/cover.jpg`,
          extern: {
            ...toStringMap(item.cover.extern),
            url: coverUrl || item.cover.url,
          },
        },
        raw: {
          ...toStringMap(item.raw),
          detailUrl,
          category,
          favoriteEntryId,
          favoriteAt,
          tags,
        },
        extern: {
          ...toStringMap(item.extern),
          favoriteEntryId,
        },
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
}

export function parseFavoriteStatus(html: string) {
  const $ = load(html);
  const deleteOnclick = String($("a[onclick*='users-fav_del-id-']").first().attr("onclick") ?? "");
  const entryId = deleteOnclick.match(/users-fav_del-id-(\d+)/)?.[1] ?? "";
  const hasCollectedLabel = $("a")
    .toArray()
    .some((element) => $(element).text().replace(/\s+/g, "").trim() === "已收藏");

  return {
    isFavorite: entryId.length > 0 || hasCollectedLabel,
    entryId,
  };
}

export type FavoriteFolder = {
  id: string;
  name: string;
};

export type FavoriteEntry = {
  comicId: string;
  entryId: string;
};

export type FavoritePage = {
  html: string;
  entries: FavoriteEntry[];
  hasNext: boolean;
};

export function parseFavoriteFoldersFromDialog(html: string): FavoriteFolder[] {
  const $ = load(html);
  return $("select[name='favc_id'] option")
    .toArray()
    .map((option) => {
      const $option = $(option);
      return {
        id: String($option.attr("value") ?? "").trim(),
        name: $option.text().replace(/\s+/g, " ").trim(),
      };
    })
    .filter((folder) => folder.id.length > 0 && folder.name.length > 0);
}

export function parseFavoriteEntries(html: string, baseUrl: string): FavoriteEntry[] {
  const $ = load(html);
  return pickFavoriteCards($)
    .map((element) => {
      const $element = $(element);
      const href = String(
        $element.find(".wn-fav-title").first().attr("href") ??
          $element.find(".wn-fav-cover").first().attr("href") ??
          $element.find(".l_title a").first().attr("href") ??
          "",
      ).trim();
      const detailUrl = normalizeUrl(href, baseUrl);
      const comicId =
        String($element.attr("data-aid") ?? "").trim() ||
        detailUrl.split("aid-")[1]?.split(".html")[0]?.trim() ||
        "";
      const entryId = favoriteEntryIdOf($, $element);
      if (!comicId || !entryId) {
        return null;
      }
      return { comicId, entryId };
    })
    .filter((entry): entry is FavoriteEntry => entry !== null);
}

export function hasNextFavoritePage(html: string) {
  const $ = load(html);
  return $(".paginator .next a").length > 0;
}

export function parseRankingCategories(html: string): FilterOption[] {
  const $ = load(html);
  const options = $("#ranking_cate_select option")
    .toArray()
    .map((option) => {
      const $option = $(option);
      const value = String($option.attr("value") ?? "").trim();
      const text = $option.text().trim();
      const match = value.match(/\/albums-favorite_ranking-type-\w+(?:-cate-(\d+))?\.html/);
      const id = match?.[1] ?? "";
      const isChild = /^\s*└\s*/.test(text) || /\s*└\s*/.test(text);
      const label = text.replace(/^\s*└\s*/, "").trim();
      return { id, label, value, isChild };
    })
    .filter((item) => item.value);

  const allOption: FilterOption = {
    label: "全部分類",
    value: "",
    result: { extern: { cate: "" } },
  };
  const result: FilterOption[] = [allOption];
  let currentParent: FilterOption | null = null;

  for (const option of options) {
    if (option.id === "" && option.label === "全部分類") {
      continue;
    }

    const categoryOption: FilterOption = {
      label: option.label,
      value: option.id,
      result: { extern: { cate: option.id } },
    };

    if (option.isChild) {
      if (currentParent) {
        if (!currentParent.children) {
          currentParent.children = [
            {
              label: "全部",
              value: currentParent.value,
              result: { extern: { cate: currentParent.value } },
            },
          ];
        }
        currentParent.children.push(categoryOption);
      }
    } else {
      result.push(categoryOption);
      currentParent = categoryOption;
    }
  }

  return result;
}

export function parseRankingTypes(html: string) {
  const $ = load(html);
  return $(".selectlist ul li a")
    .toArray()
    .map((a) => {
      const $a = $(a);
      const href = String($a.attr("href") ?? "").trim();
      const label = $a.text().trim();
      const match = href.match(/\/albums-favorite_ranking-type-(\w+)-cate\.html/);
      const type = match?.[1] ?? "";
      return { label, value: type, result: { extern: { type } } };
    })
    .filter((item) => item.value);
}

export function parseRecentCategories(html: string): FilterOption[] {
  const $ = load(html);
  const parents = $("#classTit li")
    .toArray()
    .map((li) => $(li).text().trim())
    .filter(Boolean);
  const childrenGroups = $("#classCon ul")
    .toArray()
    .map((ul) => {
      return $(ul)
        .find("li a")
        .toArray()
        .map((a) => {
          const $a = $(a);
          const href = String($a.attr("href") ?? "").trim();
          const label = $a.text().trim();
          const match = href.match(/\/albums-index-cate-(\d+)\.html/);
          const id = match?.[1] ?? "";
          return { id, label };
        })
        .filter((item) => item.id);
    });

  const allOption: FilterOption = {
    label: "全部",
    value: "",
    result: { extern: { cate: "" } },
  };
  const result: FilterOption[] = [allOption];

  for (let i = 0; i < parents.length; i += 1) {
    const parentLabel = parents[i];
    const children = childrenGroups[i];
    if (!children || children.length === 0) continue;

    const firstChild = children[0];
    const parentValue = firstChild.id;
    const parentOption: FilterOption = {
      label: parentLabel,
      value: parentValue,
      result: { extern: { cate: parentValue } },
    };

    const childOptions: FilterOption[] = children.map((child) => ({
      label: child.label,
      value: child.id,
      result: { extern: { cate: child.id } },
    }));

    if (childOptions.length > 1) {
      parentOption.children = childOptions;
    }

    result.push(parentOption);
  }

  return result;
}

export function parseRecentComics(html: string, baseUrl: string) {
  const $ = load(html);
  return $("#classify_container li")
    .toArray()
    .map((li) => {
      const $li = $(li);
      const imgAnchor = $li.find("a.ImgA").first();
      const href = String(imgAnchor.attr("href") ?? "").trim();
      const detailUrl = normalizeUrl(href, baseUrl);
      const comicId = detailUrl.split("aid-")[1]?.split(".html")[0]?.trim() ?? "";
      if (!comicId) return null;

      const title = $li.find("a.txtA").text().replace(/\s+/g, " ").trim();
      const coverRaw = String(imgAnchor.find("img").attr("src") ?? "").trim();
      const coverUrl = normalizeUrl(coverRaw, baseUrl);
      const infoText = $li.find("span.info").text().replace(/\s+/g, " ").trim();

      const item = createComicItem(comicId, title || comicId);
      return {
        ...item,
        subtitle: infoText || item.subtitle,
        cover: {
          ...item.cover,
          url: coverUrl || item.cover.url,
          path: `comic/${comicId}/cover.jpg`,
          extern: {
            ...toStringMap(item.cover.extern),
            url: coverUrl || item.cover.url,
          },
        },
        raw: {
          ...toStringMap(item.raw),
          detailUrl,
          recentInfo: infoText,
        },
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
}

export function hasNextRecentPage(html: string) {
  const $ = load(html);
  return $(".block-pagination .next a").length > 0;
}

export function parseGalleryItems(html: string, baseUrl: string) {
  const $ = load(html);
  return $("li.gallary_item")
    .toArray()
    .map((li) => {
      const node = $(li);
      const titleAnchor = node.find(".title a").first();
      const href = String(titleAnchor.attr("href") ?? "").trim();
      if (!href) {
        return null;
      }

      const detailUrl = normalizeUrl(href, baseUrl);
      if (!detailUrl) {
        return null;
      }

      const aidSegment = detailUrl.split("aid-")[1] ?? "";
      const comicId = aidSegment.split(".html")[0]?.trim() ?? "";
      if (!comicId) {
        return null;
      }

      const title = titleAnchor.text().replace(/\s+/g, " ").trim();
      const img = node.find(".pic_box img").first();
      const coverUrl = getImageUrlFromNode(img, baseUrl);
      const infoText = node.find(".info_col").text().replace(/\s+/g, " ").trim();

      const item = createComicItem(comicId, title || comicId);
      return {
        ...item,
        subtitle: infoText || item.subtitle,
        cover: {
          ...item.cover,
          url: coverUrl || item.cover.url,
          path: `comic/${comicId}/cover.jpg`,
          extern: {
            ...toStringMap(item.cover.extern),
            url: coverUrl || item.cover.url,
          },
        },
        raw: {
          ...toStringMap(item.raw),
          detailUrl,
          searchInfo: infoText,
        },
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
}

export type ComicDetailPage = {
  title: string;
  coverUrl: string;
  uploader: string;
  uploaderAvatar: string;
  description: string;
  pageCount: number;
  tags: string[];
  categories: string[];
  uploadDate: string;
  firstViewUrl: string;
  albumIndexUrl: string;
  isFavorite: boolean;
  favoriteEntryId: string;
};

export function parseComicDetailPage(
  html: string,
  baseUrl: string,
  comicId: string,
  fallbackFavoriteEntryId = "",
): ComicDetailPage {
  const pageFavorite = parseFavoriteStatus(html);
  const resolvedFavoriteEntryId = pageFavorite.entryId || fallbackFavoriteEntryId;
  const $ = load(html);
  const pageTitle = $("h2").first().text().replace(/\s+/g, " ").trim();
  const title = pageTitle || `漫画 #${comicId}`;
  const coverUrl = getImageUrlFromNode($(".uwthumb img").first(), baseUrl);

  const uploader = $(".uwuinfo a p").first().text().replace(/\s+/g, " ").trim() || "unknown";
  const uploaderAvatar = getImageUrlFromNode($(".uwuinfo img").first(), baseUrl);
  const descriptionText = $(".uwconn p")
    .first()
    .text()
    .replace(/\s+/g, " ")
    .replace(/^簡介[:：]?\s*/u, "")
    .trim();

  const labelText = $(".uwconn label")
    .toArray()
    .map((item) => $(item).text().replace(/\s+/g, " ").trim())
    .join(" | ");
  const pageMatch = labelText.match(/頁數[:：]\s*(\d+)\s*P?/u);
  const pageCount = Number(pageMatch?.[1] ?? 0) || 0;

  const tags = $(".addtags a.tagshow")
    .toArray()
    .map((item) => $(item).text().replace(/\s+/g, " ").trim())
    .filter((item, index, arr) => item.length > 0 && arr.indexOf(item) === index);

  const categoryLabel =
    $(".uwconn label")
      .toArray()
      .map((item) => $(item).text().replace(/\s+/g, " ").trim())
      .find((item) => item.startsWith("分類")) ?? "";
  const categories = categoryLabel
    .replace(/^分類[:：]/u, "")
    .split("／")
    .map((item) => item.trim())
    .filter(Boolean);

  const uploadText = $(".gallary_wrap .gallary_item .info_col")
    .first()
    .text()
    .replace(/\s+/g, " ")
    .trim();
  const uploadDate = (uploadText.match(/(\d{4}-\d{2}-\d{2})/) ?? [])[1] ?? "";
  const firstViewHref = String(
    $(".gallary_wrap .gallary_item .pic_box a").first().attr("href") ?? "",
  ).trim();
  const firstViewUrl = firstViewHref ? normalizeUrl(firstViewHref, baseUrl) : "";
  const albumIndexUrl = normalizeUrl(`/photos-index-aid-${comicId}.html`, baseUrl);

  return {
    title,
    coverUrl,
    uploader,
    uploaderAvatar,
    description: descriptionText,
    pageCount,
    tags,
    categories,
    uploadDate,
    firstViewUrl,
    albumIndexUrl,
    isFavorite: pageFavorite.isFavorite || fallbackFavoriteEntryId.length > 0,
    favoriteEntryId: resolvedFavoriteEntryId,
  };
}
