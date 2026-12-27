import type {
  CapabilitiesBundleContract,
  ChapterContentContract,
  ChapterPage,
  ChapterPayload,
  ChapterSummary,
  ComicDetailContract,
  ComicDetailPayload,
  ComicListSceneBundleContract,
  ComicPagedListContract,
  FavoriteWorkflowContinuePayload,
  FavoriteWorkflowInput,
  FavoriteWorkflowResult,
  FavoriteWorkflowStartPayload,
  FetchImageBytesPayload,
  FilterBundleContract,
  FilterOption,
  InfoContract,
  LoginBundleContract,
  LoginField,
  LoginSubmitResult,
  OpenSearchAction,
  PluginCloudFavoritePagesBundleContract,
  PluginHomePagesBundleContract,
  PluginHomeTab,
  PreviewContentContract,
  PreviewPayload,
  ReadSnapshotContract,
  ReadSnapshotPayload,
  SearchComicPayload,
  SearchResultContract,
  SettingsBundleContract,
} from "breeze-plugin-kit";
import {
  buildLoginBundle,
  buildUnauthorizedError,
  cache,
  flutterTools,
  pluginConfig,
  readLoginValues,
} from "breeze-plugin-kit";
import ky from "ky";
import {
  NOT_FOUND_IMAGE_URL,
  PLUGIN_ID,
  createActionItem,
  createImage,
  createMetadataActionList,
  toStringMap,
} from "./common";
import {
  buildCloudFavoriteScene,
  buildPluginInfo,
  buildRankingScene,
  buildRecentScene,
} from "./get-info";
import type { FavoriteEntry, FavoriteFolder, FavoritePage, SeriesChapter } from "./parser";
import {
  buildSeriesIndexUrl,
  hasNextFavoritePage,
  hasNextRecentPage,
  hasNextSeriesIndexPage,
  hasPhotoIndexNextPage,
  isLoginRequiredPage,
  normalizeUrl,
  parseComicDetailPage,
  parseFavoriteCategories,
  parseFavoriteComics,
  parseFavoriteEntries,
  parseFavoriteFoldersFromDialog,
  parseGalleryItems,
  parseLatestComicUrls,
  parsePhotoIndexMaxPage,
  parsePhotoIndexPreviewItems,
  parsePhotoIndexTotalCount,
  parsePhotoItemPageUrls,
  parseRankingCategories,
  parseRankingTypes,
  parseRecentCategories,
  parseRecentComics,
  parseReleaseConfigSites,
  parseSearchMaxPage,
  parseSeriesChapters,
  parseSeriesIndexPagination,
} from "./parser";

const MAIN_BASE_URL = "https://www.wnacg.com";
const BACKUP_BASE_URL = "https://www.wnacg.site";
const MAIN_LINE = "main";
const BACKUP_LINE = "backup";
const LINE_CONFIG_KEY = "wnacg.line";
const CONFIG_USER_AGENT_KEY = "wnacg.user_agent";
const AUTH_ACCOUNT_CONFIG_KEY = "auth.account";
const AUTH_PASSWORD_CONFIG_KEY = "auth.password";
const LOGIN_PATH = "/users-check_login.html";
const CACHE_CHAPTER_PREFIX = "wnacg.chapter.v2.";
const CACHE_ITEM_PREFIX = "wnacg.item.v2.";
const CACHE_RANKING_FILTER_KEY = "wnacg.ranking.filter";
/** a：未登录测速结果持久化键（pluginConfig），冷启动水合一次。 */
const PERSIST_ANON_URL_KEY = "wnacg.base_url_persist";
/** pin：登录钉住的 baseUrl 持久化键，登录成功 / 失效 / 切线路时写。 */
const PERSIST_LOGIN_URL_KEY = "wnacg.login_url_persist";
/** 登录态 cookie 持久化键，低频事件落盘。 */
const PERSIST_COOKIE_KEY = "wnacg.cookie_persist";
const SLIDER_CREATE_PATH = "/index.php?ctl=slider&act=create";
const SLIDER_VERIFY_PATH = "/index.php?ctl=slider&act=verify";
const FAVORITE_CONTINUATION_PREFIX = "wnacg-favorite:v1:";
const RELEASE_PAGES = [
  "https://wnacglink.com/",
  "https://wnacglink.net/",
  "https://wnacg01.link/",
  "https://wnlink.ru/",
] as const;
const RELEASE_PAGE_TIMEOUT_MS = 5000;
const CANDIDATE_PROBE_TIMEOUT_MS = 5000;
export const CACHE_BASE_URL_KEY = "wnacg.base_url";
export const CACHE_PUBLISH_PAGE_KEY = "wnacg.publish_page";
export const CACHE_CANDIDATE_URLS_KEY = "wnacg.candidate_urls";
export const CACHE_AVAILABLE_URLS_KEY = "wnacg.available_urls";
/** a 内存镜像：未登录测速结果，热路径只读内存。 */
const CACHE_ANON_URL_MEM_KEY = "wnacg.anon_url.mem";
/** b 内存镜像：登录钉住的 baseUrl，热路径只读内存。 */
const CACHE_PIN_URL_MEM_KEY = "wnacg.pin_url.mem";
/** 登录事务冻结 url：滑块 create→verify→submit 三步同域，内存-only。 */
const CACHE_LOGIN_ATTEMPT_MEM_KEY = "wnacg.login_attempt.mem";
/** cookie 内存镜像：热路径同步读，落盘只在低频事件。 */
const CACHE_COOKIE_MEM_KEY = "wnacg.cookie.mem";
/** UA 内存镜像：生成后永不失效。 */
const CACHE_UA_MEM_KEY = "wnacg.ua.mem";
/** 线路内存镜像：随 saveSettings 失效。 */
const CACHE_LINE_MEM_KEY = "wnacg.line.mem";
/** 有无账密标志内存镜像（"1"/""），随登录成功 / saveSettings 更新。 */
const CACHE_AUTH_MEM_KEY = "wnacg.auth.mem";
/** 并发单飞：冷启动水合 / 登录失效重测速 / UA 创建 / 线路读取。 */
let hydrateInFlight: Promise<void> | null = null;
let hydrated = false;
let refreshInFlight: Promise<BaseUrlRefreshResult> | null = null;
let uaInFlight: Promise<string> | null = null;
let lineInFlight: Promise<string> | null = null;

function normalizeBaseUrl(value: unknown) {
  const text = String(value ?? "").trim();
  if (!text.startsWith("http://") && !text.startsWith("https://")) {
    return "";
  }
  return text.replace(/\/+$/, "");
}

function memGet(key: string) {
  try {
    const value = cache.getSync(key, "");
    return typeof value === "string" ? value : String(value ?? "");
  } catch {
    return "";
  }
}

function memSet(key: string, value: string) {
  try {
    cache.setSync(key, value);
  } catch {
    // 内存镜像写失败不影响主流程：下次读回退到持久化或默认值。
  }
}

/**
 * cookie 取：热路径内存同步读；内存以外的旧键不读（已废弃，避免多份 jar 打架）。
 */
function readCookieHeaderSync() {
  return memGet(CACHE_COOKIE_MEM_KEY).trim();
}

/** cookie 落盘：只在登录成功 / 登录失效 / 切线路时调用。 */
async function persistCookies() {
  await pluginConfig.save(PERSIST_COOKIE_KEY, memGet(CACHE_COOKIE_MEM_KEY).trim());
}

async function clearCookies() {
  memSet(CACHE_COOKIE_MEM_KEY, "");
  await pluginConfig.save(PERSIST_COOKIE_KEY, "");
}

function getLoginAttemptUrl() {
  return normalizeBaseUrl(memGet(CACHE_LOGIN_ATTEMPT_MEM_KEY));
}

/**
 * 有无账密门禁：内存标志命中直接返回；未水合才读一次持久化（5 键并发已含账密）。
 * 登录成功 / saveSettings 会更新内存，水合后热路径零持久化读。
 */
async function hasCredentials() {
  if (memGet(CACHE_AUTH_MEM_KEY)) {
    return true;
  }
  if (!hydrated) {
    try {
      await ensureHydrated();
    } catch (error) {
      console.warn("[shenshi] hydrate failed, continue degraded", error);
    }
    if (memGet(CACHE_AUTH_MEM_KEY)) {
      return true;
    }
  }
  const [account, password] = await Promise.all([loadAuthAccount(), loadAuthPassword()]);
  const ok = Boolean(account && password.trim());
  memSet(CACHE_AUTH_MEM_KEY, ok ? "1" : "");
  return ok;
}

type InitResult = {
  source: string;
  data: {
    baseUrl: string;
    line: string;
    publishPage: string;
    candidates: string[];
    availableUrls: string[];
  };
};

function getUrlOrigin(url: string) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function upgradeToHttps(url: string) {
  return url.startsWith("http://") ? `https://${url.slice("http://".length)}` : url;
}

