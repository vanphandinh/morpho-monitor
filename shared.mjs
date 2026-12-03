import { formatUnits, getAddress, isAddress, recoverMessageAddress } from "viem";
import dns from "node:dns";
import net from "node:net";
import {
  BUILTIN_ETH_CHAIN,
  CHAIN_CONFIG_INVALID,
  CHAIN_CONFIG_MISSING,
  MORPHO_ADDRESS_MISMATCH,
  loadChainConfig,
  resolveChain,
} from "./chain-config.mjs";

// Docker/VPS thường không có route IPv6. ntfy.sh có AAAA; Node 22 Happy Eyeballs
// đua IPv6 rồi ném `fetch failed` / ETIMEDOUT (~250ms) thay vì fallback IPv4.
dns.setDefaultResultOrder("ipv4first");
if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false);
}

// ============================================================
// CONFIG — tất cả đọc từ biến môi trường (file .env)
// ============================================================
//
// Audit P1.4: file này trước đây là một "túi hỗn hợp" (config + auth token +
// file lock + business rule + format). Phần auth đã tách sang `auth.mjs`, lock
// sang `file-lock.mjs`, business rule sang `monitor-rules.mjs`. Ở lại đây chỉ
// còn config/env, format helper và hai hàm dùng chung không thuộc ba nhóm trên.

/** Read a string env var with a default fallback. */
export const env = (key, fallback) => process.env[key] ?? fallback;

/** Read a number env var with a default fallback. */
export const envNum = (key, fallback) => {
  const v = process.env[key];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return isNaN(n) ? fallback : n;
};

/**
 * Read a comma-separated env list. An explicitly empty value counts as
 * "not set" so a clone can leave RPC_URLS= blank and use chains.json.
 */
export const envList = (key, fallback) => {
  const raw = process.env[key];
  const value = raw === undefined || raw.trim() === "" ? fallback : raw;
  return (Array.isArray(value) ? value : String(value ?? "").split(","))
    .map((item) => String(item).trim())
    .filter(Boolean);
};

// ---- Chain ----
// Một deployment một chain. Metadata công khai nằm trong config/chains.json;
// CHAIN_ID chọn entry. Env chỉ override endpoint/địa chỉ khi cần.
// Không dùng envNum ở đây: một CHAIN_ID gõ sai mà fallback im lặng về 1 sẽ
// khiến clone Base chạy Ethereum (RPC/market/địa chỉ đều mặc định ETH).
const rawChainId = process.env.CHAIN_ID;
export const CHAIN_ID = rawChainId === undefined || rawChainId.trim() === ""
  ? 1
  : Number(rawChainId);
if (!Number.isSafeInteger(CHAIN_ID) || CHAIN_ID <= 0) {
  throw Object.assign(
    new Error(`❌ CHAIN_ID không hợp lệ: ${rawChainId}. Phải là số nguyên dương (1, 8453, 143…).`),
    { code: CHAIN_CONFIG_INVALID }
  );
}

let chainConfig;
try {
  chainConfig = loadChainConfig(env("CHAIN_CONFIG_FILE", "./config/chains.json"));
} catch (err) {
  // Deployment ETH cũ có thể chưa có file này trên host (bind mount ./config).
  // Chỉ fallback cho chain 1; chain khác phải có config để tránh chạy sai chain.
  if (err?.code === CHAIN_CONFIG_MISSING && Number(CHAIN_ID) === 1) {
    console.warn(`[config] ${err.message}\n   → Tạm dùng metadata ETH built-in; hãy copy config/chains.json lên host.`);
    chainConfig = { version: 1, chains: [BUILTIN_ETH_CHAIN] };
  } else {
    throw err;
  }
}

