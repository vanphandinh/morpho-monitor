/**
 * Webapp server bootstrap.
 *
 * Chỉ còn: load cấu hình, đọc webapp.html, inject `window.MORPHO_CONFIG`
 * (derive từ shared.mjs), SSL, gắn handler từ webapp-handler.mjs, listen.
 * Business logic nằm trong webapp-handler.mjs để test import được mà không
 * kích hoạt listen.
 */
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AUTO_MARKETS_CONFIG,
  AUTO_MARKETS_FILE,
  CHAIN,
  WEBAPP_PORT,
  PRESIGNED_FILE,
  MARKETS_FILE,
  MARKETS_OVERRIDES_FILE,
  USE_SSL,
  SSL_CERT_PATH,
  SSL_KEY_PATH,
  webappSslEnabled,
  LENDER_ADDRESS,
  PROXY_RPC_URL,
  PUBLIC_RPC_REFRESH_HOURS,
  PUBLIC_RPC_HEALTH_PATH,
  PUBLIC_RPC_CACHE_MAX_AGE_HOURS,
  CHAIN_ID,
  MORPHO_BLUE_ADDRESS,
  envList,
} from "./shared.mjs";
import { addGlobalErrorHandlers } from "./rpc-client.mjs";
import {
  DEFAULT_AUTO_MARKETS_FILE,
  DEFAULT_MANUAL_MARKETS_FILE,
  DEFAULT_MARKETS_OVERRIDES_FILE,
  resolveMarkets,
  resolveMarketsFilePath,
} from "./market-discovery.mjs";
import { createRequestHandler } from "./webapp-handler.mjs";
import { assertWebappAuthConfig } from "./webapp-config.mjs";
import { createHybridRpcServing, refreshHoursToMs } from "./webapp-serving.mjs";

// Global error handlers — prevent crashes from unhandled rejections
addGlobalErrorHandlers("webapp-server");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = WEBAPP_PORT;
const WEBAPP_FILE = path.join(__dirname, "webapp.html");
// Audit A.1: script chính là module riêng (được lint + test) chứ không còn inline
// trong webapp.html, nên nó phải được phục vụ như một file tĩnh.
const WEBAPP_APP_FILE = path.join(__dirname, "webapp-app.mjs");
// Audit A.1b: logic thuần dùng chung cho browser và test. webapp-app.mjs import
// nó qua `./webapp-logic.mjs` nên nó cũng phải được phục vụ như file tĩnh.
const WEBAPP_LOGIC_FILE = path.join(__dirname, "webapp-logic.mjs");
// Audit P2.7 + P5: các module browser tách từ webapp-app.mjs — app import chúng nên
// chúng cũng PHẢI được phục vụ như file tĩnh (xem handler `scripts`). Thiếu một file
// ⇒ import của browser trả 404 ⇒ module không nạp ⇒ UI chết lặng, nên đọc lúc khởi
// động và fail-fast (không để lộ ra lúc người dùng bấm nút).
const PRESIGNED_PATH = path.join(__dirname, PRESIGNED_FILE);

const configuredMarkets = await resolveMarkets({
  marketsFile: resolveMarketsFilePath(__dirname, MARKETS_FILE, DEFAULT_MANUAL_MARKETS_FILE),
  autoMarketsFile: resolveMarketsFilePath(__dirname, AUTO_MARKETS_FILE, DEFAULT_AUTO_MARKETS_FILE),
  overridesFile: resolveMarketsFilePath(__dirname, MARKETS_OVERRIDES_FILE, DEFAULT_MARKETS_OVERRIDES_FILE),
  lenderAddress: LENDER_ADDRESS,
  chainId: CHAIN_ID,
  morphoBlueAddress: MORPHO_BLUE_ADDRESS,
  canonicalMorphoBlueAddress: CHAIN.morphoBlueAddress,
  ...AUTO_MARKETS_CONFIG,
});