function stripHtml(html: string) {
  return String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitSetCookieEntries(raw: string) {
  // headers.get("set-cookie") 可能把多条 Set-Cookie 用逗号拼成一串；expires=Thu, 29-Oct-2026 ... 自带逗号，无法直接按逗号切。
  // 先按 ";" 切 token，再把每个 token 里可能残留的 ", <name>=" 前缀剥掉，只保留真正的 key=value。
  const knownAttrs = ["expires", "max-age", "path", "domain", "samesite"];
  const pairs: string[] = [];
  for (const token of String(raw ?? "").split(";")) {
    const text = String(token ?? "").trim();
    if (!text || !text.includes("=")) {
      continue;
    }
    const candidate = text.includes(",") ? text.slice(text.lastIndexOf(",") + 1).trim() : text;
    if (!candidate || !candidate.includes("=")) {
      continue;
    }
    const name = candidate.slice(0, candidate.indexOf("=")).trim();
    if (!name || name.startsWith("$")) {
      continue;
    }
    if (pairs.length > 0 && knownAttrs.includes(name.toLowerCase())) {
      continue;
    }
    pairs.push(candidate);
  }
  return pairs;
}

function mergeCookiePairs(baseCookie: string, pairs: string[]) {
  const merged = new Map<string, string>();
  for (const token of [...String(baseCookie ?? "").split(";"), ...pairs]) {
    const text = String(token ?? "").trim();
    if (!text || !text.includes("=")) {
      continue;
    }
    const name = text.slice(0, text.indexOf("=")).trim();
    if (!name || name.startsWith("$")) {
      continue;
    }
    merged.delete(name);
    merged.set(name, text);
  }
  return Array.from(merged.values()).join("; ");
}

async function storeResponseCookies(response: Response) {
  const raw = String(response.headers.get("set-cookie") ?? "").trim();
  if (!raw) {
    return;
  }
  const pairs = splitSetCookieEntries(raw);
  if (pairs.length === 0) {
    return;
  }
  // 热路径只写内存；落盘只在登录成功 / 失效 / 切线路三个低频事件。
  memSet(CACHE_COOKIE_MEM_KEY, mergeCookiePairs(memGet(CACHE_COOKIE_MEM_KEY), pairs));
}

async function getLineBaseUrl() {
  // 线路读一次内存常驻；切线路时 saveSettings 清内存，下次调用重读一次持久化。
  const memLine = memGet(CACHE_LINE_MEM_KEY).trim();
  if (memLine === MAIN_LINE || memLine === BACKUP_LINE) {
    return memLine === BACKUP_LINE ? BACKUP_BASE_URL : MAIN_BASE_URL;
  }
  if (!lineInFlight) {
    lineInFlight = (async () => {
      const cached = memGet(CACHE_LINE_MEM_KEY).trim();
      if (cached === MAIN_LINE || cached === BACKUP_LINE) {
        return cached === BACKUP_LINE ? BACKUP_BASE_URL : MAIN_BASE_URL;
      }
      const line = (await loadConfigString(LINE_CONFIG_KEY, MAIN_LINE)).trim();
      const resolved = line === BACKUP_LINE ? BACKUP_LINE : MAIN_LINE;
      memSet(CACHE_LINE_MEM_KEY, resolved);
      return resolved === BACKUP_LINE ? BACKUP_BASE_URL : MAIN_BASE_URL;
    })().finally(() => {
      lineInFlight = null;
    });
  }
  return lineInFlight;
}

/**
 * 冷启动水合：5 个持久化键并发读一次，之后热路径全走内存同步读。
 * hydrateInFlight 单飞：同 tick 多并发业务只触发一次持久化读取。
 * 失败不抛给调用方（degraded：用内存 + 线路继续跑，下次调用重试）。
 */
async function ensureHydrated() {
  if (hydrated) {
    return;
  }
  if (!hydrateInFlight) {
    hydrateInFlight = (async () => {
      const [persistedAnon, persistedPin, persistedCookie, persistedAccount, persistedPassword] =
        await Promise.all([
          loadConfigString(PERSIST_ANON_URL_KEY, ""),
          loadConfigString(PERSIST_LOGIN_URL_KEY, ""),
          loadConfigString(PERSIST_COOKIE_KEY, ""),
          loadConfigString(AUTH_ACCOUNT_CONFIG_KEY, ""),
          loadConfigString(AUTH_PASSWORD_CONFIG_KEY, ""),
        ]);
      const anon = normalizeBaseUrl(persistedAnon);
      const pin = normalizeBaseUrl(persistedPin);
      const jar = String(persistedCookie ?? "").trim();
      if (anon && !memGet(CACHE_ANON_URL_MEM_KEY)) {
        memSet(CACHE_ANON_URL_MEM_KEY, anon);
      }
      if (pin && !memGet(CACHE_PIN_URL_MEM_KEY)) {
        memSet(CACHE_PIN_URL_MEM_KEY, pin);
      }
      if (jar && !memGet(CACHE_COOKIE_MEM_KEY)) {
        memSet(CACHE_COOKIE_MEM_KEY, jar);
      }
      memSet(
        CACHE_AUTH_MEM_KEY,
        persistedAccount && String(persistedPassword ?? "").trim() ? "1" : "",
      );
      hydrated = true;
    })().finally(() => {
      hydrateInFlight = null;
    });
  }
  return hydrateInFlight;
}

async function resolveBaseUrl() {
  // 优先级：登录事务冻结 > 登录钉住 b > 匿名测速 a > 线路固定值。
  // 持久化只在冷启动水合时读一次；热路径全是内存同步读。
  if (!hydrated) {
    try {
      await ensureHydrated();
    } catch (error) {
      console.warn("[shenshi] hydrate failed, continue degraded", error);
    }
  }
  return (
    normalizeBaseUrl(memGet(CACHE_LOGIN_ATTEMPT_MEM_KEY)) ||
    normalizeBaseUrl(memGet(CACHE_PIN_URL_MEM_KEY)) ||
    normalizeBaseUrl(memGet(CACHE_ANON_URL_MEM_KEY)) ||
    (await getLineBaseUrl())
  );
}

/**
 * 登录失效重测速 / init 测速共用单飞：并发过期只测一次，后到的直接复用结果。
 */
function refreshSingleFlight(lineBase: string) {
  if (!refreshInFlight) {
    refreshInFlight = refreshBaseUrlCandidates(lineBase).finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

type ReleasePageResult = {
  url: string;
  candidates: string[];
};

/** 新发布页（2026-12）把线路放在 config.json，静态 HTML 里已没有旧版 <li> 链接。 */
async function fetchReleaseConfigCandidates(releasePageUrl: string): Promise<string[]> {
  const origin = getUrlOrigin(releasePageUrl);
  if (!origin) {
    return [];
  }
  try {
    const response = await requestText(`${origin}/config.json`, RELEASE_PAGE_TIMEOUT_MS);
    if (!response.ok) {
      return [];
    }
    return parseReleaseConfigSites(JSON.parse(await response.text()));
  } catch {
    return [];
  }
}

async function fetchReleasePage(url: string): Promise<ReleasePageResult> {
  const response = await requestText(url, RELEASE_PAGE_TIMEOUT_MS);
  if (!response.ok) {
    throw new Error(`发布页请求失败: ${url} (${response.status})`);
  }
  const resolvedUrl = response.url || url;
  const html = await response.text();
  let candidates = parseLatestComicUrls(html);
  if (candidates.length === 0) {
    candidates = await fetchReleaseConfigCandidates(resolvedUrl);
  }
  return { url: resolvedUrl, candidates };
}

/** 优先返回带候选域名的发布页；全部解析不到时退回任一可用页（继续走线路默认值）。 */
async function fetchFirstReleasePage() {
  // 宿主 QuickJS + ES2021 无 Promise.withResolvers，保留 executor 形式。
  return new Promise<ReleasePageResult>((resolve, reject) => {
    let settledCount = 0;
    let settled = false;
    let fallback: ReleasePageResult | null = null;
    const total = RELEASE_PAGES.length;

    RELEASE_PAGES.forEach((url) => {
      fetchReleasePage(url)
        .then((page) => {
          settledCount += 1;
          if (settled) {
            return;
          }
          if (page.candidates.length > 0) {
            settled = true;
            resolve(page);
            return;
          }
          fallback ??= page;
          if (settledCount >= total) {
            settled = true;
            resolve(fallback);
          }
        })
        .catch(() => {
          settledCount += 1;
          if (!settled && settledCount >= total) {
            settled = true;
            if (fallback) {
              resolve(fallback);
            } else {
              reject(new Error("所有发布页都不可用"));
            }
          }
        });
    });
  });
}

async function pickFastestAvailableUrl(urls: string[]) {
  const seen: Record<string, true> = {};
  const deduped = urls
    .map((item) =>
      String(item ?? "")
        .trim()
        .replace(/\/+$/, ""),
    )
    .filter((item) => {
      if (!item.startsWith("http://") && !item.startsWith("https://")) {
        return false;
      }
      if (seen[item]) {
        return false;
      }
      seen[item] = true;
      return true;
    });
  const probeTasks = deduped.map(async (url) => {
    const startedAt = Date.now();
    try {
      const probeUrl = buildSearchUrl(url, "1", 1);
      const response = await requestText(
        probeUrl,
        CANDIDATE_PROBE_TIMEOUT_MS,
        undefined,
        false,
        true,
      );
      if (!response.ok) {
        return null;
      }
      const resolved = getUrlOrigin(response.url) || getUrlOrigin(url) || url;
      return { url: resolved, latency: Date.now() - startedAt };
    } catch {
      return null;
    }
  });

  const checked = (await Promise.all(probeTasks)).filter(
    (item): item is { url: string; latency: number } => item !== null,
  );

  checked.sort((a, b) => a.latency - b.latency);
  const seenAvailable: Record<string, true> = {};
  const available = checked
    .map((item) => item.url)
    .filter((item) => {
      if (seenAvailable[item]) {
        return false;
      }
      seenAvailable[item] = true;
      return true;
    });

  return {
    fastest: available[0] ?? "",
    available,
  };
}

type BaseUrlRefreshResult = {
  fastest: string;
  publishPage: string;
  candidates: string[];
  availableUrls: string[];
};

/**
 * 重测速：拉发布页取最新域名，并发探延迟，返回最快的 url。
 * 登录钉住的 url 失效时调用，测出新的缓存 url（只写 CACHE_BASE_URL_KEY，
 * 不钉：钉住只在登录成功时写）。
 */
async function refreshBaseUrlCandidates(lineBase: string): Promise<BaseUrlRefreshResult> {
  const releasePage = await fetchFirstReleasePage();
  const candidates = releasePage.candidates;
  const probed = await pickFastestAvailableUrl([...candidates, lineBase]);
  return {
    fastest: probed.fastest || lineBase,
    publishPage: releasePage.url,
    candidates,
    availableUrls: probed.available,
  };
}
function randomInt(min: number, max: number) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function pickOne<T>(list: readonly T[]) {
  return list[randomInt(0, list.length - 1)] as T;
}

function buildRandomUserAgent() {
  const platform = pickOne(["windows", "macos", "linux"] as const);
  const browser = pickOne(["chrome", "firefox", "safari"] as const);

  if (browser === "firefox") {
    const ffMajor = randomInt(118, 126);
    if (platform === "windows") {
      return `Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:${ffMajor}.0) Gecko/20100101 Firefox/${ffMajor}.0`;
    }
    if (platform === "macos") {
      const macMajor = randomInt(12, 14);
      const macMinor = randomInt(0, 6);
      return `Mozilla/5.0 (Macintosh; Intel Mac OS X ${macMajor}_${macMinor}) Gecko/20100101 Firefox/${ffMajor}.0`;
    }
    return `Mozilla/5.0 (X11; Linux x86_64; rv:${ffMajor}.0) Gecko/20100101 Firefox/${ffMajor}.0`;
  }

  if (browser === "safari") {
    const safariMajor = randomInt(16, 17);
    const safariMinor = randomInt(0, 6);
    const webkitPatch = randomInt(1, 20);
    const macMajor = randomInt(13, 14);
    const macMinor = randomInt(0, 6);
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X ${macMajor}_${macMinor}) AppleWebKit/605.1.${webkitPatch} (KHTML, like Gecko) Version/${safariMajor}.${safariMinor} Safari/605.1.${webkitPatch}`;
  }

  const chromeMajor = randomInt(120, 126);
  const chromeBuild = randomInt(6000, 6999);
  const chromePatch = randomInt(0, 199);
  if (platform === "windows") {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.${chromeBuild}.${chromePatch} Safari/537.36`;
  }
  if (platform === "macos") {
    const macMajor = randomInt(12, 14);
    const macMinor = randomInt(0, 6);
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X ${macMajor}_${macMinor}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.${chromeBuild}.${chromePatch} Safari/537.36`;
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.${chromeBuild}.${chromePatch} Safari/537.36`;
}

async function getOrCreateUserAgent() {
  // UA 永不失效：内存命中直接返回，全进程最多一次持久化读。
  const mem = memGet(CACHE_UA_MEM_KEY);
  if (mem) {
    return mem;
  }
  if (!uaInFlight) {
    uaInFlight = (async () => {
      const cached = memGet(CACHE_UA_MEM_KEY);
      if (cached) {
        return cached;
      }
      const stored = decodeConfigString(await pluginConfig.load(CONFIG_USER_AGENT_KEY, ""));
      if (stored) {
        memSet(CACHE_UA_MEM_KEY, stored);
        return stored;
      }
      const picked = buildRandomUserAgent();
      memSet(CACHE_UA_MEM_KEY, picked);
      await pluginConfig.save(CONFIG_USER_AGENT_KEY, picked);
      return picked;
    })().finally(() => {
      uaInFlight = null;
    });
  }
  return uaInFlight;
}

function buildSearchUrl(baseUrl: string, keyword: string, page: number) {
  const url = new URL("/search/", String(baseUrl));
  url.searchParams.set("q", keyword);
  url.searchParams.set("f", "_all");
  url.searchParams.set("s", "create_time_DESC");
  url.searchParams.set("syn", "yes");
  if (page > 1) {
    url.searchParams.set("p", String(page));
  }
  return url.toString();
}

async function requestText(
  url: string,
  timeoutMs: number,
  referer?: string,
  getMobile: boolean = false,
  anonymous = false,
) {
  const userAgent = getMobile
    ? "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
    : await getOrCreateUserAgent();
  const maxRedirects = 8;
  let currentUrl = String(url ?? "").trim();
  let currentReferer = referer;

  for (let i = 0; i <= maxRedirects; i += 1) {
    if (!currentUrl) {
      throw new Error("request url is empty");
    }
    try {
      const reqOrigin = getUrlOrigin(currentUrl);
      // 测速探针 anonymous：不带登录 cookie、不写 jar（纯匿名延迟，不污染登录态）。
      const cookieHeader = reqOrigin && !anonymous ? readCookieHeaderSync() : "";
      const response = await ky.get(currentUrl, {
        timeout: Math.max(0, timeoutMs),
        throwHttpErrors: false,
        redirect: "manual",
        headers: {
          "User-Agent": userAgent,
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
          ...(currentReferer ? { Referer: currentReferer } : {}),
          "sec-ch-ua-mobile": getMobile ? "?1" : "?0",
          "sec-ch-ua-platform": getMobile ? '"Android"' : '"Windows"',
        },
      });

      if (reqOrigin && !anonymous) {
        await storeResponseCookies(response);
      }

      // Some runtimes auto-follow to http URL (e.g. qy0.ru) and stop there with 403.
      // Force one more hop to https in this case.
      if (
        ![301, 302, 303, 307, 308].includes(response.status) &&
        response.url &&
        response.url.startsWith("http://")
      ) {
        const upgradedFinal = upgradeToHttps(response.url);
        if (upgradedFinal !== currentUrl) {
          currentReferer = getUrlOrigin(response.url)
            ? `${getUrlOrigin(response.url)}/`
            : currentReferer;
          currentUrl = upgradedFinal;
          continue;
        }
      }

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = String(response.headers.get("location") ?? "").trim();
        if (!location) {
          // Some runtimes may auto-upgrade without exposing Location on manual redirects.
          if (currentUrl.startsWith("http://")) {
            const httpsUrl = `https://${currentUrl.slice("http://".length)}`;
            currentReferer = getUrlOrigin(currentUrl)
              ? `${getUrlOrigin(currentUrl)}/`
              : currentReferer;
            currentUrl = httpsUrl;
            continue;
          }
          return response;
        }
        const nextUrl = normalizeUrl(location, currentUrl);
        if (!nextUrl) {
          return response;
        }
        currentReferer = getUrlOrigin(currentUrl) ? `${getUrlOrigin(currentUrl)}/` : currentReferer;
        currentUrl = upgradeToHttps(nextUrl);
        continue;
      }

      if (response.status === 429 || response.headers.get("cf-mitigated") === "challenge") {
        throw new Error("请求过于频繁，请于六分钟后重试");
      }
      return response;
    } catch (error) {
      if (error instanceof TypeError && String(error).includes("fetch")) {
        throw new Error("网络请求失败，请检查网络连接");
      }
      throw error;
    }
  }

  throw new Error(`too many redirects: ${url}`);
}

type FormResponse = {
  ret?: unknown;
  html?: unknown;
  [key: string]: unknown;
};

async function requestForm(
  url: string,
  fields: Record<string, string>,
  referer?: string,
): Promise<FormResponse> {
  const targetUrl = String(url ?? "").trim();
  if (!targetUrl) {
    throw new Error("request url is empty");
  }

  const origin = getUrlOrigin(targetUrl);
  const cookieHeader = origin ? readCookieHeaderSync() : "";
  const userAgent = await getOrCreateUserAgent();
  const response = await ky.post(targetUrl, {
    timeout: 15000,
    throwHttpErrors: false,
    redirect: "manual",
    headers: {
      "User-Agent": userAgent,
      Accept: "application/json, text/javascript, */*; q=0.01",
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest",
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(referer ? { Referer: referer } : {}),
    },
    body: new URLSearchParams(fields).toString(),
  });

  if (origin) {
    await storeResponseCookies(response);
  }

  const raw = await response.text();
  let data: FormResponse;
  try {
    const parsed: unknown = JSON.parse(raw);
    data = toStringMap(parsed);
  } catch {
    data = { ret: response.ok, html: raw };
  }

  if (!response.ok) {
    if (response.status === 302 || response.status === 301) {
      throw unauthorizedError("请先登录账号密码");
    }
    throw new Error(`表单请求失败(${response.status})`);
  }
  return data;
}

type LoginPayload = {
  account?: string;
  password?: string;
  slider?: string;
  values?: Record<string, unknown>;
  reason?: string;
  persistCredentials?: boolean;
  notifyResult?: boolean;
  baseUrl?: string;
};

function unauthorizedError(message?: string): Error {
  return buildUnauthorizedError(PLUGIN_ID, message ?? "登录过期，请重新登录");
}

/**
 * 登录失效处理：清钉住 b + 事务冻结 + cookie，落盘清空，
 * 曾钉住才重测速写 a（匿名未登录触发的不测，直接抛 need-login）。
 * 重测速单飞 + 失败不阻塞抛错：保留旧 a，下次 init 重测。
 */
async function throwLoginExpired(message?: string): Promise<never> {
  const hadPin = Boolean(normalizeBaseUrl(memGet(CACHE_PIN_URL_MEM_KEY)));
  memSet(CACHE_PIN_URL_MEM_KEY, "");
  memSet(CACHE_LOGIN_ATTEMPT_MEM_KEY, "");
  await clearCookies();
  await pluginConfig.save(PERSIST_LOGIN_URL_KEY, "");
  if (hadPin) {
    try {
      const refreshed = await refreshSingleFlight(await getLineBaseUrl());
      // pin 已清：这是匿名 a；冻结的事务 url 不动（登录页正在用）。
      memSet(CACHE_ANON_URL_MEM_KEY, refreshed.fastest);
      await cache.set(CACHE_BASE_URL_KEY, refreshed.fastest);
      await cache.set(CACHE_PUBLISH_PAGE_KEY, refreshed.publishPage);
      await cache.set(CACHE_CANDIDATE_URLS_KEY, JSON.stringify(refreshed.candidates));
      await cache.set(CACHE_AVAILABLE_URLS_KEY, JSON.stringify(refreshed.availableUrls));
      await pluginConfig.save(PERSIST_ANON_URL_KEY, refreshed.fastest);
    } catch (error) {
      console.warn("[shenshi] login expired, refresh urls failed", error);
    }
  }
  throw unauthorizedError(message ?? "登录已过期，请重新登录");
}

/**
 * 旧宿主（< 3.0.34，不懂 getLoginBundle）走 settings 账号密码区登录。
 * 三段比较：缺段按 0 补齐。
 */
function compareVersions(a: string, b: string): number {
  // a 固定是 JSON 编码串（如 "\"3.0.37\""），b 是裸版本号字面量（如 "3.0.34"）：
  // JSON.parse 能解就解（如带引号的 a），裸串 parse 失败回退原文。
  const clean = (v: string) => {
    const text = String(v ?? "").trim();
    try {
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === "string" ? parsed.trim() : text;
    } catch {
      return text;
    }
  };
  const pa = clean(a)
    .split(".")
    .map((x) => Number(x) || 0);
  const pb = clean(b)
    .split(".")
    .map((x) => Number(x) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function isLegacyHost(): Promise<boolean> {
  const version = await flutterTools.getAppVersion();
  return compareVersions(version, "3.0.34") < 0;
}

/**
 * 是否支持 slider-captcha 字段（3.0.37+）。
 * 旧宿主不认识该 kind，渲染会崩；不支持时不下发滑块字段。
 */
async function supportsSliderCaptcha(): Promise<boolean> {
  const version = await flutterTools.getAppVersion();
  console.log(`version : ${version}`);
  return compareVersions(version, "3.0.37") >= 0;
}

function readLoginFormValues(payload: LoginPayload = {}) {
  const record = payload as Record<string, unknown>;
  if (record.values !== undefined) {
    const kitValues = readLoginValues(payload);
    return {
      account: kitValues.account ?? "",
      password: kitValues.password ?? "",
      slider: kitValues.slider ?? "",
    };
  }
  return {
    account: String(record.account ?? "").trim(),
    password: String(record.password ?? ""),
    slider: String(record.slider ?? "").trim(),
  };
}

type SliderChallengeResult = {
  token: string;
  bg: string;
  piece: string;
  y: number;
  w: number;
  h: number;
  s: number;
};

type SliderVerifyResult = {
  pass: string;
};

/**
 * 取拼图滑块题目（宿主 slider-captcha 字段调用）。
 * 宿主经 `core.values` 透传当前表单值（如 account）：本站取题与账号无关，
 * 直接忽略；账号绑定的站可在此取用。原样返回服务端的
 * `{ token, bg, piece, y, w, h, s }`；会话（如 Cookie）由插件经 cache
 * 保管，后续 verify/登录自动带回。
 */
async function getSliderChallenge(
  _payload: Record<string, unknown> = {},
): Promise<SliderChallengeResult> {
  const baseUrl = await resolveBaseUrl();
  memSet(CACHE_LOGIN_ATTEMPT_MEM_KEY, baseUrl);
  const url = normalizeUrl(`${SLIDER_CREATE_PATH}&_t=${Date.now()}`, baseUrl);
  const userAgent = await getOrCreateUserAgent();
  const origin = getUrlOrigin(url);
  const cookieHeader = origin ? readCookieHeaderSync() : "";
  const response = await ky.get(url, {
    timeout: 15000,
    throwHttpErrors: false,
    headers: {
      "User-Agent": userAgent,
      Accept: "*/*",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      "X-Requested-With": "XMLHttpRequest",
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(origin ? { Referer: `${origin}/` } : {}),
    },
  });
  if (origin) {
    await storeResponseCookies(response);
  }
  if (!response.ok) {
    throw new Error(`滑块题目获取失败(${response.status})`);
  }
  const data = toStringMap(await response.json());
  const token = String(data.token ?? "").trim();
  const bg = String(data.bg ?? "").trim();
  const piece = String(data.piece ?? "").trim();
  if (!token || !bg || !piece) {
    throw new Error(String(data.error ?? "") || "滑块题目解析失败");
  }
  return {
    token,
    bg,
    piece,
    y: Number(data.y ?? 0),
    w: Number(data.w ?? 320),
    h: Number(data.h ?? 180),
    s: Number(data.s ?? 52),
  };
}

type SliderVerifyPayload = {
  token?: unknown;
  x?: unknown;
  track?: unknown;
};

/**
 * 验拼图滑块题目（宿主 slider-captcha 字段调用）。
 * 入参 `{ token, x, track }`（track 为 `[t, x, y][]` 拖动轨迹），
 * 成功返回 `{ pass }` 一次性通行证，失败抛服务端错误文案。
 */
async function verifySliderChallenge(
  payload: SliderVerifyPayload = {},
): Promise<SliderVerifyResult> {
  const token = String(payload.token ?? "").trim();
  const x = Number(payload.x ?? NaN);
  if (!token || !Number.isFinite(x)) {
    throw new Error("滑块验证参数缺失");
  }
  const track = Array.isArray(payload.track) ? payload.track : [];
  // 同一事务内强制同域：create 冻结的 attempt 优先，宿主不应跨域调 verify。
  const baseUrl = getLoginAttemptUrl() || (await resolveBaseUrl());
  const url = normalizeUrl(SLIDER_VERIFY_PATH, baseUrl);
  const userAgent = await getOrCreateUserAgent();
  const origin = getUrlOrigin(url);
  const cookieHeader = origin ? readCookieHeaderSync() : "";
  const response = await ky.post(url, {
    timeout: 15000,
    throwHttpErrors: false,
    headers: {
      "User-Agent": userAgent,
      Accept: "*/*",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Requested-With": "XMLHttpRequest",
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(origin ? { Referer: `${origin}/` } : {}),
    },
    body: new URLSearchParams({
      token,
      x: String(Math.round(x * 10) / 10),
      track: JSON.stringify(track),
    }).toString(),
  });
  if (origin) {
    await storeResponseCookies(response);
  }
  const data = toStringMap(await response.json().catch(() => ({})));
  const pass = String(data.pass ?? "").trim();
  if (!response.ok || !pass) {
    throw new Error(String(data.error ?? "") || "滑块验证失败，请重试");
  }
  return { pass };
}

async function getLoginBundle(): Promise<LoginBundleContract> {
  const [account, password] = await Promise.all([loadAuthAccount(), loadAuthPassword()]);
  return buildLoginBundle(PLUGIN_ID, {
    title: "绅士漫画登录",
    fields: [
      { key: "account", kind: "text", label: "账号", required: true },
      { key: "password", kind: "password", label: "密码", required: true },
      // 旧宿主（< 3.0.37）不认识 slider-captcha，渲染会崩；只在新宿主下发。
      // kit 0.19.0 才有 slider 字段类型：先经展开追加绕过多余属性检查，
      // 升级 kit 后改为直接声明。
      ...((await supportsSliderCaptcha())
        ? [
            {
              key: "slider",
              kind: "slider-captcha",
              label: "滑块验证",
              required: true,
              slider: {
                createFnPath: "getSliderChallenge",
                verifyFnPath: "verifySliderChallenge",
              },
              // kit 0.19.0 前无 slider-captcha 类型：先经 unknown 中转，
              // 升级 kit 后去掉断言直接声明。
            } as unknown as LoginField,
          ]
        : []),
    ],
    submitFnPath: "loginWithPassword",
    submitText: "登录",
    values: { account, password },
  });
}

async function loginWithPassword(payload: LoginPayload = {}): Promise<LoginSubmitResult> {
  const {
    account: rawAccount,
    password: rawPassword,
    slider: rawSlider,
  } = readLoginFormValues(payload);
  const account = String(rawAccount ?? "").trim();
  const password = String(rawPassword ?? "");
  const sliderPass = String(rawSlider ?? "").trim();
  if (!account || !password.trim()) {
    const message = "账号或密码不能为空";
    if (payload.notifyResult) {
      await flutterTools.showToast({ message, level: "error" });
    }
    throw new Error(message);
  }

  // 三步同域：attempt（create 冻结）> 显式 baseUrl > 当前有效域。
  const baseUrl =
    getLoginAttemptUrl() || normalizeBaseUrl(payload.baseUrl) || (await resolveBaseUrl());
  const loginUrl = normalizeUrl(LOGIN_PATH, baseUrl);
  const userAgent = await getOrCreateUserAgent();
  const loginOrigin = getUrlOrigin(loginUrl);
  const cookieHeader = loginOrigin ? readCookieHeaderSync() : "";
  // 滑块通行证一次性：有则带上（服务端缺 slider_pass 直接拒收），无则走旧登录。
  const body =
    `login_name=${encodeURIComponent(account)}&login_pass=${encodeURIComponent(password)}&remember_pass=1` +
    (sliderPass ? `&slider_pass=${encodeURIComponent(sliderPass)}` : "");

  let response: Response;
  try {
    response = await ky.post(loginUrl, {
      timeout: 15000,
      throwHttpErrors: false,
      headers: {
        "User-Agent": userAgent,
        Accept: "application/json, text/javascript, */*; q=0.01",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      body,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? "网络请求失败");
    if (payload.notifyResult) {
      await flutterTools.showToast({ message, level: "error" });
    }
    throw new Error(message);
  }

  if (loginOrigin) {
    await storeResponseCookies(response);
  }

  let data: { ret?: unknown; html?: unknown };
  try {
    data = await response.json();
  } catch {
    const message = "登录响应解析失败";
    if (payload.notifyResult) {
      await flutterTools.showToast({ message, level: "error" });
    }
    throw new Error(message);
  }

  if (data.ret !== true) {
    const message = String(data.html ?? "") || "登录失败";
    if (payload.notifyResult) {
      await flutterTools.showToast({ message, level: "error" });
    }
    throw new Error(message);
  }

  if (payload.persistCredentials !== false) {
    memSet(CACHE_AUTH_MEM_KEY, "1");
    await Promise.all([
      saveConfigString(AUTH_ACCOUNT_CONFIG_KEY, account),
      saveConfigString(AUTH_PASSWORD_CONFIG_KEY, password),
    ]);
  }

  // 登录成功：事务 url 转正为 pin（b），cookie 落盘；attempt 只清内存。
  // pin+cookie 双持久化，重启后水合恢复，不再重登。
  memSet(CACHE_PIN_URL_MEM_KEY, baseUrl);
  memSet(CACHE_LOGIN_ATTEMPT_MEM_KEY, "");
  await pluginConfig.save(PERSIST_LOGIN_URL_KEY, baseUrl);
  await persistCookies();

  if (payload.notifyResult) {
    await flutterTools.showToast({
      message: "绅士漫画登录成功",
      level: "success",
    });
  }

  return {
    source: PLUGIN_ID,
    message: "绅士漫画登录成功",
    data: {
      account,
    },
  };
}

async function loginForInit(baseUrl: string): Promise<void> {
  // 登录强制要求滑块验证（无用户手势调登录必失败），init 时不再自动登录：
  // 登录态靠已持久化的 Cookie 复用，过期后由各业务接口抛 need-login，
  // 宿主引导用户去登录页手动过滑块登录。
  console.info(`[shenshi.init] skip auto login (slider required): ${baseUrl}`);
}

/**
 * pin 健康轻探：HEAD 级廉价验证（状态码 + 最多读一次 body）。
 * 健康 → init 测速只刷新候选列表，不切换有效域（不断钉）；
 * 不健康 → 清 pin/cookie 走全量测速 + 落盘 a。
 * 注意：isLoginRequiredPage 内部会 parse HTML，探针里先用字符串特征初筛，
 * 命中可疑串才走完整解析，避免每次 init 多一次 cheerio 开销。
 */
async function probePinnedUrl(pin: string) {
  const jar = readCookieHeaderSync();
  if (!pin || !jar) {
    return false;
  }
  try {
    const response = await requestText(normalizeUrl(LOGIN_PATH, pin), 5000, `${pin}/`);
    if (!response.ok) {
      return false;
    }
    const html = await response.text();
    if (!html.includes("login_form") && !html.includes("需要登錄") && !html.includes("需要登录")) {
      return true;
    }
    return !isLoginRequiredPage(html);
  } catch {
    return false;
  }
}

async function init(): Promise<InitResult> {
  if (!hydrated) {
    try {
      await ensureHydrated();
    } catch (error) {
      console.warn("[shenshi.init] hydrate failed, continue degraded", error);
    }
  }
  const rawLine = (await loadConfigString(LINE_CONFIG_KEY, MAIN_LINE)).trim();
  const resolvedLine = rawLine === BACKUP_LINE ? BACKUP_LINE : MAIN_LINE;
  const lineBase = resolvedLine === BACKUP_LINE ? BACKUP_BASE_URL : MAIN_BASE_URL;
  memSet(CACHE_LINE_MEM_KEY, resolvedLine);

  const pinned = normalizeBaseUrl(memGet(CACHE_PIN_URL_MEM_KEY));
  const pinHealthy = pinned ? await probePinnedUrl(pinned) : false;
  // pin 失效：清钉 + 清 cookie 落盘，后面走匿名测速。
  if (pinned && !pinHealthy) {
    memSet(CACHE_PIN_URL_MEM_KEY, "");
    memSet(CACHE_LOGIN_ATTEMPT_MEM_KEY, "");
    await clearCookies();
    await pluginConfig.save(PERSIST_LOGIN_URL_KEY, "");
  }
  const effectivePin = pinned && pinHealthy ? pinned : "";

  let baseUrl = effectivePin || normalizeBaseUrl(memGet(CACHE_ANON_URL_MEM_KEY)) || lineBase;
  let publishPage = "";
  let candidates: string[] = [];
  let availableUrls: string[] = [];

  try {
    const refreshed = await refreshSingleFlight(lineBase);
    publishPage = refreshed.publishPage;
    candidates = refreshed.candidates;
    availableUrls = refreshed.availableUrls;
    if (effectivePin) {
      // 钉住健康：测速只刷新候选列表 a，不切换有效域。
      memSet(CACHE_ANON_URL_MEM_KEY, refreshed.fastest);
      baseUrl = effectivePin;
    } else {
      baseUrl = refreshed.fastest || baseUrl;
      memSet(CACHE_ANON_URL_MEM_KEY, baseUrl);
      await pluginConfig.save(PERSIST_ANON_URL_KEY, baseUrl);
    }
    await cache.set(CACHE_BASE_URL_KEY, baseUrl);
    await cache.set(CACHE_PUBLISH_PAGE_KEY, publishPage);
    await cache.set(CACHE_CANDIDATE_URLS_KEY, JSON.stringify(candidates));
    await cache.set(CACHE_AVAILABLE_URLS_KEY, JSON.stringify(availableUrls));
  } catch {
    // 测速失败保留旧值（不断钉、删 a），降级用 pin/a/线路。
    baseUrl = effectivePin || normalizeBaseUrl(memGet(CACHE_ANON_URL_MEM_KEY)) || lineBase;
  }

  await loginForInit(baseUrl);

  return {
    source: PLUGIN_ID,
    data: {
      baseUrl,
      line: resolvedLine,
      publishPage,
      candidates,
      availableUrls,
    },
  };
}

function openSearchAction(keyword: string): OpenSearchAction {
  return {
    type: "openSearch",
    payload: {
      source: PLUGIN_ID,
      keyword,
      extern: {},
    },
  };
}

function decodeConfigString(raw: unknown, fallback = "") {
  if (raw === undefined || raw === null) {
    return fallback;
  }

  if (typeof raw === "object") {
    const map = raw as Record<string, unknown>;
    if (map.ok === true && "value" in map) {
      return decodeConfigString(map.value, fallback);
    }
    return fallback;
  }

  const text = String(raw);
  if (!text.trim()) {
    return fallback;
  }

  try {
    const parsed = JSON.parse(text.trim());
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as Record<string, unknown>).ok === true &&
      "value" in (parsed as Record<string, unknown>)
    ) {
      return decodeConfigString((parsed as Record<string, unknown>).value, fallback);
    }
    if (typeof parsed === "string" || typeof parsed === "number" || typeof parsed === "boolean") {
      return String(parsed);
    }
  } catch {
    // use raw text
  }
  return text;
}

async function saveConfigString(key: string, value: string) {
  await pluginConfig.save(key, decodeConfigString(value, ""));
}

async function loadConfigString(key: string, fallback = "") {
  const raw = await pluginConfig.load(key, fallback);
  return decodeConfigString(raw, fallback);
}

async function loadAuthAccount() {
  return loadConfigString(AUTH_ACCOUNT_CONFIG_KEY, "");
}

async function loadAuthPassword() {
  return loadConfigString(AUTH_PASSWORD_CONFIG_KEY, "");
}

type SaveSettingsPayload = {
  values?: Record<string, unknown>;
  value?: unknown;
} & Record<string, unknown>;

async function getInfo(): Promise<InfoContract> {
  return buildPluginInfo();
}

function buildCloudFavoriteUrl(baseUrl: string, page: number, folderId?: string) {
  const c = folderId && folderId !== "0" ? folderId : "0";
  if (page <= 1 && c === "0") {
    return normalizeUrl("/users-users_fav.html", baseUrl);
  }
  return normalizeUrl(`/users-users_fav-page-${page}-c-${c}.html`, baseUrl);
}

type FavoriteContinuation = {
  action: "add" | "removeFromTarget" | "move";
  comicId: string;
  currentFavorite: boolean;
  targetFolderId?: string;
  sourceFolderId?: string;
  sourceEntryId?: string;
};

async function fetchFavoriteDialog(
  comicId: string,
): Promise<{ baseUrl: string; folders: FavoriteFolder[] }> {
  const baseUrl = await resolveBaseUrl();
  const url = normalizeUrl(`/users-addfav-id-${comicId}.html`, baseUrl);
  const response = await requestText(url, 15000, `${baseUrl}/`);
  if (!response.ok) {
    throw new Error(`收藏夹请求失败(${response.status})`);
  }
  const html = await response.text();
  if (isLoginRequiredPage(html)) {
    throw unauthorizedError("请先登录账号密码");
  }
  return { baseUrl, folders: parseFavoriteFoldersFromDialog(html) };
}

async function fetchFavoritePage(
  baseUrl: string,
  page: number,
  folderId = "",
): Promise<FavoritePage> {
  const url = buildCloudFavoriteUrl(baseUrl, page, folderId);
  const response = await requestText(url, 15000, `${baseUrl}/`);
  if (!response.ok) {
    throw new Error(`收藏列表请求失败(${response.status})`);
  }
  const html = await response.text();
  if (isLoginRequiredPage(html)) {
    throw unauthorizedError("请先登录账号密码");
  }
  return {
    html,
    entries: parseFavoriteEntries(html, baseUrl),
    hasNext: hasNextFavoritePage(html),
  };
}

async function fetchFavoriteEntries(baseUrl: string, folderId = ""): Promise<FavoriteEntry[]> {
  const entries: FavoriteEntry[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const result = await fetchFavoritePage(baseUrl, page, folderId);
    entries.push(...result.entries);
    if (!result.hasNext) {
      break;
    }
  }
  return entries;
}

async function findFavoriteEntryInFolder(comicId: string, folderId: string): Promise<string> {
  const baseUrl = await resolveBaseUrl();
  const entries = await fetchFavoriteEntries(baseUrl, folderId);
  return entries.find((entry) => entry.comicId === comicId)?.entryId ?? "";
}

async function findAllFavoriteEntries(comicId: string): Promise<string[]> {
  const baseUrl = await resolveBaseUrl();
  // “全部”书架会列出账号下的全部收藏条目，避免为了取消收藏逐个请求每个分类。
  const entries = await fetchFavoriteEntries(baseUrl);
  const entryIds = new Set<string>();
  for (const entry of entries) {
    if (entry.comicId === comicId) {
      entryIds.add(entry.entryId);
    }
  }
  return Array.from(entryIds);
}

async function resolveFavoriteFolderId(
  target: { id?: string; name?: string } | undefined,
): Promise<string> {
  const id = String(target?.id ?? "").trim();
  if (id && id !== "0") {
    return id;
  }

  const name = String(target?.name ?? "").trim();
  if (!name) {
    return "";
  }
  const baseUrl = await resolveBaseUrl();
  const firstPage = await fetchFavoritePage(baseUrl, 1);
  return (
    parseFavoriteCategories(firstPage.html, baseUrl).find((category) => category.name === name)
      ?.id ?? ""
  );
}

async function deleteFavoriteEntry(entryId: string, baseUrl: string) {
  const url = normalizeUrl(`/users-fav_del-id-${entryId}.html`, baseUrl);
  const response = await requestText(url, 15000, `${baseUrl}/`);
  if (!response.ok) {
    throw new Error(`移除收藏失败(${response.status})`);
  }
  const html = await response.text();
  if (isLoginRequiredPage(html)) {
    throw unauthorizedError("请先登录账号密码");
  }
  if (!/刪除收藏成功|删除收藏成功/.test(html)) {
    throw new Error("移除收藏失败");
  }
}

function assertFormSuccess(result: FormResponse, fallbackMessage: string) {
  if (result.ret === false || result.ret === 0 || result.ret === "false") {
    const html = String(result.html ?? "");
    if (isLoginRequiredPage(html)) {
      throw unauthorizedError("请先登录账号密码");
    }
    throw new Error(stripHtml(html) || fallbackMessage);
  }
}

async function createFavoriteFolder(baseUrl: string, name: string): Promise<void> {
  const url = normalizeUrl("/users-favc_save-id.html", baseUrl);
  const result = await requestForm(url, { favc_name: name }, `${baseUrl}/`);
  assertFormSuccess(result, "创建收藏夹失败");
}

async function addFavoriteToFolder(
  baseUrl: string,
  comicId: string,
  folderId: string,
): Promise<void> {
  const url = normalizeUrl(`/users-save_fav-id-${comicId}.html`, baseUrl);
  const result = await requestForm(
    url,
    { favc_id: folderId },
    normalizeUrl(`/users-addfav-id-${comicId}.html`, baseUrl),
  );
  assertFormSuccess(result, "加入收藏夹失败");
}

function buildFavoriteFolderInput(
  folders: FavoriteFolder[],
  title: string,
  description: string,
): FavoriteWorkflowInput {
  return {
    type: "select",
    key: "favc_id",
    title,
    description,
    required: true,
    selection: "single",
    options: folders.map((folder) => ({
      id: folder.id,
      label: folder.name,
    })),
    allowCreate: true,
    createField: {
      key: "favc_name",
      type: "text",
      label: "新建书架名称",
      placeholder: "输入书架名称",
      required: true,
    },
  };
}

function encodeFavoriteContinuation(value: FavoriteContinuation) {
  return `${FAVORITE_CONTINUATION_PREFIX}${encodeURIComponent(JSON.stringify(value))}`;
}

function decodeFavoriteContinuation(value: string): FavoriteContinuation | null {
  const raw = String(value ?? "");
  if (!raw.startsWith(FAVORITE_CONTINUATION_PREFIX)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(
      decodeURIComponent(raw.slice(FAVORITE_CONTINUATION_PREFIX.length)),
    );
    const token = toStringMap(parsed);
    const action = token.action;
    if (
      (action !== "add" && action !== "removeFromTarget" && action !== "move") ||
      !String(token.comicId ?? "").trim()
    ) {
      return null;
    }
    return {
      action,
      comicId: String(token.comicId).trim(),
      currentFavorite: token.currentFavorite === true,
      targetFolderId: String(token.targetFolderId ?? "").trim() || undefined,
      sourceFolderId: String(token.sourceFolderId ?? "").trim() || undefined,
      sourceEntryId: String(token.sourceEntryId ?? "").trim() || undefined,
    };
  } catch {
    return null;
  }
}

function favoriteWorkflowFailure(
  action: FavoriteWorkflowStartPayload["action"],
  error: unknown,
): FavoriteWorkflowResult {
  return {
    status: "failed",
    favorited: action === "removeFromTarget" || action === "move",
    committed: false,
    message: error instanceof Error ? error.message : String(error),
    errorCode: "FAVORITE_WORKFLOW_FAILED",
  };
}

async function resolveFolderFromInteraction(
  comicId: string,
  interaction: FavoriteWorkflowContinuePayload["input"],
): Promise<{ baseUrl: string; folderId: string }> {
  const created = String(interaction.created ?? "").trim();
  const selected = typeof interaction.value === "string" ? interaction.value.trim() : "";
  if (created && selected) {
    throw new Error("不能同时选择已有书架和新建书架");
  }

  const dialog = await fetchFavoriteDialog(comicId);
  if (selected) {
    if (!dialog.folders.some((folder) => folder.id === selected)) {
      throw new Error("选择的书架不存在或已失效");
    }
    return { baseUrl: dialog.baseUrl, folderId: selected };
  }
  if (!created) {
    throw new Error("请选择已有书架，或输入新书架名称");
  }

  const previousIds = new Set(dialog.folders.map((folder) => folder.id));
  await createFavoriteFolder(dialog.baseUrl, created);
  const refreshed = await fetchFavoriteDialog(comicId);
  const folder =
    refreshed.folders.find(
      (candidate) => candidate.name === created && !previousIds.has(candidate.id),
    ) ?? refreshed.folders.find((candidate) => candidate.name === created);
  if (!folder) {
    throw new Error("书架创建成功，但未能获取新书架 ID");
  }
  return { baseUrl: refreshed.baseUrl, folderId: folder.id };
}

export async function startFavoriteAction(
  payload: FavoriteWorkflowStartPayload,
): Promise<FavoriteWorkflowResult> {
  const comicId = String(payload.comicId ?? "").trim();
  if (!comicId) {
    return favoriteWorkflowFailure(payload.action, new Error("comicId 不能为空"));
  }

  try {
    if (payload.action === "add") {
      const { folders } = await fetchFavoriteDialog(comicId);
      if (folders.length === 0) {
        const entryIds = await findAllFavoriteEntries(comicId);
        if (entryIds.length > 0) {
          return { status: "completed", favorited: true, committed: false };
        }
      }
      const hasFolders = folders.length > 0;
      return {
        status: "awaitingInput",
        favorited: false,
        committed: false,
        continuationToken: encodeFavoriteContinuation({
          action: "add",
          comicId,
          currentFavorite: false,
        }),
        input: buildFavoriteFolderInput(
          folders,
          hasFolders ? "加入书架" : "新建书架",
          hasFolders
            ? "请选择已有书架，或输入名称创建新书架后加入。"
            : "当前账号还没有书架，请输入名称新建书架，创建后会自动加入这本漫画。",
        ),
      };
    }

    if (payload.action === "removeAll") {
      const baseUrl = await resolveBaseUrl();
      const entryIds = await findAllFavoriteEntries(comicId);
      if (entryIds.length === 0) {
        return { status: "completed", favorited: false, committed: false };
      }
      const errors: string[] = [];
      for (const entryId of entryIds) {
        try {
          await deleteFavoriteEntry(entryId, baseUrl);
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
      if (errors.length > 0) {
        return {
          status: "partial",
          favorited: true,
          committed: true,
          message: `已移除 ${entryIds.length - errors.length} 个书架条目，但仍有 ${errors.length} 个失败`,
          errorCode: "REMOVE_ALL_PARTIAL",
        };
      }
      return { status: "completed", favorited: false, committed: true };
    }

    const targetFolderId = await resolveFavoriteFolderId(payload.context?.target);
    if (!targetFolderId) {
      throw new Error("缺少当前书架信息");
    }

    const sourceEntryId = await findFavoriteEntryInFolder(comicId, targetFolderId);
    if (!sourceEntryId) {
      throw new Error("当前书架中未找到这本漫画");
    }

    if (payload.action === "removeFromTarget") {
      return {
        status: "awaitingInput",
        favorited: true,
        committed: false,
        continuationToken: encodeFavoriteContinuation({
          action: "removeFromTarget",
          comicId,
          currentFavorite: true,
          targetFolderId,
          sourceEntryId,
        }),
        input: {
          type: "confirm",
          key: "confirmRemove",
          title: "从当前书架移除",
          description: "只移除当前书架中的漫画，不会直接清空其他书架。",
          required: true,
        },
      };
    }

    const { folders } = await fetchFavoriteDialog(comicId);
    return {
      status: "awaitingInput",
      favorited: true,
      committed: false,
      continuationToken: encodeFavoriteContinuation({
        action: "move",
        comicId,
        currentFavorite: true,
        sourceFolderId: targetFolderId,
        sourceEntryId,
      }),
      input: buildFavoriteFolderInput(
        folders.filter((folder) => folder.id !== targetFolderId),
        "移动到书架",
        "请选择目标书架，或输入名称创建新书架后移动。",
      ),
    };
  } catch (error) {
    return favoriteWorkflowFailure(payload.action, error);
  }
}

export async function continueFavoriteAction(
  payload: FavoriteWorkflowContinuePayload,
): Promise<FavoriteWorkflowResult> {
  const token = decodeFavoriteContinuation(payload.continuationToken);
  if (
    !token ||
    token.comicId !== String(payload.comicId ?? "").trim() ||
    token.action !== payload.action
  ) {
    return favoriteWorkflowFailure(payload.action, new Error("收藏工作流令牌无效或已过期"));
  }

  if (payload.input.cancelled) {
    return {
      status: "cancelled",
      favorited: token.currentFavorite,
      committed: false,
      message: "用户取消了收藏操作",
    };
  }

  try {
    if (token.action === "removeFromTarget") {
      if (payload.input.value !== true || !token.sourceEntryId) {
        throw new Error("必须确认从当前书架移除");
      }
      const baseUrl = await resolveBaseUrl();
      await deleteFavoriteEntry(token.sourceEntryId, baseUrl);
      const remaining = await findAllFavoriteEntries(token.comicId);
      return {
        status: "completed",
        favorited: remaining.length > 0,
        committed: true,
      };
    }

    const { baseUrl, folderId } = await resolveFolderFromInteraction(token.comicId, payload.input);
    if (token.action === "move") {
      if (!token.sourceFolderId || !token.sourceEntryId) {
        throw new Error("缺少原书架信息");
      }
      if (folderId === token.sourceFolderId) {
        return { status: "completed", favorited: true, committed: false };
      }
      await addFavoriteToFolder(baseUrl, token.comicId, folderId);
      try {
        await deleteFavoriteEntry(token.sourceEntryId, baseUrl);
      } catch (error) {
        return {
          status: "partial",
          favorited: true,
          committed: true,
          message: `已加入目标书架，但移除原书架失败：${
            error instanceof Error ? error.message : String(error)
          }`,
          errorCode: "MOVE_SOURCE_REMOVE_FAILED",
        };
      }
      return { status: "completed", favorited: true, committed: true };
    }

    await addFavoriteToFolder(baseUrl, token.comicId, folderId);
    return { status: "completed", favorited: true, committed: true };
  } catch (error) {
    return {
      ...favoriteWorkflowFailure(payload.action, error),
      favorited: token.currentFavorite,
    };
  }
}

type CloudFavoritePayload = {
  page?: number;
  folderId?: string;
  extern?: Record<string, unknown>;
};

async function getCloudFavoriteData(
  payload: CloudFavoritePayload = {},
): Promise<ComicPagedListContract> {
  const extern = toStringMap(payload.extern);
  const page = Math.max(1, Number(payload.page ?? extern.page ?? 1) || 1);
  const folderId = String(payload.folderId ?? extern.folderId ?? "").trim();

  if (!(await hasCredentials())) {
    throw unauthorizedError("请先登录账号密码");
  }

  const baseUrl = await resolveBaseUrl();
  const url = buildCloudFavoriteUrl(baseUrl, page, folderId);

  const loadPage = async (target: string) => {
    const response = await requestText(target, 15000, `${baseUrl}/`);
    if (!response.ok) {
      throw new Error(`收藏请求失败(${response.status})`);
    }
    return response.text();
  };

  const html = await loadPage(url);
  if (isLoginRequiredPage(html)) {
    // 登录强制滑块，不再自动登录：清钉住+重测速后抛 need-login，
    // 宿主引导用户去登录页手动登录，成功后钉住新 url。
    await throwLoginExpired("请先登录账号密码");
  }
  const items = parseFavoriteComics(html, baseUrl);
  const hasNext = hasNextFavoritePage(html);

  return {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "cloudFavoriteFeed",
      card: "comicGrid",
    },
    data: {
      items,
      hasReachedMax: !hasNext,
    },
  };
}

async function getCloudFavoriteFilterBundle(
  payload: CloudFavoritePayload = {},
): Promise<FilterBundleContract> {
  if (!(await hasCredentials())) {
    throw unauthorizedError("请先登录账号密码");
  }

  const baseUrl = await resolveBaseUrl();
  const url = buildCloudFavoriteUrl(baseUrl, 1, "");

  const loadPage = async () => {
    const response = await requestText(url, 15000, `${baseUrl}/`);
    if (!response.ok) {
      throw new Error(`收藏分类请求失败(${response.status})`);
    }
    return response.text();
  };

  const html = await loadPage();
  if (isLoginRequiredPage(html)) {
    await throwLoginExpired("请先登录账号密码");
  }
  const categories = parseFavoriteCategories(html, baseUrl);

  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "filter",
      title: "分类",
      fields: [
        {
          key: "folderId",
          kind: "choice",
          label: "收藏夹",
          options: categories.map((cat) => ({
            label: cat.name,
            value: cat.id,
            result: {
              core: { folderId: cat.id },
              extern: { folderId: cat.id },
            },
          })),
        },
      ],
    },
    data: {
      values: {
        folderId: String(payload.folderId ?? ""),
      },
    },
  };
}

async function getCloudFavoriteSceneBundle(): Promise<ComicListSceneBundleContract> {
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "comicListSceneBundle",
    },
    data: {
      scene: {
        title: "云端收藏",
        source: PLUGIN_ID,
        body: {
          type: "pluginPagedComicList",
          request: {
            fnPath: "getCloudFavoriteData",
            core: {},
            extern: {},
          },
        },
        filter: {
          fnPath: "getCloudFavoriteFilterBundle",
          core: {},
          extern: {},
        },
      },
    },
  };
}

type RankingPayload = {
  page?: number;
  type?: string;
  cate?: string;
  extern?: Record<string, unknown>;
};

function buildRankingUrl(baseUrl: string, page: number, type: string, cate?: string) {
  if (page <= 1 && !cate) {
    return normalizeUrl(`/albums-favorite_ranking-type-${type}.html`, baseUrl);
  }
  if (page <= 1 && cate) {
    return normalizeUrl(`/albums-favorite_ranking-type-${type}-cate-${cate}.html`, baseUrl);
  }
  if (!cate) {
    return normalizeUrl(`/albums-favorite_ranking-page-${page}-type-${type}.html`, baseUrl);
  }
  return normalizeUrl(
    `/albums-favorite_ranking-page-${page}-type-${type}-cate-${cate}.html`,
    baseUrl,
  );
}

async function getRankingData(payload: RankingPayload = {}): Promise<ComicPagedListContract> {
  const extern = toStringMap(payload.extern);
  const page = Math.max(1, Number(payload.page ?? extern.page ?? 1) || 1);
  const type = String(extern.type ?? "week").trim() || "week";
  const cate = String(extern.cate ?? "").trim();

  const baseUrl = await resolveBaseUrl();

  const url = buildRankingUrl(baseUrl, page, type, cate);
  const response = await requestText(url, 15000, `${baseUrl}/`);
  if (!response.ok) {
    throw new Error(`排行请求失败(${response.status})`);
  }
  const html = await response.text();
  const items = parseGalleryItems(html, baseUrl);
  const hasNext = hasNextFavoritePage(html);

  return {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "rankingFeed",
      card: "comicGrid",
    },
    data: {
      items,
      hasReachedMax: !hasNext,
    },
  };
}