export const CHAIN = resolveChain(chainConfig, CHAIN_ID);
export const CHAIN_NAME = env("CHAIN_NAME", "") || CHAIN.name;
// Explorer URL đi vào href của webapp công khai ⇒ chỉ chấp nhận http(s).
// Env override không được phép biến link tx thành javascript:/data:.
const configuredExplorerUrl = env("EXPLORER_URL", "").trim();
if (configuredExplorerUrl) {
  let parsed;
  try {
    parsed = new URL(configuredExplorerUrl);
  } catch {
    throw Object.assign(
      new Error(`❌ EXPLORER_URL không phải URL hợp lệ: ${configuredExplorerUrl}`),
      { code: CHAIN_CONFIG_INVALID }
    );
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw Object.assign(
      new Error(`❌ EXPLORER_URL phải là http(s): ${configuredExplorerUrl}`),
      { code: CHAIN_CONFIG_INVALID }
    );
  }
}
export const EXPLORER_URL = configuredExplorerUrl || CHAIN.explorerUrl;
export const EXPLORER_NAME = env("EXPLORER_NAME", "") || CHAIN.explorerName;
export const NATIVE_CURRENCY = CHAIN.nativeCurrency;

// ---- Morpho Blue ----
// Multi-market configuration is manual-or-auto: a present config/markets.json
// is the manual allow-list; otherwise auto-discovery writes/reads
// data/markets.auto.json (see market-discovery.mjs).
export const MARKETS_FILE = env("MARKETS_FILE", "./config/markets.json");
export const LENDER_ADDRESS = env("LENDER_ADDRESS",
  "0x0000000000000000000000000000000000000000");

// ---- Auto market discovery ----
// Manual config/markets.json always wins; otherwise the pre-start entrypoint
// refreshes data/markets.auto.json from the Morpho REST API.
export const AUTO_MARKETS_FILE = env("AUTO_MARKETS_FILE", "./data/markets.auto.json");
// File override per-market (tùy chọn). Áp dụng SAU manual/auto; config/ là
// read-only nên app chỉ đọc, không ghi.
export const MARKETS_OVERRIDES_FILE = env("MARKETS_OVERRIDES_FILE", "./config/markets.overrides.json");
export const MORPHO_API_URL = env("MORPHO_API_URL", "https://api.morpho.org");
export const MORPHO_API_TIMEOUT_MS = envNum("MORPHO_API_TIMEOUT_MS", 10_000);
export const AUTO_MIN_LIQUIDITY = env("AUTO_MIN_LIQUIDITY", "10000");
export const AUTO_SUDDEN_DRAIN_MULTIPLIER = envNum("AUTO_SUDDEN_DRAIN_MULTIPLIER", 2);
export const AUTO_MARKETS_CONFIG = Object.freeze({
  apiUrl: MORPHO_API_URL,
  timeoutMs: MORPHO_API_TIMEOUT_MS,
  minLiquidity: AUTO_MIN_LIQUIDITY,
  suddenDrainMultiplier: AUTO_SUDDEN_DRAIN_MULTIPLIER,
});

const configuredMorpho = env("MORPHO_BLUE_ADDRESS", "").trim();
if (configuredMorpho && !isAddress(configuredMorpho)) {
  throw Object.assign(new Error(`MORPHO_BLUE_ADDRESS không hợp lệ: ${configuredMorpho}`), {
    code: MORPHO_ADDRESS_MISMATCH,
  });
}
if (configuredMorpho && configuredMorpho.toLowerCase() !== CHAIN.morphoBlueAddress.toLowerCase()) {
  const allowed = /^(1|true|yes)$/i.test(env("ALLOW_CUSTOM_MORPHO", ""));
  if (!allowed) {
    throw Object.assign(
      new Error(
        `❌ MORPHO_BLUE_ADDRESS=${configuredMorpho} không khớp chain ${CHAIN_NAME} (${CHAIN_ID}): ${CHAIN.morphoBlueAddress}\n` +
          "   → Bỏ trống để lấy từ config/chains.json, hoặc set ALLOW_CUSTOM_MORPHO=1 nếu đây là fork."
      ),
      { code: MORPHO_ADDRESS_MISMATCH }
    );
  }
}
export const MORPHO_BLUE_ADDRESS = configuredMorpho
  ? getAddress(configuredMorpho)
  : CHAIN.morphoBlueAddress;

// ---- RPC ----
// Ưu tiên env (endpoint riêng có key) > public RPC mặc định của chain.
export const RPC_URLS = envList("RPC_URLS", CHAIN.publicRpcUrls);
if (RPC_URLS.length === 0) {
  throw Object.assign(
    new Error("RPC_URLS đang trống và chain config không có publicRpcUrls."),
    { code: "MISSING_RPC_URLS" }
  );
}

