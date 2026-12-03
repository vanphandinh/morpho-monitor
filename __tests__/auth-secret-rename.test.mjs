import { describe, it, expect } from "vitest";
import { resolveInternalAuthSecret } from "../shared.mjs";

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