async function getRankingFilterBundle(payload: RankingPayload = {}): Promise<FilterBundleContract> {
  const baseUrl = await resolveBaseUrl();

  const cached = await cache.get(CACHE_RANKING_FILTER_KEY, null);
  if (
    cached &&
    typeof cached === "object" &&
    Array.isArray((cached as Record<string, unknown>).categories) &&
    Array.isArray((cached as Record<string, unknown>).types)
  ) {
    const { categories, types } = cached as {
      categories: FilterOption[];
      types: ReturnType<typeof parseRankingTypes>;
    };
    return {
      source: PLUGIN_ID,
      scheme: {
        version: "1.0.0",
        type: "filter",
        title: "筛选排行",
        fields: [
          { key: "type", kind: "choice", label: "时间", options: types },
          {
            key: "cate",
            kind: "choice",
            label: "分类",
            options: categories,
          },
        ],
      },
      data: {
        values: {
          type: String(payload.type ?? "week"),
          cate: String(payload.cate ?? ""),
        },
      },
    };
  }

  const url = normalizeUrl("/albums-favorite_ranking-type-week.html", baseUrl);
  const response = await requestText(url, 15000, `${baseUrl}/`);
  if (!response.ok) {
    throw new Error(`排行分类请求失败(${response.status})`);
  }
  const html = await response.text();
  const categories = parseRankingCategories(html);
  const types = parseRankingTypes(html);
  await cache.set(CACHE_RANKING_FILTER_KEY, { categories, types });

  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "filter",
      title: "筛选排行",
      fields: [
        { key: "type", kind: "choice", label: "时间", options: types },
        {
          key: "cate",
          kind: "choice",
          label: "分类",
          options: categories,
        },
      ],
    },
    data: {
      values: {
        type: String(payload.type ?? "week"),
        cate: String(payload.cate ?? ""),
      },
    },
  };
}