// ---- RPC công khai cho browser (webapp) ----
// Round-4 audit (quota, 2026-09-25): RPC_URLS toàn endpoint kèm API key, mà
// webapp public (docker publish :3000) inject config này vào window.MORPHO_CONFIG
// ⇒ mỗi visitor bóc lịch được toàn bộ key. Browser KHÔNG BAO GIỜ nhận RPC_URLS:
// mặc định là publicRpcUrls của chain đang chạy. Riêng Ethereum là 8 endpoint
// key-less đã PROBE THẬT (chainId=0x1, CORS mở, đủ eth_call/eth_getLogs/receipt;
// probe gần nhất 2026-09-27: docs/plans/2026-09-27-public-rpc-list-update.md).
// Đã LOẠI kèm bằng chứng probe (đừng thêm lại):
//   • rpc.ankr.com/eth key-less — chết: -32000 "Unauthorized ... API key" (2026-09-25)
//   • eth.meowrpc.com — 429 thất thường (tái hiện: 200 → 429 → 200 trong 3 request
//     liên tiếp, 2026-09-27)
//   • eth.merkle.io — 429 ngay request đầu (2026-09-27); rpc.flashbots.net — từ chối
//     eth_call; eth.rpc.blxrbdn.com — thiếu eth_getLogs (cùng ngày)
//   • eth-pokt/ethereum-public.nodies.app — preflight OPTIONS KHÔNG trả ACAO
//     (dù POST có) ⇒ browser chặn POST ⇒ vô dụng cho webapp (audit 2026-09-27)
// Lớp hybrid (2026-09-27): webapp-server còn tự fetch catalog chainlist + probe,
// kết quả ghi cache và ƯU TIÊN TRÊN danh sách tĩnh này (xem public-rpc-health.mjs);
// operator vẫn override bằng PUBLIC_RPC_URLS (thắng cả lớp động).
export const PUBLIC_RPC_URLS = envList("PUBLIC_RPC_URLS", CHAIN.publicRpcUrls);

// ---- Lớp hybrid RPC công khai (public-rpc-health.mjs) ----
// Danh sách tĩnh trên chỉ là FALLBACK: định kỳ server fetch catalog chainlist
// (đã ETag), lọc key-less + probe từng ứng viên (chainId/eth_call/eth_getLogs
// + CORS) và cache kết quả vào PUBLIC_RPC_HEALTH_PATH. Cache tươi hơn
// PUBLIC_RPC_CACHE_MAX_AGE_HOURS giờ được dùng cho browser trước danh sách tĩnh.
// Chu kỳ 0 = tắt lớp động (luôn dùng danh sách tĩnh). Probe là các request
// CHỈ ĐỌC (chainId/blockNumber/eth_call/getLogs/receipt/feeHistory).
export const PUBLIC_RPC_REFRESH_HOURS = envNum("PUBLIC_RPC_REFRESH_HOURS", 24);
export const PUBLIC_RPC_MIN_ENDPOINTS = envNum("PUBLIC_RPC_MIN_ENDPOINTS", 4);
export const PUBLIC_RPC_MAX_ENDPOINTS = envNum("PUBLIC_RPC_MAX_ENDPOINTS", 8);
export const PUBLIC_RPC_CACHE_MAX_AGE_HOURS = envNum("PUBLIC_RPC_CACHE_MAX_AGE_HOURS", 48);
export const PUBLIC_RPC_HEALTH_PATH = env("PUBLIC_RPC_HEALTH_PATH", "./data/public-rpcs-verified.json");
// Probe dùng chung timeout request (ms) — mỗi endpoint ≤6 request chỉ đọc.
export const PUBLIC_RPC_PROBE_TIMEOUT_MS = envNum("PUBLIC_RPC_PROBE_TIMEOUT_MS", 8000);

