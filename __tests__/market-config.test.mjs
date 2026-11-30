import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadMarkets,
  loadMarketsDocument,
  loadMarketOverrides,
  applyMarketOverrides,
  normalizeMarkets,
  requireConfiguredMarket,
  preflightMarketsFile,
  MARKETS_FILE_MISSING,
  MARKET_OVERRIDES_INVALID,
} from "../market-config.mjs";
import { emptyRegistry, readRegistry, updateRegistry } from "../presigned-store.mjs";

const ID_A = "0x" + "11".repeat(32);
const ID_B = "0x" + "22".repeat(32);

function temporaryJson(value) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "morpho-test-")), "markets.json");
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

describe("multi-market configuration", () => {
  it("requires a versioned, unique market allow-list", () => {
    const file = temporaryJson({ version: 1, markets: [
      { id: `0x${"11".repeat(32).toUpperCase()}`, minLiquidity: "100.25", suddenDrainMultiplier: 1.5 },
      { id: ID_B, minLiquidity: "0" },
    ] });
    expect(loadMarkets(file)).toEqual([
      { id: ID_A, minLiquidity: "100.25", suddenDrainMultiplier: 1.5 },
      { id: ID_B, minLiquidity: "0", suddenDrainMultiplier: 2 },
    ]);
  });

  it("normalizeMarkets: từ chối boolean/array cho multiplier", () => {
    for (const value of [true, false, [2], { value: 2 }]) {
      expect(() => normalizeMarkets({
        version: 1,
        markets: [{ id: ID_A, minLiquidity: "1", suddenDrainMultiplier: value }],
      })).toThrow(/suddenDrainMultiplier/);
    }
  });

  it("enforces the 1–9 market limit and shares configured-market validation", () => {
    const nine = Array.from({ length: 9 }, (_, index) => ({
      id: `0x${index.toString(16).padStart(2, "0").repeat(32)}`,
      minLiquidity: "1",
    }));
    const markets = loadMarkets(temporaryJson({ version: 1, markets: nine }));
    expect(requireConfiguredMarket(markets, nine[0].id.toUpperCase())).toBe(nine[0].id);
    expect(() => requireConfiguredMarket(markets, ID_A)).toThrow("not configured");
    expect(() => loadMarkets(temporaryJson({ version: 1, markets: [...nine, { id: ID_A, minLiquidity: "1" }] }))).toThrow("between 1 and 9");
  });

  it("loadMarketsDocument giữ metadata auto", () => {
    const file = temporaryJson({
      version: 1, managedBy: "auto", chainId: 1,
      markets: [{ id: ID_A, minLiquidity: "10000" }],
    });
    const { markets, document } = loadMarketsDocument(file);
    expect(document.managedBy).toBe("auto");
    expect(markets).toEqual([{ id: ID_A, minLiquidity: "10000", suddenDrainMultiplier: 2 }]);
  });

  it("normalizeMarkets dùng label trong lỗi", () => {
    expect(() => normalizeMarkets({ version: 1, markets: [] }, { label: "Morpho API" }))
      .toThrow("Morpho API must contain between 1 and 9 markets");
  });

  it("C1/M4: preflight báo lỗi hành động được khi thiếu MARKETS_FILE", () => {
    const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "morpho-preflight-")), "markets.json");
    const err = (() => { try { preflightMarketsFile(missing); } catch (e) { return e; } })();
    expect(err.code).toBe(MARKETS_FILE_MISSING);
    expect(err.message).toMatch(/markets\.example\.json/); // hướng dẫn copy
    expect(err.message).toMatch(/Docker/); // hướng dẫn mount
    expect(() => preflightMarketsFile("")).toThrow(/MARKETS_FILE/);
    // Entry point dùng resolveMarkets/loadMarketsDocument; legacy loadMarkets
    // vẫn giữ preflight và hành vi cũ cho caller trực tiếp.
    expect(() => loadMarkets(missing)).toThrow(/markets\.example\.json/);
  });

  it("config/markets.example.json là mẫu hợp lệ (copy là chạy được)", () => {
    const example = path.join(process.cwd(), "config", "markets.example.json");
    const markets = loadMarkets(example);
    expect(markets).toHaveLength(1);
    expect(markets[0].id).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("rejects absent config and duplicate markets", () => {
    expect(() => loadMarkets("")).toThrow("MARKETS_FILE is required");
    const file = temporaryJson({ version: 1, markets: [{ id: ID_A, minLiquidity: "1" }, { id: ID_A, minLiquidity: "1" }] });
    expect(() => loadMarkets(file)).toThrow("Duplicate market id");
  });
});