async function getRankingSceneBundle(): Promise<ComicListSceneBundleContract> {
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "comicListSceneBundle",
    },
    data: {
      scene: {
        title: "收藏排行",
        source: PLUGIN_ID,
        body: {
          type: "pluginPagedComicList",
          request: {
            fnPath: "getRankingData",
            core: {},
            extern: {},
          },
        },
        filter: {
          fnPath: "getRankingFilterBundle",
          core: {},
          extern: {},
        },
      },
    },
  };
}

const CACHE_RECENT_FILTER_KEY = "wnacg.recent.filter";

type RecentPayload = {
  page?: number;
  cate?: string;
  extern?: Record<string, unknown>;
};

function buildRecentUrl(baseUrl: string, page: number, cate?: string) {
  if (page <= 1 && !cate) {
    return normalizeUrl("/albums.html", baseUrl);
  }
  if (page <= 1 && cate) {
    return normalizeUrl(`/albums-index-cate-${cate}.html`, baseUrl);
  }
  if (!cate) {
    return normalizeUrl(`/albums-index-page-${page}.html`, baseUrl);
  }
  return normalizeUrl(`/albums-index-page-${page}-cate-${cate}.html`, baseUrl);
}

async function getRecentData(payload: RecentPayload = {}): Promise<ComicPagedListContract> {
  const extern = toStringMap(payload.extern);
  const page = Math.max(1, Number(payload.page ?? extern.page ?? 1) || 1);
  const cate = String(payload.cate ?? extern.cate ?? "").trim();

  const baseUrl = await resolveBaseUrl();

  const url = buildRecentUrl(baseUrl, page, cate);
  const response = await requestText(url, 15000, `${baseUrl}/`, true);
  if (!response.ok) {
    throw new Error(`最新请求失败(${response.status})`);
  }
  const html = await response.text();
  const items = parseRecentComics(html, baseUrl);
  const hasNext = hasNextRecentPage(html);

  return {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "recentFeed",
      card: "comicGrid",
    },
    data: {
      items,
      hasReachedMax: !hasNext,
    },
  };
}