// ---- WebSocket RPC (real-time event trigger, tùy chọn) ----
// WSS endpoints để nhận events real-time từ Morpho Blue.
// KHÔNG set ⇒ dùng wsRpcUrls của chain; set rỗng (`WSS_URLS=`) ⇒ HTTP-only.
// Phân cách bằng dấu phẩy.
// VD: wss://ethereum-rpc.publicnode.com,wss://eth-mainnet.g.alchemy.com/v2/KEY
const rawWssUrls = process.env.WSS_URLS;
export const WSS_URLS = rawWssUrls === undefined
  ? [...(CHAIN.wsRpcUrls ?? [])]
  : rawWssUrls.split(",").map((url) => url.trim()).filter(Boolean);

// Debounce window cho WebSocket events (ms) — gộp nhiều events trong cùng block
// thành 1 lần check duy nhất để tránh gọi fetchMarket() quá nhiều.
export const WSS_DEBOUNCE_MS = envNum("WSS_DEBOUNCE_MS", 3000);

// ---- Monitor ----
export const MONITOR_INTERVAL_MS = envNum("MONITOR_INTERVAL_MS", 30000);
export const NOTIFICATION_COOLDOWN_MS =
  envNum("NOTIFICATION_COOLDOWN_MINUTES", 30) * 60 * 1000;
export const MAX_NOTIFICATIONS_PER_DAY = envNum("MAX_NOTIFICATIONS_PER_DAY", 10);

// ---- ntfy ----
export const NTFY_SERVER = env("NTFY_SERVER", "https://ntfy.sh");
export const NTFY_TOPIC = env("NTFY_TOPIC", ""); // empty = auto-generate

// ---- VoIP (cypherpunk REST API) ----
// Để trống VOIP_SECRET_KEY để tắt tính năng gọi VoIP
export const VOIP_SECRET_KEY = env("VOIP_SECRET_KEY", "");
export const VOIP_API_URL = env("VOIP_API_URL", "http://localhost:8000");
export const VOIP_TARGET = env("VOIP_TARGET", "sip:0123456789@sip.linphone.org");
export const VOIP_MAX_RETRIES = envNum("VOIP_MAX_RETRIES", 3);
export const VOIP_RETRY_DELAY_MS = envNum("VOIP_RETRY_DELAY_MS", 5000);

// ---- Webapp ----
export const WEBAPP_URL = env("WEBAPP_URL", "http://localhost:3000");
export const WEBAPP_PORT = envNum("WEBAPP_PORT", 3000);

// ---- SSL/TLS (để trống = HTTP, thiết lập = HTTPS) ----
// Đường dẫn tới fullchain.pem và privkey.pem (Let's Encrypt)
export const SSL_CERT_PATH = env("SSL_CERT_PATH", "");
export const SSL_KEY_PATH = env("SSL_KEY_PATH", "");
export const USE_SSL = !!(SSL_CERT_PATH && SSL_KEY_PATH);

// WEBAPP_SSL=0 tắt TLS của RIÊNG webapp khi nginx đã terminate TLS công khai.
// Proxy RPC vẫn dùng USE_SSL (SSL_CERT_PATH/SSL_KEY_PATH) — không đổi.
export function webappSslEnabled({ useSsl = USE_SSL, webappSsl = process.env.WEBAPP_SSL } = {}) {
  if (!useSsl) return false;
  return !/^(0|false|no)$/i.test(String(webappSsl ?? "").trim());
}

// ---- Webapp Auth ----
export function resolveInternalAuthSecret({ current, legacy } = {}) {
  // Dòng `WEBAPP_PASSWORD=` rỗng là tên key còn sót lại, không phải giá trị.
  // Coi như absent để `INTERNAL_AUTH_SECRET` một mình vẫn khởi động được.
  const effectiveLegacy = legacy === "" ? undefined : legacy;
  if (current !== undefined && effectiveLegacy !== undefined && current !== effectiveLegacy) {
    throw new Error(
      "❌ INTERNAL_AUTH_SECRET và WEBAPP_PASSWORD (deprecated) cùng được set nhưng khác giá trị.\n" +
      "   → Chỉ giữ INTERNAL_AUTH_SECRET (cùng giá trị với WEBAPP_PASSWORD cũ), rồi xóa WEBAPP_PASSWORD."
    );
  }
  return {
    secret: current ?? effectiveLegacy ?? "",
    legacyUsed: current === undefined && effectiveLegacy !== undefined,
  };
}