describe("per-market overrides", () => {
  it("loadMarketOverrides: file thiếu là no-op", () => {
    const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "morpho-ov-")), "missing.json");
    expect(loadMarketOverrides(missing).size).toBe(0);
  });

  it("loadMarketOverrides: chỉ giữ field có mặt, id lowercase", () => {
    const file = temporaryJson({
      version: 1,
      markets: [{ id: `0x${"11".repeat(32).toUpperCase()}`, suddenDrainMultiplier: 3 }],
    });
    expect(loadMarketOverrides(file).get(ID_A)).toEqual({ suddenDrainMultiplier: 3 });
  });

  it("loadMarketOverrides: từ chối boolean/array cho multiplier", () => {
    for (const value of [true, false, [2], { value: 2 }]) {
      const file = temporaryJson({
        version: 1,
        markets: [{ id: ID_A, suddenDrainMultiplier: value }],
      });
      const err = (() => { try { loadMarketOverrides(file); } catch (e) { return e; } })();
      expect(err?.code).toBe(MARKET_OVERRIDES_INVALID);
    }
  });

  it("loadMarketOverrides: JSON hỏng → MARKET_OVERRIDES_INVALID", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "morpho-ov-json-")), "bad.json");
    fs.writeFileSync(file, "{not json");
    const err = (() => { try { loadMarketOverrides(file); } catch (e) { return e; } })();
    expect(err?.code).toBe(MARKET_OVERRIDES_INVALID);
    expect(err.message).toContain(file);
  });

  it("applyMarketOverrides: merge partial, báo unmatched", () => {
    const markets = [{ id: ID_A, minLiquidity: "100", suddenDrainMultiplier: 2 }];
    const result = applyMarketOverrides(markets, new Map([
      [ID_A, { suddenDrainMultiplier: 3 }],
      [ID_B, { minLiquidity: "50" }],
    ]));
    expect(result.markets).toEqual([{ id: ID_A, minLiquidity: "100", suddenDrainMultiplier: 3 }]);
    expect(result.applied).toEqual([ID_A]);
    expect(result.unmatched).toEqual([ID_B]);
    expect(markets[0].suddenDrainMultiplier).toBe(2); // không mutate input
  });

  it("config/markets.overrides.example.json là mẫu hợp lệ", () => {
    const example = path.join(process.cwd(), "config", "markets.overrides.example.json");
    expect(loadMarketOverrides(example).size).toBe(1);
  });

  it("file override sai schema → MARKET_OVERRIDES_INVALID", () => {
    const cases = [
      { version: 2, markets: [] },
      { version: 1, markets: {} },
      { version: 1, markets: [{ id: ID_A }] },
      { version: 1, markets: [{ id: ID_A, suddenDrainMultiplier: 0 }] },
      { version: 1, markets: [{ id: ID_A, minLiquidity: 100 }] },
      { version: 1, markets: [{ id: ID_A, suddenDrainMultipiler: 3 }] },
      { version: 1, markets: [{ id: ID_A, suddenDrainMultiplier: 3 }, { id: ID_A, suddenDrainMultiplier: 4 }] },
    ];
    for (const doc of cases) {
      const file = temporaryJson(doc);
      const err = (() => { try { loadMarketOverrides(file); } catch (e) { return e; } })();
      expect(err?.code).toBe(MARKET_OVERRIDES_INVALID);
      expect(err.message).toContain(file);
      expect(err.message).toContain("markets.overrides.example.json");
    }
  });
});

describe("presigned registry v2", () => {
  it("creates and serializes one registry without accepting legacy data", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morpho-registry-"));
    const file = path.join(dir, "presigned.json");
    expect(readRegistry(file)).toEqual(emptyRegistry());
    await updateRegistry(file, (registry) => { registry.bundles[ID_A] = { version: 2, nonce: 7, withdrawals: [] }; });
    expect(readRegistry(file).bundles[ID_A].nonce).toBe(7);
    fs.writeFileSync(file, JSON.stringify({ version: 1, withdrawals: [] }));
    expect(() => readRegistry(file)).toThrow("version 2");
  });
});