async function getRecentFilterBundle(payload: RecentPayload = {}): Promise<FilterBundleContract> {
  const baseUrl = await resolveBaseUrl();

  const cached = await cache.get(CACHE_RECENT_FILTER_KEY, null);
  if (
    cached &&
    typeof cached === "object" &&
    Array.isArray((cached as Record<string, unknown>).categories)
  ) {
    const { categories } = cached as { categories: FilterOption[] };
    return {
      source: PLUGIN_ID,
      scheme: {
        version: "1.0.0",
        type: "filter",
        title: "筛选最新",
        fields: [
          {
            key: "cate",
            kind: "choice",
            label: "分类",
            options: categories,
          },
        ],
      },
      data: {
        values: {
          cate: String(payload.cate ?? ""),
        },
      },
    };
  }

  const url = normalizeUrl("/albums.html", baseUrl);
  const response = await requestText(url, 15000, `${baseUrl}/`, true);
  if (!response.ok) {
    throw new Error(`最新分类请求失败(${response.status})`);
  }
  const html = await response.text();
  const categories = parseRecentCategories(html);
  await cache.set(CACHE_RECENT_FILTER_KEY, { categories });

  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "filter",
      title: "筛选最新",
      fields: [
        {
          key: "cate",
          kind: "choice",
          label: "分类",
          options: categories,
        },
      ],
    },
    data: {
      values: {
        cate: String(payload.cate ?? ""),
      },
    },
  };
}

