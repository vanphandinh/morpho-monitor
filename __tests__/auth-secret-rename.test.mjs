import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

// `shared.mjs` resolve secret LÚC IMPORT; nếu shell export cặp key khác nhau,
// static import sẽ throw trước khi test chạy. Xoá cả hai tên, import động, rồi
// khôi phục env sau khi xong để không ảnh hưởng file test khác cùng worker.
let resolveInternalAuthSecret;
const savedAuthEnv = {
  current: process.env.INTERNAL_AUTH_SECRET,
  legacy: process.env.WEBAPP_PASSWORD,
};

beforeAll(async () => {
  delete process.env.INTERNAL_AUTH_SECRET;
  delete process.env.WEBAPP_PASSWORD;
  vi.resetModules();
  ({ resolveInternalAuthSecret } = await import("../shared.mjs"));
});

afterAll(() => {
  if (savedAuthEnv.current === undefined) delete process.env.INTERNAL_AUTH_SECRET;
  else process.env.INTERNAL_AUTH_SECRET = savedAuthEnv.current;
  if (savedAuthEnv.legacy === undefined) delete process.env.WEBAPP_PASSWORD;
  else process.env.WEBAPP_PASSWORD = savedAuthEnv.legacy;
});

describe("resolveInternalAuthSecret", () => {
  it("prefers INTERNAL_AUTH_SECRET when only the new name is set", () => {
    expect(resolveInternalAuthSecret({ current: "new-secret", legacy: undefined }))
      .toEqual({ secret: "new-secret", legacyUsed: false });
  });
  it("uses the legacy name and reports it", () => {
    expect(resolveInternalAuthSecret({ current: undefined, legacy: "old-secret" }))
      .toEqual({ secret: "old-secret", legacyUsed: true });
  });
  it("accepts both when values are equal", () => {
    expect(resolveInternalAuthSecret({ current: "same", legacy: "same" }))
      .toEqual({ secret: "same", legacyUsed: false });
  });
  it("fails fast when both are set with different values", () => {
    expect(() => resolveInternalAuthSecret({ current: "new", legacy: "old" }))
      .toThrow(/INTERNAL_AUTH_SECRET.*WEBAPP_PASSWORD/);
  });
  it("treats an empty legacy value as absent", () => {
    expect(resolveInternalAuthSecret({ current: "new", legacy: "" }))
      .toEqual({ secret: "new", legacyUsed: false });
  });
  it("returns empty when only an empty legacy value is set", () => {
    expect(resolveInternalAuthSecret({ current: undefined, legacy: "" }))
      .toEqual({ secret: "", legacyUsed: false });
  });
  it("still fails when explicit empty current conflicts with non-empty legacy", () => {
    expect(() => resolveInternalAuthSecret({ current: "", legacy: "old" }))
      .toThrow(/INTERNAL_AUTH_SECRET.*WEBAPP_PASSWORD/);
  });
  it("returns empty for neither", () => {
    expect(resolveInternalAuthSecret({}))
      .toEqual({ secret: "", legacyUsed: false });
  });
});
