import fs from "node:fs";

const MARKET_ID_RE = /^0x[0-9a-fA-F]{64}$/;

/** Error code: the configured markets file does not exist. */
export const MARKETS_FILE_MISSING = "MARKETS_FILE_MISSING";

/**
 * Shared config preflight for legacy `loadMarkets` callers and manual file
 * reads. A missing markets file used to fail with a bare ENOENT, which reads
 * as a crash-loop on Docker (three services restarting every ~2s — M4). This
 * throws an actionable Vietnamese message instead, and the file is
 * intentionally gitignored so a manual deployment must create or mount it
 * explicitly. Auto-mode entry points call `resolveMarkets`, which only invokes
 * this preflight when the manual file actually exists.
 */
export function preflightMarketsFile(filePath) {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    const err = new Error(
      "❌ MARKETS_FILE đang trống.\n" +
      "   → Local:  cp config/markets.example.json config/markets.json rồi set MARKETS_FILE=./config/markets.json\n" +
      "   → Docker: thêm volume `- ./config:/app/config:ro` và đặt MARKETS_FILE=/app/config/markets.json"
    );
    err.code = MARKETS_FILE_MISSING;
    throw err;
  }
  if (fs.existsSync(filePath)) return filePath;

  const err = new Error(
    `❌ Không tìm thấy file cấu hình market: ${filePath}\n` +
    "   → Local:  cp config/markets.example.json config/markets.json (rồi sửa market id + ngưỡng)\n" +
    "   → Docker: mount ./config vào /app/config:ro và set MARKETS_FILE=/app/config/markets.json"
  );
  err.code = MARKETS_FILE_MISSING;
  err.filePath = filePath;
  throw err;
}

/**
 * Strict parser for the new override schema. The legacy markets.json
 * normalizer keeps its historical Number() coercion for backward compatibility.
 */
function parseSuddenDrainMultiplier(raw) {
  const numeric = typeof raw === "number"
    || (typeof raw === "string" && raw.trim() !== "");
  const multiplier = Number(raw);
  return numeric && Number.isFinite(multiplier) && multiplier >= 1 ? multiplier : null;
}

/**
 * Validate and normalize a markets document. Shared by manual file loading
 * and Morpho API discovery so both sources enforce the same 1–9 contract.
 */
export function normalizeMarkets(parsed, { label = "markets.json" } = {}) {
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.markets)) {
    throw new Error(`${label} must be { version: 1, markets: [...] }`);
  }
  if (parsed.markets.length === 0 || parsed.markets.length > 9) {
    throw new Error(`${label} must contain between 1 and 9 markets`);
  }

  const ids = new Set();
  return parsed.markets.map((market, index) => {
    if (!market || typeof market !== "object") throw new Error(`markets[${index}] must be an object`);
    if (typeof market.id !== "string" || !MARKET_ID_RE.test(market.id)) {
      throw new Error(`markets[${index}].id must be a 32-byte hex market id`);
    }
    const id = market.id.toLowerCase();
    if (ids.has(id)) throw new Error(`Duplicate market id: ${market.id}`);
    ids.add(id);
    if (typeof market.minLiquidity !== "string" || !/^\d+(?:\.\d+)?$/.test(market.minLiquidity)) {
      throw new Error(`markets[${index}].minLiquidity must be a non-negative decimal string`);
    }
    const multiplier = market.suddenDrainMultiplier;
    if (multiplier != null && (!Number.isFinite(Number(multiplier)) || Number(multiplier) < 1)) {
      throw new Error(`markets[${index}].suddenDrainMultiplier must be at least 1`);
    }
    return {
      id,
      minLiquidity: market.minLiquidity,
      suddenDrainMultiplier: multiplier == null ? 2 : Number(multiplier),
    };
  });
}

/** Error code: the optional per-market override file is malformed. */
export const MARKET_OVERRIDES_INVALID = "MARKET_OVERRIDES_INVALID";

const OVERRIDE_FIELDS = new Set(["minLiquidity", "suddenDrainMultiplier"]);

function overridesError(filePath, detail) {
  const err = new Error(
    `❌ File override market không hợp lệ: ${filePath}\n` +
    `   ${detail}\n` +
    "   → Sửa file hoặc xóa nó; mẫu: config/markets.overrides.example.json",
  );
  err.code = MARKET_OVERRIDES_INVALID;
  err.filePath = filePath;
  return err;
}

/**
 * Validate a partial per-market override document. Unlike `normalizeMarkets`
 * every field is optional: omitted fields keep the value from the source
 * (manual file, auto file or in-memory discovery). The returned Map is keyed
 * by lowercase market id.
 */