async function getRecentSceneBundle(): Promise<ComicListSceneBundleContract> {
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "comicListSceneBundle",
    },
    data: {
      scene: {
        title: "最新",
        source: PLUGIN_ID,
        body: {
          type: "pluginPagedComicList",
          request: {
            fnPath: "getRecentData",
            core: {},
            extern: {},
          },
        },
        filter: {
          fnPath: "getRecentFilterBundle",
          core: {},
          extern: {},
        },
      },
    },
  };
}

async function searchComic(payload: SearchComicPayload = {}): Promise<SearchResultContract> {
  const extern = toStringMap(payload.extern);
  const page = Math.max(1, Number(payload.page ?? 1) || 1);
  const keyword = String(payload.keyword ?? extern.keyword ?? "").trim();
  if (!keyword) {
    throw new Error("keyword 不能为空");
  }

  const baseUrl = await resolveBaseUrl();

  const externUrl = String(extern.url ?? "").trim();
  const useExternUrl = externUrl.startsWith("http://") || externUrl.startsWith("https://");

  const searchUrl = useExternUrl
    ? (() => {
        try {
          const url = new URL(externUrl);
          url.searchParams.set("p", String(page));
          if (!url.searchParams.get("q")) {
            url.searchParams.set("q", keyword);
          }
          return url.toString();
        } catch {
          return buildSearchUrl(baseUrl, keyword, page);
        }
      })()
    : buildSearchUrl(baseUrl, keyword, page);

  const response = await requestText(searchUrl, 15000);
  if (!response.ok) {
    throw new Error(`搜索请求失败(${response.status})`);
  }
  const usedBaseUrl = getUrlOrigin(response.url) || baseUrl;

  const html = await response.text();
  const items = parseGalleryItems(html, usedBaseUrl);
  const maxPage = Math.max(page, parseSearchMaxPage(html));
  const paging = {
    page,
    pages: maxPage,
    total: items.length,
    hasReachedMax: page >= maxPage,
  };

  return {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "searchResult",
      source: PLUGIN_ID,
      list: "comicGrid",
    },
    data: {
      paging,
      items,
    },
    paging,
    items,
  } satisfies SearchResultContract;
}