// Read the HTML file once at startup
let htmlContent;
try {
  htmlContent = fs.readFileSync(WEBAPP_FILE, "utf-8");
} catch {
  console.error(`❌ Không tìm thấy ${WEBAPP_FILE}. Hãy tạo file webapp.html trước.`);
  process.exit(1);
}

// Lớp hybrid RPC (2026-09-27): orchestration nằm ở webapp-serving.mjs
// (createHybridRpcServing) — factory test được, sở hữu duy nhất state
// verified/serving. Boot KHÔNG chờ probe: request đầu dùng cache/fallback,
// refresh nền rebuild HTML sau mỗi chu kỳ (tab mở lâu không cần F5).
let serving; // assigned trong try/exit bên dưới
try {
  serving = createHybridRpcServing({
    markets: configuredMarkets,
    htmlContent,
    lenderAddress: LENDER_ADDRESS,
    proxyRpcUrl: PROXY_RPC_URL,
    chainId: CHAIN_ID,
    morphoBlueAddress: MORPHO_BLUE_ADDRESS,
    // `PUBLIC_RPC_URLS=` (rỗng) nghĩa là "dùng config", không phải override.
    // envList cũng bỏ khoảng trắng/phần tử rỗng, khớp .env.example.
    operatorOverrodePublicRpcs: envList("PUBLIC_RPC_URLS", []).length > 0,
    refreshEnabled: PUBLIC_RPC_REFRESH_HOURS > 0,
    refreshHoursMs: refreshHoursToMs(PUBLIC_RPC_REFRESH_HOURS),
    cachePath: path.join(__dirname, PUBLIC_RPC_HEALTH_PATH),
    maxAgeHours: PUBLIC_RPC_CACHE_MAX_AGE_HOURS,
  });
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
// Boot log đọc serving.getConfig(); refresh nền start sau (unref'd).
const servingConfig = serving.getConfig();
serving.startRefreshTimer();
// Probe nền NGAY lúc boot (không await — boot không phụ thuộc mạng ngoài);
// chỉ khi lớp hybrid thực sự bật (operator override ⇒ chỉ dùng danh sách tĩnh).
if (serving.isActive()) serving.refreshOnce();

// Đọc module app một lần lúc khởi động, fail-fast cùng kiểu với webapp.html:
// thiếu file này thì trang tải được nhưng KHÔNG có JS nào chạy (UI chết lặng).
let appScript;
try {
  appScript = fs.readFileSync(WEBAPP_APP_FILE, "utf-8");
} catch {
  console.error(`❌ Không tìm thấy ${WEBAPP_APP_FILE}. Đây là script chính của webapp.`);
  process.exit(1);
}

// Thiếu file này thì import `./webapp-logic.mjs` của app trả 404 và UI chết lặng
// (không handler nào tồn tại) ⇒ fail-fast cùng kiểu với webapp.html.
let logicScript;
try {
  logicScript = fs.readFileSync(WEBAPP_LOGIC_FILE, "utf-8");
} catch {
  console.error(`❌ Không tìm thấy ${WEBAPP_LOGIC_FILE}. webapp-app.mjs import file này.`);
  process.exit(1);
}

// Audit P2.7: cùng lý do — thiếu file thì import trong app trả 404 ⇒ UI chết lặng.
const readBrowserModule = (file, importedBy) => {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch {
    console.error(`❌ Không tìm thấy ${file}. ${importedBy} import file này.`);
    process.exit(1);
  }
};
const browserModule = (name) => readBrowserModule(path.join(__dirname, name), "webapp-app.mjs");

// Fail closed khi thiếu INTERNAL_AUTH_SECRET (audit 2026-09-24 P1): không có
// secret nội bộ thì MỌI request (kể cả DELETE bundle đã ký) đều được coi là đã xác thực.
// Dev local chủ đích tắt bằng WEBAPP_ALLOW_INSECURE=1 (kèm cảnh báo đỏ).
let authMode;
try {
  authMode = assertWebappAuthConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
if (authMode.warning) console.warn(authMode.warning);

// ---- SSL/TLS setup ----
// nginx terminate TLS công khai ⇒ WEBAPP_SSL=0 cho webapp nghe HTTP nội bộ;
// proxy RPC vẫn đọc USE_SSL/SSL_* độc lập.
const useWebappSsl = webappSslEnabled();
let sslOptions = null;
if (useWebappSsl) {
  try {
    sslOptions = {
      cert: fs.readFileSync(SSL_CERT_PATH, "utf-8"),
      key: fs.readFileSync(SSL_KEY_PATH, "utf-8"),
    };
  } catch (err) {
    console.error(`❌ Không đọc được chứng chỉ SSL: ${err.message}`);
    process.exit(1);
  }
}

const createServer = (requestHandler) =>
  useWebappSsl ? https.createServer(sslOptions, requestHandler) : http.createServer(requestHandler);

const handler = createRequestHandler({
  presignedPath: PRESIGNED_PATH,
  markets: configuredMarkets,
  content: () => serving.getHtml(), // hàm ⇒ handler đọc HTML mỗi request (config RPC tự tươi)
  appScript,
  logicScript,
  scripts: {
    "webapp-base-path.mjs": browserModule("webapp-base-path.mjs"),
    "webapp-render.mjs": browserModule("webapp-render.mjs"),
    "webapp-wallet.mjs": browserModule("webapp-wallet.mjs"),
    "webapp-state.mjs": browserModule("webapp-state.mjs"),
    "webapp-shell.mjs": browserModule("webapp-shell.mjs"),
    "webapp-overview.mjs": browserModule("webapp-overview.mjs"),
    "webapp-presign-bundles.mjs": browserModule("webapp-presign-bundles.mjs"),
    "webapp-presign.mjs": browserModule("webapp-presign.mjs"),
    "webapp-withdraw.mjs": browserModule("webapp-withdraw.mjs"),
  },
});

// Challenge/rate-limit state nằm trong closure của handler (M10); vòng dọn
// định kỳ do bootstrap sở hữu và được cancel khi shutdown.
const cleanupTimer = handler.startCleanupTimer();

const server = createServer(handler);

const proto = useWebappSsl ? "https" : "http";
server.listen(PORT, "0.0.0.0", () => {
  console.log("╔══════════════════════════════════════════════════════════╗");
  console.log("║   Morpho Blue - Withdrawal Webapp Server               ║");
  console.log("╚══════════════════════════════════════════════════════════╝");
  console.log("");
  console.log(`  🌐 Webapp đang chạy tại: ${proto}://0.0.0.0:${PORT}`);
  console.log(`  📱 Local:               ${proto}://localhost:${PORT}`);
  console.log(`  ⛓️  Chain:              ${servingConfig.chainName} (${servingConfig.chainId}) — Morpho ${servingConfig.morphoBlueAddress}`);
  console.log(`  🔌 Proxy RPC (browser): ${servingConfig.proxyRpcUrl}`);
  console.log(`  📡 Browser RPC URLs:    ${servingConfig.rpcUrls.length} endpoint(s)` +
    (servingConfig.rpcVerifiedAt ? ` (verified ${servingConfig.rpcVerifiedAt})` : " (fallback tĩnh)"));
  console.log(`  👛 Lender:              ${servingConfig.lenderAddress}`);
  if (useWebappSsl) console.log(`  🔒 SSL enabled — cert: ${SSL_CERT_PATH}`);
  else if (USE_SSL) console.log("  🔒 TLS webapp đã tắt (WEBAPP_SSL) — nginx terminate TLS; webapp chạy HTTP nội bộ.");
  console.log("");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("  Nhấn Ctrl+C để dừng");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
});

const shutdown = (signal) => {
  console.log(`\n🛑 Nhận ${signal}, đang dừng server...`);
  if (cleanupTimer) clearInterval(cleanupTimer);
  server.close(() => process.exit(0));
};
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