export function normalizeMarketOverrides(parsed, { filePath = "markets.overrides.json" } = {}) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || parsed.version !== 1 || !Array.isArray(parsed.markets)) {
    throw overridesError(filePath, 'Phải có dạng { "version": 1, "markets": [...] }.');
  }

  const ids = new Set();
  const overrides = new Map();

  for (const [index, entry] of parsed.markets.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw overridesError(filePath, `markets[${index}] phải là object.`);
    }
    if (typeof entry.id !== "string" || !MARKET_ID_RE.test(entry.id)) {
      throw overridesError(filePath, `markets[${index}].id phải là market id 32-byte hex.`);
    }

    const id = entry.id.toLowerCase();
    if (ids.has(id)) throw overridesError(filePath, `Market id bị lặp: ${entry.id}`);
    ids.add(id);

    const unknownFields = Object.keys(entry)
      .filter((key) => key !== "id" && !OVERRIDE_FIELDS.has(key));
    if (unknownFields.length > 0) {
      throw overridesError(filePath, `markets[${index}] có field lạ: ${unknownFields.join(", ")}.`);
    }

    const override = {};
    if (entry.minLiquidity !== undefined) {
      if (typeof entry.minLiquidity !== "string" || !/^\d+(?:\.\d+)?$/.test(entry.minLiquidity)) {
        throw overridesError(filePath, `markets[${index}].minLiquidity phải là chuỗi số không âm.`);
      }
      override.minLiquidity = entry.minLiquidity;
    }
    if (entry.suddenDrainMultiplier !== undefined) {
      const multiplier = parseSuddenDrainMultiplier(entry.suddenDrainMultiplier);
      if (multiplier == null) {
        throw overridesError(filePath, `markets[${index}].suddenDrainMultiplier phải là số >= 1.`);
      }
      override.suddenDrainMultiplier = multiplier;
    }
    if (Object.keys(override).length === 0) {
      throw overridesError(
        filePath,
        `markets[${index}] phải có ít nhất minLiquidity hoặc suddenDrainMultiplier.`,
      );
    }

    overrides.set(id, override);
  }

  return overrides;
}

/**
 * Read the optional override file. A missing file is a normal no-op; a file
 * that exists but cannot be read/parsed is a startup error (fail-fast beats
 * monitoring with silently wrong thresholds).
 */
export function loadMarketOverrides(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return new Map();

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw overridesError(filePath, `Không đọc/parse được JSON: ${err.message}`);
  }

  return normalizeMarketOverrides(parsed, { filePath });
}

/**
 * Merge partial overrides into a normalized market list without mutating the
 * input. `unmatched` reports ids that are no longer in the source market set
 * (for example after a supply position closed); callers warn and continue.
 */
export function applyMarketOverrides(markets, overrides) {
  if (!(overrides instanceof Map) || overrides.size === 0) {
    return { markets, applied: [], unmatched: [] };
  }

  const applied = [];
  const merged = markets.map((market) => {
    const override = overrides.get(market.id);
    if (!override) return market;
    applied.push(market.id);
    return { ...market, ...override };
  });

  const present = new Set(markets.map((market) => market.id));
  const unmatched = [...overrides.keys()].filter((id) => !present.has(id));

  return { markets: merged, applied, unmatched };
}

/**
 * Load a markets document and keep its top-level metadata (for example the
 * auto-discovery marker) alongside the normalized market list.
 */
export function loadMarketsDocument(filePath) {
  if (!filePath) throw new Error("MARKETS_FILE is required");
  preflightMarketsFile(filePath);

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(`Cannot read MARKETS_FILE (${filePath}): ${err.message}`);
  }

  return { markets: normalizeMarkets(parsed), document: parsed };
}

/**
 * Load the explicit multi-market configuration. This remains the manual
 * allow-list; deployments may instead use the auto-discovered file.
 */
export function loadMarkets(filePath) {
  return loadMarketsDocument(filePath).markets;
}

/** Error codes for HTTP mapping: 400 = malformed input, 404 = unknown configured market. */
export const MARKET_INPUT_INVALID = "MARKET_INPUT_INVALID";
export const MARKET_NOT_CONFIGURED = "MARKET_NOT_CONFIGURED";

function marketError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Normalize a requested configured market ID exactly once at the API boundary. */
export function requireConfiguredMarket(markets, marketId) {
  if (typeof marketId !== "string" || !/^0x[0-9a-f]{64}$/i.test(marketId)) {
    throw marketError(MARKET_INPUT_INVALID, "market must be a configured 32-byte hex market id");
  }
  const normalized = marketId.toLowerCase();
  if (!markets.some((market) => market.id === normalized)) {
    throw marketError(MARKET_NOT_CONFIGURED, "market is not configured");
  }
  return normalized;
}