const SERIES_INDEX_MAX_PAGES = 50;

async function fetchAllSeriesChapters(
  comicId: string,
  baseUrl: string,
  firstPageHtml: string,
): Promise<SeriesChapter[]> {
  const seen: Record<string, true> = {};
  const merged: SeriesChapter[] = [];
  let pageHtml = firstPageHtml;
  let page = 1;
  for (;;) {
    for (const chapter of parseSeriesChapters(pageHtml, baseUrl, comicId)) {
      if (seen[chapter.aid]) {
        continue;
      }
      seen[chapter.aid] = true;
      merged.push(chapter);
    }
    const { totalChapters } = parseSeriesIndexPagination(pageHtml, page);
    if (totalChapters > 0 && merged.length >= totalChapters) {
      break;
    }
    if (page >= SERIES_INDEX_MAX_PAGES) {
      break;
    }
    if (!hasNextSeriesIndexPage(pageHtml, comicId, page)) {
      break;
    }
    page += 1;
    const pageResponse = await requestText(buildSeriesIndexUrl(baseUrl, comicId, page), 15000);
    if (!pageResponse.ok) {
      throw new Error(`章节分页请求失败(${pageResponse.status})`);
    }
    pageHtml = await pageResponse.text();
  }
  merged.sort((a, b) => Number(a.aid) - Number(b.aid));
  merged.forEach((chapter, index) => {
    chapter.order = index + 1;
  });
  return merged;
}

async function getComicDetail(payload: ComicDetailPayload = {}): Promise<ComicDetailContract> {
  const comicId = String(payload.comicId ?? "").trim();
  if (!comicId) {
    throw new Error("comicId 不能为空");
  }
  const detailExtern = toStringMap(payload.extern);
  const favoriteEntryId = String(detailExtern.favoriteEntryId ?? "").trim();
  const baseUrl = await resolveBaseUrl();

  const detailUrl = normalizeUrl(`/photos-index-aid-${comicId}.html`, baseUrl);
  const response = await requestText(detailUrl, 15000);
  if (!response.ok) {
    throw new Error(`详情请求失败(${response.status})`);
  }

  const usedBaseUrl = getUrlOrigin(response.url) || baseUrl;
  const html = await response.text();
  const {
    title,
    coverUrl,
    description: descriptionText,
    pageCount,
    tags,
    categories,
    uploadDate,
    firstViewUrl,
    albumIndexUrl,
    isFavorite,
    favoriteEntryId: resolvedFavoriteEntryId,
  } = parseComicDetailPage(html, usedBaseUrl, comicId, favoriteEntryId);

  // 合集章节可能跨索引分页(新格式 /photos-index-aid-{aid}-page-{n}.html),
  // 聚合全部的分頁后再回退单话。
  const seriesChapters = await fetchAllSeriesChapters(comicId, usedBaseUrl, html);
  // 合集索引页没有頁數标签和预览首图,汇总各话页数并回退到第一话。
  const resolvedPageCount =
    seriesChapters.length > 0
      ? seriesChapters.reduce((sum, chapter) => sum + chapter.pageCount, 0) || pageCount
      : pageCount;
  const resolvedFirstViewUrl = firstViewUrl || seriesChapters[0]?.slideUrl || "";
  const normalizedInfo = {
    id: comicId,
    name: title,
    description: descriptionText,
    addtime: uploadDate,
    total_views: "0",
    likes: "0",
    comment_total: "0",
    tags,
    liked: false,
    is_favorite: isFavorite,
    series:
      seriesChapters.length > 0
        ? seriesChapters.map((chapter) => ({
            id: chapter.id,
            name: chapter.name,
            order: chapter.order,
            rawOrder: chapter.order,
            aid: chapter.aid,
            sid: chapter.sid,
            slideUrl: chapter.slideUrl,
            pageCount: chapter.pageCount,
          }))
        : [
            {
              id: "ep-1",
              name: `全1话${pageCount > 0 ? `（${pageCount}P）` : ""}`,
              order: 1,
              rawOrder: 1,
              aid: comicId,
              sid: comicId,
              slideUrl: "",
              pageCount,
            },
          ],
    cover: coverUrl,
    pageCount: resolvedPageCount,
    detailUrl: albumIndexUrl,
    albumIndexUrl,
    firstViewUrl: resolvedFirstViewUrl,
    categories,
  };

  const normal = {
    comicInfo: {
      id: String(normalizedInfo.id),
      title: normalizedInfo.name,
      titleMeta: [
        createActionItem(`分類：${normalizedInfo.categories.join("／") || "未知"}`),
        createActionItem(`頁數：${normalizedInfo.pageCount || "?"}P`),
        createActionItem(`更新：${normalizedInfo.addtime || "unknown"}`),
        createActionItem(`標籤：${normalizedInfo.tags.length}`),
        createActionItem(`章節：${normalizedInfo.series.length}`),
        createActionItem(`车号：${normalizedInfo.id}`),
      ],
      creator: null,
      description: normalizedInfo.description,
      cover: createImage({
        id: String(normalizedInfo.id),
        url: normalizedInfo.cover || NOT_FOUND_IMAGE_URL,
        name: `${normalizedInfo.id}.jpg`,
        path: `comic/${normalizedInfo.id}/cover.jpg`,
        extern: {
          detailUrl: normalizedInfo.detailUrl,
          albumIndexUrl: normalizedInfo.albumIndexUrl,
          firstViewUrl: normalizedInfo.firstViewUrl,
        },
      }),
      metadata: [
        createMetadataActionList("tags", "标签", normalizedInfo.tags, (item) =>
          createActionItem(item, openSearchAction(item)),
        ),
        createMetadataActionList("categories", "分類", normalizedInfo.categories, (item) =>
          createActionItem(item, openSearchAction(item)),
        ),
      ],
      extern: {
        detailUrl: normalizedInfo.detailUrl,
        albumIndexUrl: normalizedInfo.albumIndexUrl,
        firstViewUrl: normalizedInfo.firstViewUrl,
        ...(resolvedFavoriteEntryId ? { favoriteEntryId: resolvedFavoriteEntryId } : {}),
      },
    },
    preview: {
      enabled: true,
    },
    eps: normalizedInfo.series.map((item) => ({
      id: String(item.id),
      requestId: String(item.id),
      logicalKey: String(item.id),
      storageChapterId: String(item.id),
      name: String(item.name),
      order: Number(item.order),
      extern: {
        sort: Number(item.rawOrder),
        aid: String(item.aid ?? item.id),
        sid: String(item.sid ?? comicId),
        ...(item.slideUrl ? { slideUrl: String(item.slideUrl) } : {}),
        ...(Number(item.pageCount ?? 0) > 0 ? { pageCount: Number(item.pageCount) } : {}),
      },
    })),
    recommend: [],
    totalViews: Number(normalizedInfo.total_views),
    totalLikes: Number(normalizedInfo.likes),
    totalComments: Number(normalizedInfo.comment_total),
    isFavourite: normalizedInfo.is_favorite,
    isLiked: normalizedInfo.liked,
    allowComments: false,
    allowCommentsReason: "绅士漫画暂不支持评论",
    allowLike: false,
    allowLikeReason: "绅士漫画暂不支持点赞",
    allowCollected: true,
    allowDownload: true,
    extern: {},
  };

  const scheme = {
    version: "1.0.0" as const,
    type: "comicDetail" as const,
    source: PLUGIN_ID,
  };

  const data = {
    normal,
    raw: {
      comicInfo: normalizedInfo,
      series: normalizedInfo.series,
    },
  };

  const result: ComicDetailContract = {
    source: PLUGIN_ID,
    comicId,
    extern: payload.extern ?? null,
    scheme,
    data,
  };

  return result;
}

async function getPreview(payload: PreviewPayload = {}): Promise<PreviewContentContract> {
  const comicId = String(payload.comicId ?? "").trim();
  if (!comicId) {
    throw new Error("comicId 不能为空");
  }

  const page = Math.max(1, Math.floor(Number(payload.page) || 1));
  const baseUrl = await resolveBaseUrl();

  const indexPath =
    page === 1
      ? `/photos-index-aid-${comicId}.html`
      : `/photos-index-page-${page}-aid-${comicId}.html`;
  const indexUrl = normalizeUrl(indexPath, baseUrl);
  const response = await requestText(indexUrl, 15000);
  if (!response.ok) {
    throw new Error(`预览请求失败(${response.status})`);
  }

  const usedBaseUrl = getUrlOrigin(response.url) || baseUrl;
  const html = await response.text();
  const seriesChapters = parseSeriesChapters(html, usedBaseUrl, comicId);
  // 合集页本身没有预览图,回退到第一话的索引页取预览。
  const previewAid = seriesChapters.length > 0 ? seriesChapters[0]?.aid : undefined;
  const previewHtml =
    previewAid && previewAid !== comicId
      ? await (async () => {
          const chapterIndexUrl = normalizeUrl(
            page === 1
              ? `/photos-index-aid-${previewAid}.html`
              : `/photos-index-page-${page}-aid-${previewAid}.html`,
            usedBaseUrl,
          );
          const chapterResponse = await requestText(chapterIndexUrl, 15000);
          if (!chapterResponse.ok) {
            throw new Error(`预览请求失败(${chapterResponse.status})`);
          }
          return chapterResponse.text();
        })()
      : html;
  const items = parsePhotoIndexPreviewItems(previewHtml, usedBaseUrl, comicId, page);
  const pages = parsePhotoIndexMaxPage(previewHtml, page);
  const total = parsePhotoIndexTotalCount(previewHtml);
  const hasNextPage = hasPhotoIndexNextPage(previewHtml, previewAid ?? comicId, page);

  return {
    source: PLUGIN_ID,
    comicId,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "previewContent",
      source: PLUGIN_ID,
    },
    data: {
      preview: {
        items: items.map((item) => ({
          id: item.id,
          name: item.name,
          url: item.thumbnailUrl,
          path: `comic/${comicId}/preview/${item.id}.webp`,
          extern: item.viewUrl ? { viewUrl: item.viewUrl } : {},
        })),
        paging: {
          page,
          pages: hasNextPage ? pages : page,
          total,
          hasReachedMax: !hasNextPage || page >= pages,
        },
      },
    },
  };
}