const resolvedAuthSecret = resolveInternalAuthSecret({
  current: process.env.INTERNAL_AUTH_SECRET,
  legacy: process.env.WEBAPP_PASSWORD,
});
if (resolvedAuthSecret.legacyUsed) {
  console.warn("[config] WEBAPP_PASSWORD đã deprecated; hãy đổi tên thành INTERNAL_AUTH_SECRET.");
}
export const INTERNAL_AUTH_SECRET = resolvedAuthSecret.secret;
export const SESSION_EXPIRY_MS = envNum("SESSION_EXPIRY_HOURS", 24) * 60 * 60 * 1000;
export const CHALLENGE_EXPIRY_MS = envNum("CHALLENGE_EXPIRY_MINUTES", 5) * 60 * 1000;

// ---- Presigned Bundle ----
// Registry v3 (2026-09-24): { version: 3, bundles: { ["marketId@nonce"]: bundle } } — đọc được cả v2.
export const PRESIGNED_FILE = env("PRESIGNED_FILE", "./data/presigned.json");
// Ân hạn trước khi monitor dọn rung `expired` (chẩn đoán 2026-09-26). 0 = xoá ngay chu kỳ kế tiếp.
// Xoá record KHÔNG mất ký ức "nonce đã tiêu thụ": purge nâng `consumedNonce` lên nonce bị xoá.
export const PRESIGN_EXPIRED_RETENTION_MINUTES = envNum("PRESIGN_EXPIRED_RETENTION_MINUTES", 60);
export const PROXY_PORT = envNum("PROXY_PORT", 8545);
// Bind address for proxy — mặc định localhost. Set PROXY_HOST=0.0.0.0 cho MetaMask mobile / VPS.
export const PROXY_HOST = env("PROXY_HOST", "127.0.0.1");

// ---- Proxy JSON-RPC abuse controls (audit vòng 5, O2) ----
// Relay JSON-RPC KHÔNG xác thực được (ví không gửi header Authorization), nên khi bind public
// chỉ còn hai cách giới hạn: số request mỗi IP, và/hoặc tập method cho phép.
// Mặc định 0/false = giữ nguyên hành vi cũ (không giới hạn).
export const PROXY_RPC_RATE_LIMIT = envNum("PROXY_RPC_RATE_LIMIT", 0);
export const PROXY_ALLOW_PUBLIC_RPC = /^(1|true|yes)$/i.test(env("PROXY_ALLOW_PUBLIC_RPC", ""));
// Proxy URL: cùng host với webapp, port 8545
export const PROXY_RPC_URL = (() => {
  const explicit = env("PROXY_RPC_URL", "");
  if (explicit) return explicit;
  // Derive from WEBAPP_URL: http://host:3000 → http://host:8545
  const webappUrl = env("WEBAPP_URL", "http://127.0.0.1:3000");
  try {
    const u = new URL(webappUrl);
    return `${u.protocol}//${u.hostname}:${PROXY_PORT}`;
  } catch {
    return `http://127.0.0.1:${PROXY_PORT}`;
  }
})();

/** Max request body size for auth/bundle/presign/RPC (bytes). */
export const MAX_BODY_BYTES = envNum("MAX_BODY_BYTES", 1_048_576); // 1 MiB

// ============================================================
// HELPERS
// ============================================================

/**
 * Format a WAD-scaled value (1e18) as a percentage string.
 */
export function wadToPercent(wad) {
  return (Number(wad) / 1e16).toFixed(2) + "%";
}

/**
 * Chèn dấu phẩy phân cách hàng nghìn vào PHẦN NGUYÊN của một chuỗi số thập phân.
 * "2450000.5" → "2,450,000.5"; "0.000001" và "-0.5" giữ nguyên; "-1234" → "-1,234".
 * Làm trên chuỗi (không qua Number) để bigint lớn không mất chữ số.
 */
function groupThousands(value) {
  const text = String(value);
  const dot = text.indexOf(".");
  const whole = dot === -1 ? text : text.slice(0, dot);
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (dot === -1 ? "" : text.slice(dot));
}

/**
 * Format a bigint token amount to a human-readable string.
 */
