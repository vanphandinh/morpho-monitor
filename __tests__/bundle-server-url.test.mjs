import { describe, it, expect } from "vitest";
import { resolveBundleServerUrl } from "../presign-verify.mjs";

describe("resolveBundleServerUrl — base path per chain", () => {
  it("giữ path /base và bỏ trailing slash", () => {
    expect(resolveBundleServerUrl({ serverUrl: "https://evil.example" }, "https://host/base/"))
      .toBe("https://host/base");
  });

  it("giữ path /monad", () => {
    expect(resolveBundleServerUrl({}, "https://host/monad")).toBe("https://host/monad");
  });

  it("root không thêm trailing slash", () => {
    expect(resolveBundleServerUrl({}, "https://host/")).toBe("https://host");
  });

  it("không tin meta.serverUrl (anti-SSRF)", () => {
    expect(resolveBundleServerUrl({ serverUrl: "https://evil.example" }, "https://host/base"))
      .toBe("https://host/base");
  });

  it("fallback localhost khi thiếu WEBAPP_URL", () => {
    expect(resolveBundleServerUrl({}, "")).toBe("http://localhost:3000");
  });
});
