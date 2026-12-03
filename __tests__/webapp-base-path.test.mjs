import { describe, it, expect, afterAll } from "vitest";
import { normalizeBasePath, createWebappPaths, deriveBasePath } from "../webapp-base-path.mjs";
import { createFakeApi, loadWebapp, webappConfig, DEFAULT_LENDER } from "./helpers/webapp-harness.mjs";

describe("normalizeBasePath", () => {
  it("normalizes root and empty", () => {
    expect(normalizeBasePath("")).toBe("");
    expect(normalizeBasePath("/")).toBe("");
  });
  it("normalizes a nested path", () => {
    expect(normalizeBasePath("/base")).toBe("/base");
    expect(normalizeBasePath("/base/")).toBe("/base");
    expect(normalizeBasePath("/foo/bar/")).toBe("/foo/bar");
  });
  it("rejects traversal and relative paths", () => {
    expect(() => normalizeBasePath("base")).toThrow(/BASE_PATH_INVALID/);
    expect(() => normalizeBasePath("/base/../x")).toThrow(/BASE_PATH_INVALID/);
  });
  it("treats only-slash paths as root and rejects empty segments", () => {
    expect(normalizeBasePath("//")).toBe("");
    expect(normalizeBasePath("///")).toBe("");
    expect(() => normalizeBasePath("/base//x")).toThrow(/BASE_PATH_INVALID/);
    expect(() => normalizeBasePath("//base")).toThrow(/BASE_PATH_INVALID/);
  });
  it("rejects backslashes and percent-encoded separators/dots", () => {
    for (const value of ["/base\\x", "/%2e%2e/x", "/base%2f..", "/base%5c..", "/BASE%2E%2E"]) {
      expect(() => normalizeBasePath(value)).toThrow(/BASE_PATH_INVALID/);
    }
  });
});

describe("createWebappPaths", () => {
  it("keeps root URLs and keys unchanged", () => {
    const p = createWebappPaths("");
    expect(p.apiUrl("/api/challenge")).toBe("/api/challenge");
    expect(p.storageKey("session-token")).toBe("morpho-session-token");
    expect(p.storageKey("wallet-account")).toBe("morpho-wallet-account");
  });
  it("prefixes URLs and namespaces keys under /base", () => {
    const p = createWebappPaths("/base");
    expect(p.apiUrl("/api/challenge")).toBe("/base/api/challenge");
    expect(p.storageKey("session-token")).toBe("morpho-base-session-token");
    expect(p.storageKey("wallet-account")).toBe("morpho-base-wallet-account");
  });
  it("rejects a non-absolute api path", () => {
    expect(() => createWebappPaths("").apiUrl("api/challenge")).toThrow(/apiUrl/);
  });
  it("treats a double slash as root, not protocol-relative", () => {
    const p = createWebappPaths("//");
    expect(p.basePath).toBe("");
    expect(p.apiUrl("/api/x")).toBe("/api/x");
    expect(p.storageKey("session-token")).toBe("morpho-session-token");
  });
  it("namespaces /monad API and storage directly", () => {
    const p = createWebappPaths("/monad");
    expect(p.basePath).toBe("/monad");
    expect(p.apiUrl("/api/challenge")).toBe("/monad/api/challenge");
    expect(p.storageKey("session-token")).toBe("morpho-monad-session-token");
    expect(p.storageKey("wallet-account")).toBe("morpho-monad-wallet-account");
  });
});

describe("deriveBasePath", () => {
  it("derives from WEBAPP_URL paths", () => {
    expect(deriveBasePath("https://host")).toBe("");
    expect(deriveBasePath("https://host/")).toBe("");
    expect(deriveBasePath("https://host/base")).toBe("/base");
    expect(deriveBasePath("https://host/base/")).toBe("/base");
    expect(deriveBasePath("https://host/monad")).toBe("/monad");
  });
  it("báo lỗi rõ khi WEBAPP_URL trống (bắt buộc cho basePath/relay)", () => {
    expect(() => deriveBasePath("")).toThrow(/WEBAPP_URL.*basePath.*relay/is);
  });
});

const api = createFakeApi({ basePath: "/base" });
const app = await loadWebapp({
  config: webappConfig({ basePath: "/base" }),
  api,
});

afterAll(() => app.restore());

describe("base path end-to-end (browser modules)", () => {
  it("calls the API under /base and namespaces storage keys", async () => {
    await app.window.connectWallet();
    await app.window.signIn();

    // `takeCalls()` trả toàn bộ traffic đã ghi (harness xoá buffer nguồn sau mỗi
    // request), nên đây là nơi thấy URL công khai ĐẦY ĐỦ như browser gửi.
    const urls = app.takeCalls()
      .map((raw) => JSON.parse(raw))
      .filter((call) => call.kind === "api")
      .map((call) => call.url);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url.startsWith("/base/api/")).toBe(true);
    expect(urls).toContain("/base/api/challenge");
    expect(urls).toContain("/base/api/auth");
    expect(app.env.sessionStorage.getItem("morpho-base-session-token")).toBe("test-token");
    expect(app.env.sessionStorage.getItem("morpho-base-session-expires")).toBeTruthy();
    expect(app.window.localStorage.getItem("morpho-base-wallet-account")).toBe(DEFAULT_LENDER.toLowerCase());
  });
});