export function formatTokenAmount(amount, decimals, symbol) {
  if (decimals != null) {
    const formatted = formatUnits(amount, decimals);
    return `${groupThousands(formatted)} ${symbol ?? "tokens"}`;
  }
  return `${amount.toString()} (raw)`;
}

/**
 * Format APY as a percentage string.
 */
export function formatApy(apy) {
  if (apy == null) return "N/A";
  return (apy * 100).toFixed(4) + "%";
}

/**
 * Chuyển token symbol thành dạng thân thiện với TTS.
 * Tách từng ký tự ra để TTS đọc từng chữ cái thay vì cố phát âm.
 * "USDC" → "U S D C", "WETH" → "W E T H", "USDC.e" → "U S D C E" (không đọc "chấm").
 */
export function toTtsFriendly(symbol) {
  // Bỏ dấu câu (vd "USDC.e") để engine không đọc thành "chấm"; rỗng → "token".
  const cleaned = String(symbol ?? "").replace(/[^A-Za-z0-9]+/g, "");
  const s = cleaned || "token";
  return s.split("").join(" ").toUpperCase();
}

/**
 * Shorten an Ethereum address for display (0x1234...abcd).
 */
export function shortenAddress(address) {
  if (!address) return "N/A";
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

/**
 * Recover the Ethereum address that signed a message.
 * Uses viem's recoverMessageAddress for standard personal_sign verification.
 * Returns the recovered address (lowercase) or null on failure.
 */
export async function recoverSignerAddress(message, signature) {
  try {
    const address = await recoverMessageAddress({ message, signature });
    return address.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Số byte thân vượt trần mà server còn HÚT-THÊM (không buffer) trước khi cắt
 * kết nối. Đủ rộng cho mọi payload ví thực tế (một eth_call deployless vài MB)
 * để client nhận được 413 thay vì reset.
 */
export const DRAIN_GRACE_BYTES = 4 * 1024 * 1024;

/**
 * Read request body with a hard size cap. Rejects oversized payloads.
 *
 * Audit 2026-09-26 (D13): bản cũ `req.destroy()` NGAY khi thân vượt trần ⇒ socket
 * bị huỷ trước khi caller kịp ghi response, nên MỌI nhánh 413 (webapp-handler ×3,
 * proxy-dispatcher ×2) là code không thể chạy: client chỉ thấy ECONNRESET.
 *
 * Nay khi thân vượt `maxBytes`: bỏ phần đã buffer (không giữ payload quá cỡ trong
 * RAM), hút tiếp phần còn lại tới hết hoặc tới `maxBytes + drainGraceBytes` rồi
 * mới reject — lúc đó kết nối đã sạch, caller ghi được 413 thật. Vượt cả hạn
 * hút-thêm ⇒ cắt kết nối (nhánh DUY NHẤT còn destroy), nên một client gửi vô hạn
 * vẫn bị chặn; trường hợp client nhỏ giọt mãi không kết thúc do `requestTimeout`
 * của Node (mặc định 5 phút) cắt.
 *
 * @param {object} req - Node IncomingMessage
 * @param {number} [maxBytes] - trần kích thước thân request
 * @param {{ drainGraceBytes?: number }} [opts]
 * @returns {Promise<string>}
 */
export function readBodyLimited(req, maxBytes = MAX_BODY_BYTES, { drainGraceBytes = DRAIN_GRACE_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let tooLarge = null;
    const drainLimit = maxBytes + drainGraceBytes;
    /** Huỷ socket — CHỈ dùng cho lỗi kết nối và cho thân vượt cả hạn hút-thêm. */
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
      req.destroy();
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        if (!tooLarge) {
          tooLarge = Object.assign(new Error("Payload too large"), { code: "PAYLOAD_TOO_LARGE" });
        }
        chunks.length = 0; // phần đã đọc chắc chắn bị bỏ ⇒ giải phóng RAM
        if (size > drainLimit) fail(tooLarge);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      // Thân quá cỡ đã được hút hết ⇒ reject TRÊN KẾT NỐI SẠCH để caller ghi 413.
      if (tooLarge) reject(tooLarge);
      else resolve(Buffer.concat(chunks).toString("utf-8"));
    });
    req.on("error", (err) => fail(err));
  });
}