async function getReadSnapshot(payload: ReadSnapshotPayload = {}): Promise<ReadSnapshotContract> {
  const comicId = String(payload.comicId ?? "").trim();
  if (!comicId) {
    throw new Error("comicId 不能为空");
  }
  const detail = await getComicDetail({ comicId, extern: payload.extern });
  const normal = toStringMap(toStringMap(detail.data).normal);
  const comicInfo = toStringMap(normal.comicInfo);
  const comicInfoRaw = toStringMap(toStringMap(detail.data).raw).comicInfo;
  const detailInfo = toStringMap(comicInfoRaw);
  const detailUrl = String(detailInfo.detailUrl ?? "").trim();
  const resolvedBaseUrl = await resolveBaseUrl();
  const baseUrl = detailUrl
    ? (() => {
        try {
          return new URL(detailUrl).origin;
        } catch {
          return resolvedBaseUrl;
        }
      })()
    : resolvedBaseUrl;
  const eps = (Array.isArray(normal.eps) ? normal.eps : [])
    .map((item) => toStringMap(item))
    .filter((item) => String(item.id ?? "").trim().length > 0);
  const rawSeries = (
    Array.isArray(toStringMap(toStringMap(detail.data).raw).series)
      ? (toStringMap(toStringMap(detail.data).raw).series as unknown[])
      : []
  ).map((item) => toStringMap(item));
  const requestedRaw = String(payload.chapterId ?? "").trim();
  // 兼容旧缓存:老版本单话快照固定请求 ep-1,合集下映射到第一话 aid。
  const requestedChapterId =
    requestedRaw === "ep-1" && eps.length > 0 && eps[0]?.id !== "ep-1"
      ? String(eps[0]?.id ?? requestedRaw)
      : requestedRaw;
  // 合集页章节 id 即子话 aid;单话兼容页仍走 ep-1 虚拟章节。
  const chapterId = requestedChapterId || (eps.length > 0 ? String(eps[0]?.id ?? "ep-1") : "ep-1");
  const chapterCacheKey = `${CACHE_CHAPTER_PREFIX}${encodeURIComponent(
    comicId,
  )}:${encodeURIComponent(chapterId)}`;
  const cachedSnapshot = await cache.get<ReadSnapshotContract | null>(chapterCacheKey, null);
  if (cachedSnapshot?.data?.chapter?.pages) {
    return {
      ...cachedSnapshot,
      extern: payload.extern ?? cachedSnapshot.extern ?? null,
    };
  }
  const matchedEp = eps.find((item) => String(item.id) === chapterId);
  const matchedRaw = rawSeries.find((item) => String(item.id ?? "") === chapterId);
  const matchedExtern = toStringMap(matchedEp?.extern);
  const itemAid = String(matchedExtern.aid ?? matchedRaw?.aid ?? chapterId).trim() || chapterId;
  const itemSid = String(matchedExtern.sid ?? matchedRaw?.sid ?? comicId).trim() || comicId;
  const itemCacheKey = `${CACHE_ITEM_PREFIX}${encodeURIComponent(
    comicId,
  )}:${encodeURIComponent(chapterId)}`;
  let pageUrls: string[] | null = null;
  const cachedItem = await cache.get(itemCacheKey, null);
  if (Array.isArray(cachedItem)) {
    pageUrls = cachedItem as string[];
  }
  if (!pageUrls) {
    const itemUrl =
      itemAid === itemSid || chapterId === "ep-1"
        ? normalizeUrl(`/photos-item-aid-${itemAid}.html`, baseUrl)
        : normalizeUrl(`/photos-item-aid-${itemAid}-sid-${itemSid}.html`, baseUrl);
    const itemResponse = await requestText(itemUrl, 15000, `${baseUrl}/`);
    if (!itemResponse.ok) {
      throw new Error(`获取图片数据失败(${itemResponse.status})`);
    }
    const itemHtml = await itemResponse.text();
    pageUrls = parsePhotoItemPageUrls(itemHtml, itemResponse.url || itemUrl);
    await cache.set(itemCacheKey, pageUrls);
  }
  const pages: ChapterPage[] = pageUrls.map((imageUrl, index) => ({
    id: String(index + 1),
    name: String(index + 1),
    path: `comic/${comicId}/${chapterId}/${index + 1}.jpg`,
    url: upgradeToHttps(imageUrl),
    extern: { order: index + 1 },
  }));
  const chapters = eps.map((item, index) => ({
    id: String(item.id),
    name: String(item.name ?? item.id),
    order: Number(item.order ?? index + 1) || index + 1,
    extern: toStringMap(item.extern),
  }));
  const activeChapter = chapters.find((item) => item.id === chapterId) ?? {
    id: chapterId,
    name: String(matchedEp?.name ?? `全1话（${pages.length}P）`),
    order: Number(matchedEp?.order ?? 1) || 1,
    extern: matchedExtern,
  };
  const snapshot: ReadSnapshotContract = {
    source: PLUGIN_ID,
    extern: payload.extern ?? null,
    data: {
      comic: {
        id: String(comicInfo.id ?? comicId),
        source: PLUGIN_ID,
        title: String(comicInfo.title ?? ""),
        extern: toStringMap(comicInfo.extern),
      },
      chapter: {
        id: activeChapter.id,
        requestId: activeChapter.id,
        logicalKey: activeChapter.id,
        storageChapterId: activeChapter.id,
        name: activeChapter.name,
        order: activeChapter.order,
        pages,
        extern: activeChapter.extern,
      },
      chapters,
    },
  };
  await cache.set(chapterCacheKey, snapshot);
  return snapshot;
}

async function fetchImageBytes({
  url = "",
  timeoutMs = 30000,
  extern: _extern = {},
}: FetchImageBytesPayload = {}): Promise<Uint8Array<ArrayBufferLike>> {
  const targetUrl = String(url).trim();
  if (!targetUrl || targetUrl === NOT_FOUND_IMAGE_URL) {
    throw new Error("url 不能为空");
  }

  const userAgent = await getOrCreateUserAgent();
  const resolvedTimeout = Math.max(0, Number(timeoutMs) || 30000);
  const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
  const timer = controller
    ? setTimeout(() => {
        controller.abort();
      }, resolvedTimeout)
    : undefined;

  let response: Response;
  try {
    response = await fetch(targetUrl, {
      method: "GET",
      headers: {
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        "User-Agent": userAgent,
      },
      signal: controller?.signal,
    });
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }

  if (!response.ok) {
    throw new Error(`图片请求失败(${response.status})`);
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength === 0) {
    throw new Error("图片数据为空");
  }

  return bytes;
}

async function saveSettings(payload: SaveSettingsPayload = {}) {
  const payloadMap = toStringMap(payload);
  const values = toStringMap(payloadMap.values);
  const keys = new Set<string>([...Object.keys(payloadMap), ...Object.keys(values)]);

  for (const key of keys) {
    if (key === "values" || key === "value") continue;
    const rawValue =
      values[key] ??
      payloadMap[key] ??
      ([AUTH_ACCOUNT_CONFIG_KEY, AUTH_PASSWORD_CONFIG_KEY].includes(key)
        ? payloadMap.value
        : undefined);
    if (rawValue === undefined) continue;
    if (rawValue === undefined) continue;
    await saveConfigString(key, String(rawValue ?? ""));
    if (key === LINE_CONFIG_KEY) {
      // 线路都换了：内存 a/b/attempt/cookie/线路镜像一并作废并落盘清空，
      // 下次 init/登录重建；旧进程缓存键保留兼容，不再读取。
      memSet(CACHE_ANON_URL_MEM_KEY, "");
      memSet(CACHE_PIN_URL_MEM_KEY, "");
      memSet(CACHE_LOGIN_ATTEMPT_MEM_KEY, "");
      memSet(CACHE_LINE_MEM_KEY, "");
      await clearCookies();
      await pluginConfig.save(PERSIST_LOGIN_URL_KEY, "");
      await pluginConfig.save(PERSIST_ANON_URL_KEY, "");
      lineInFlight = null;
    }
  }

  // 账密只保存不登录：登录强制滑块，这里无用户手势调登录必失败；
  // 提示用户去登录页手动过滑块登录（成功后钉住 url）。
  const nextAccount = await loadAuthAccount();
  const nextPassword = await loadAuthPassword();
  memSet(CACHE_AUTH_MEM_KEY, nextAccount && nextPassword.trim() ? "1" : "");
  if (nextAccount && nextPassword.trim()) {
    await flutterTools.showToast({
      message: "账号已保存，请前往登录页完成滑块登录",
      level: "info",
    });
  }

  return { ok: true };
}

async function getSettingsBundle(): Promise<SettingsBundleContract> {
  const [account, password, line] = await Promise.all([
    loadAuthAccount(),
    loadAuthPassword(),
    loadConfigString(LINE_CONFIG_KEY, MAIN_LINE),
  ]);
  const resolvedLine = line.trim() === BACKUP_LINE ? BACKUP_LINE : MAIN_LINE;
  const legacyHost = await isLegacyHost();
  const sections: SettingsBundleContract["scheme"]["sections"] = [
    {
      id: "line",
      title: "线路",
      fields: [
        {
          key: LINE_CONFIG_KEY,
          kind: "choice",
          label: "线路",
          fnPath: "saveSettings",
          options: [
            { label: "主线路", value: MAIN_LINE },
            { label: "备用线路", value: BACKUP_LINE },
          ],
        },
      ],
    },
    ...(legacyHost
      ? ([
          {
            id: "account",
            title: "账号",
            fields: [
              {
                key: AUTH_ACCOUNT_CONFIG_KEY,
                kind: "text",
                label: "账号",
                fnPath: "saveSettings",
              },
              {
                key: AUTH_PASSWORD_CONFIG_KEY,
                kind: "password",
                label: "密码",
                fnPath: "saveSettings",
              },
            ],
          },
        ] as SettingsBundleContract["scheme"]["sections"])
      : []),
  ];
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "settings",
      sections,
    },
    data: {
      canShowUserInfo: false,
      values: {
        [LINE_CONFIG_KEY]: resolvedLine,
        ...(legacyHost
          ? {
              [AUTH_ACCOUNT_CONFIG_KEY]: account,
              [AUTH_PASSWORD_CONFIG_KEY]: password,
            }
          : {}),
      },
      canLogin: true,
    },
  };
}

// ---------------------------------------------------------------------------
// getChapter — 章节内容（下载场景）
// ---------------------------------------------------------------------------

async function getChapter(payload: ChapterPayload = {}): Promise<ChapterContentContract> {
  const comicId = String(payload.comicId ?? "").trim();
  if (!comicId) throw new Error("comicId 不能为空");
  const requestedChapterId = String(payload.chapterId ?? "").trim();

  const snapshot = await getReadSnapshot({
    comicId,
    ...(requestedChapterId ? { chapterId: requestedChapterId } : {}),
    extern: payload.extern,
  });

  const chapters = snapshot.data.chapters as ChapterSummary[];
  const chapterId = snapshot.data.chapter.id;

  return {
    source: PLUGIN_ID,
    comicId,
    chapterId,
    extern: payload.extern ?? null,
    scheme: {
      version: "1.0.0",
      type: "chapterContent",
      source: PLUGIN_ID,
    },
    data: {
      comic: {
        id: comicId,
        source: PLUGIN_ID,
        title: snapshot.data.comic.title,
        extern: snapshot.data.comic.extern,
      },
      chapter: snapshot.data.chapter,
      chapters,
    },
  };
}

// ---------------------------------------------------------------------------
// getCapabilitiesBundle — 设置页操作区段
// ---------------------------------------------------------------------------

async function getCapabilitiesBundle(): Promise<CapabilitiesBundleContract> {
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "capabilities",
      actions: [],
    },
    data: {},
  };
}

async function getPluginHomePagesBundle(): Promise<PluginHomePagesBundleContract> {
  const tabs: PluginHomeTab[] = [
    { id: "ranking", title: "排行", scene: buildRankingScene() },
    { id: "recent", title: "最新", scene: buildRecentScene() },
  ];
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "homePagesBundle",
    },
    data: { tabs },
  };
}

async function getPluginCloudFavoritePagesBundle(): Promise<PluginCloudFavoritePagesBundleContract> {
  const tabs: PluginHomeTab[] = [
    {
      id: "cloudFavorite",
      title: "云端收藏",
      scene: buildCloudFavoriteScene(),
    },
  ];
  return {
    source: PLUGIN_ID,
    scheme: {
      version: "1.0.0",
      type: "cloudFavoritePagesBundle",
    },
    data: { tabs },
  };
}

export default {
  init,
  getInfo,
  searchComic,
  getComicDetail,
  getPreview,
  getChapter,
  getReadSnapshot,
  fetchImageBytes,

  startFavoriteAction,
  continueFavoriteAction,

  getCloudFavoriteData,
  getCloudFavoriteFilterBundle,
  getCloudFavoriteSceneBundle,

  getRankingData,
  getRankingFilterBundle,
  getRankingSceneBundle,

  getRecentData,
  getRecentFilterBundle,
  getRecentSceneBundle,

  getPluginHomePagesBundle,
  getPluginCloudFavoritePagesBundle,

  getLoginBundle,
  loginWithPassword,
  getSliderChallenge,
  verifySliderChallenge,
  getSettingsBundle,
  saveSettings,
  getCapabilitiesBundle,
};
