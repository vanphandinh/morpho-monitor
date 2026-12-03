/**
 * Base-path helpers dùng chung cho browser và server.
 *
 * Module LÁ: không import gì, không chạm `window`/DOM ⇒ webapp-state.mjs import được
 * trong browser, còn webapp-config.mjs import được trong Node/test. Nhờ vậy CÙNG một
 * quy tắc ghép URL/khoá storage cho root (`""`), `/base` và `/monad` — không có bản
 * sao thứ hai lệch dần.
 *
 * Root (`""`) phải giữ NGUYÊN mọi URL/khoá cũ: `apiUrl("/api/x")` = "/api/x" và
 * `storageKey("session-token")` = "morpho-session-token".
 */

const INVALID = "BASE_PATH_INVALID";

export function normalizeBasePath(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  // Toàn bộ dấu "/" (kể cả "//") là root. Trước đây "//" trả "/" và ghép ra URL
  // protocol-relative kiểu "//api/x" — sai cả origin lẫn route.
  if (raw === "" || /^\/+$/.test(raw)) return "";
  if (!raw.startsWith("/")) {
    const err = new Error(`BASE_PATH_INVALID: base path phải bắt đầu bằng "/": ${raw}`);
    err.code = INVALID;
    throw err;
  }
  const trimmed = raw.replace(/\/+$/, "");
  const parts = trimmed.split("/").slice(1);
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    const err = new Error(`BASE_PATH_INVALID: base path không được chứa đoạn rỗng, "." hoặc "..": ${raw}`);
    err.code = INVALID;
    throw err;
  }
  return `/${parts.join("/")}`;
}

/**
 * Suy base path từ URL công khai của webapp (`WEBAPP_URL`).
 * Root `/` trả `""`; `/base/` trả `"/base"`.
 */
export function deriveBasePath(webappUrl) {
  let url;
  try {
    url = new URL(webappUrl);
  } catch {
    throw new Error(`WEBAPP_URL không hợp lệ: ${webappUrl}`);
  }
  return normalizeBasePath(url.pathname);
}

export function createWebappPaths(basePath) {
  const normalized = normalizeBasePath(basePath);
  const slug = normalized.replace(/^\//, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  return {
    basePath: normalized,
    apiUrl(path) {
      if (typeof path !== "string" || !path.startsWith("/")) {
        throw new Error(`apiUrl cần path bắt đầu bằng "/": ${path}`);
      }
      return `${normalized}${path}`;
    },
    storageKey(name) {
      if (typeof name !== "string" || !name) throw new Error("storageKey cần tên");
      return slug ? `morpho-${slug}-${name}` : `morpho-${name}`;
    },
  };
}
