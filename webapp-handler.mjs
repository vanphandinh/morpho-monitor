/**
 * Pure HTTP request handler for the presign webapp API.
 * Tách riêng khỏi webapp-server.mjs để test import được production handler
 * mà không kích hoạt loadMarkets/listen. Mọi response đều gửi SAU khi
 * mutation commit (deferred response) — không bao giờ 200 trước khi guard chạy.
 */
import crypto from "node:crypto";
import {
  LENDER_ADDRESS,
  MORPHO_BLUE_ADDRESS,
  CHAIN_ID,
  PROXY_RPC_URL,
  INTERNAL_AUTH_SECRET,
  MAX_BODY_BYTES,
  SESSION_EXPIRY_MS,
  CHALLENGE_EXPIRY_MS,
  recoverSignerAddress,
  readBodyLimited,
} from "./shared.mjs";
import { LOCK_STALE } from "./file-lock.mjs";
import { createSessionToken, verifyToken, checkInternalSecret } from "./auth.mjs";
import {
  requireConfiguredMarket,
  MARKET_INPUT_INVALID,
  MARKET_NOT_CONFIGURED,
} from "./market-config.mjs";
import { readRegistry, updateRegistry, registrySummary, marketBundles, nonceRounds, bundleKey, bundleBelongsToLender, normalizeLenderAddress, ACTIVE_CLAIM_CONFLICT } from "./presigned-store.mjs";
import { verifyPresignedBundle } from "./presign-verify.mjs";

// Rate limit for /api/challenge: max 10 requests per minute per IP
const CHALLENGE_RATE_LIMIT_WINDOW_MS = 60_000;
const CHALLENGE_RATE_LIMIT_MAX = 10;
const CLEANUP_INTERVAL_MS = 2 * 60 * 1000;
/** Đường dẫn module browser phục vụ tĩnh (`/webapp-*.mjs`). */
const BROWSER_MODULE_RE = /^\/[A-Za-z0-9_.-]+\.mjs$/;

/** Map a thrown error to an HTTP status (400/404/409/503 for known codes; 500 otherwise). */
/**
 * Body lỗi thống nhất: mã lỗi PHẢI đi cùng HTTP status (audit 2026-09-26).
 *
 * Vì sao cần: `/api/presign` từ chối rung đã chết bằng 409 `NONCE_NOT_CLAIMABLE`, proxy relay chuyển
 * tiếp `code` cho webapp, và `saveToServer` tự phục hồi dựa vào CHÍNH `code` đó — nhưng handler chỉ map
 * code ⇒ HTTP status rồi BỎ code khỏi body, nên ở production relay không có gì để chuyển và nhánh phục
 * hồi không bao giờ chạy (bấm Lưu lại nhận đúng 409 đó, không lối ra). Hai lớp test bọc hai ĐẦU đường
 * (proxy giả định server có `code`; webapp giả lập API có `code`) nên khe ở GIỮA không ai thấy.
 * Bất biến: lỗi nào có `code` thì body có `code` — lỗi không có mã thì body y như cũ.
 */
function errorPayload(err) {
  return { ok: false, error: err.message, ...(err?.code ? { code: err.code } : {}) };
}

export function statusForError(err) {
  if (err?.code === MARKET_INPUT_INVALID) return 400;
  if (err?.code === MARKET_NOT_CONFIGURED) return 404;
  if (err?.code === ACTIVE_CLAIM_CONFLICT) return 409;
  if (err?.code === NONCE_NOT_CLAIMABLE) return 409;
  // Stale cross-process lock: the registry cannot be read/written right now.
  if (err?.code === LOCK_STALE) return 503;
  return 500;
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

/**
 * Lifecycle fields the browser may never inject into a persisted bundle.
 * POST /api/presign stores verified PENDING data only; the broadcaster owns
 * the broadcasting/submitted/failed lifecycle.
 */
const CLIENT_FORBIDDEN_FIELDS = ["status", "txHash", "rawTx", "broadcastingAt", "broadcastingTier", "minedAt", "submittedAt", "terminalAt", "reason", "error"];

/**
 * Statuses that are inert history: they hold no claim, so merging a new tier into
 * them is meaningless — their nonce is consumed forever (`superseded` (audit R1)
 * means another transaction took the slot) and the POST path now refuses it with
 * NONCE_NOT_CLAIMABLE instead of replacing the record with a `pending` one.
 */
const HISTORY_STATUSES = ["broadcasting", "submitted", "failed", "superseded"];

/**
 * Trạng thái KHÔNG được nhận thêm tier: nonce đã bị tiêu thụ vĩnh viễn
 * (`submitted`/`failed`/`superseded`/`expired` — chữ ký ở nonce đó không bao giờ mine được nữa),
 * nội dung bundle đã hỏng (`invalid`), hoặc đang có claim sống (`broadcasting` — bị chặn sớm bằng
 * nhánh riêng bên dưới, có thông báo riêng).
 *
 * Trước fix (chẩn đoán 2026-09-26), `expired` không nằm trong tập này và cũng không nằm trong
 * `HISTORY_STATUSES`, nên POST cùng nonce ghi đè rung đã chết thành `pending` — hồi sinh nó và nhét
 * tier mới vào đúng "bundle nonce cũ". Rung RỖNG (`withdrawals: []`, đúng dạng `…@2550` trong
 * `presigned.json` thật) còn lọt qua cả hai điều kiện của nhánh merge vì nhánh đó chỉ chạy khi
 * `old.withdrawals.length > 0`. Test ghim: `__tests__/presigned-expired-rung.test.mjs`.
 */
const NON_MERGEABLE_STATUSES = new Set([...HISTORY_STATUSES, "expired", "invalid"]);

/** Mã lỗi: nonce của bundle đích đã tiêu thụ/hết hạn nên không được ghi thêm tier vào đó. */
export const NONCE_NOT_CLAIMABLE = "NONCE_NOT_CLAIMABLE";

function sanitizePendingBundle(input) {
  const bundle = { ...input };
  for (const field of CLIENT_FORBIDDEN_FIELDS) delete bundle[field];
  bundle.status = "pending";
  return bundle;
}

/**
 * Build the request handler. Injectable deps keep tests on the production
 * HTTP process instead of copied route logic.
 *
 * @param {object} deps
 * @param {string} deps.presignedPath - registry file path
 * @param {Array<{id: string}>} deps.markets - configured market allow-list
 * @param {string|(() => string)} deps.content - HTML served at "/". Hàm được
 *   gọi MỖI request GET/HEAD trang chính: cho phép bootstrap build lại HTML
 *   khi danh sách RPC verified thay đổi giữa chừng (lớp hybrid, 2026-09-27).
 *   Truyền string vẫn hoạt động như cũ (test cũ không đổi).
 * @param {string} [deps.proxyUrl] - proxy base URL for /api/bundle relay
 * @param {string} [deps.internalAuthSecret] - internal secret for proxy relay
 * @param {typeof fetch} [deps.fetchImpl] - injectable fetch for proxy relay
 */
export function createRequestHandler({
  presignedPath,
  markets,
  content,
  // Audit A.1: script chính của webapp là module riêng (webapp-app.mjs) — được
  // lint + import được trong test — nên nó được phục vụ ở đây thay vì nằm inline
  // trong HTML. Không truyền thì route trả 404 (tương thích với test cũ).
  appScript = null,
  // Audit A.1b: logic thuần dùng chung (webapp-logic.mjs). webapp-app.mjs import
  // nó bằng đường dẫn tương đối `./webapp-logic.mjs`, nên nó PHẢI được phục vụ ở
  // cùng gốc: thiếu route này thì browser nhận 404 cho import và TOÀN BỘ UI chết
  // lặng (module không nạp được ⇒ không handler nào tồn tại).
  logicScript = null,
  // P2.7: map tên-module → source cho MỌI module browser (webapp-app/logic/
  // wallet/render...). Bootstrap nạp chúng lúc khởi động. `appScript`/`logicScript`
  // ở trên vẫn được nhận để tương thích handler/test cũ.
  scripts = null,
  proxyUrl = PROXY_RPC_URL.replace(/\/+$/, ""),
  internalAuthSecret = INTERNAL_AUTH_SECRET,
  fetchImpl = fetch,
} = {}) {
  const requireMarket = (marketId) => requireConfiguredMarket(markets, marketId);
  const scriptSources = {
    ...(appScript ? { "webapp-app.mjs": appScript } : {}),
    ...(logicScript ? { "webapp-logic.mjs": logicScript } : {}),
    ...scripts,
  };

  // Per-handler state (M10): không chia sẻ giữa các test/handler khác nhau.
  const challenges = new Map(); // challenge → { address, createdAt, expiresAt }
  const challengeRateLimit = new Map(); // IP → { count, windowStart }

  /** Drop expired challenges and stale rate-limit windows. */
  const sweepExpired = () => {
    const now = Date.now();
    for (const [key, val] of challenges) {
      if (now > val.expiresAt) challenges.delete(key);
    }
    for (const [ip, entry] of challengeRateLimit) {
      if (now - entry.windowStart > CHALLENGE_RATE_LIMIT_WINDOW_MS) challengeRateLimit.delete(ip);
    }
  };

  const handler = async (req, res) => {
    // Exact pathname routing: `/api/presignXYZ` không còn khớp `/api/presign`.
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    // ---- API: GET /api/challenge ----
    if (req.method === "GET" && pathname === "/api/challenge") {
      // Prefer socket address (X-Forwarded-For spoofable khi không có trusted proxy)
      const ip = req.socket.remoteAddress || "unknown";
      const now = Date.now();
      const rl = challengeRateLimit.get(ip);
      if (rl && now - rl.windowStart < CHALLENGE_RATE_LIMIT_WINDOW_MS) {
        if (rl.count >= CHALLENGE_RATE_LIMIT_MAX) {
          sendJson(res, 429, { ok: false, error: "Too many requests. Try again later." });
          return;
        }
        rl.count++;
      } else {
        challengeRateLimit.set(ip, { count: 1, windowStart: now });
      }

      const challenge = crypto.randomBytes(16).toString("hex");
      challenges.set(challenge, {
        address: LENDER_ADDRESS,
        createdAt: now,
        expiresAt: now + CHALLENGE_EXPIRY_MS,
      });
      sendJson(res, 200, {
        ok: true,
        challenge,
        message: `Morpho Blue Monitor\n\nSign in with address: ${LENDER_ADDRESS}\nNonce: ${challenge}`,
        expiresAt: new Date(now + CHALLENGE_EXPIRY_MS).toISOString(),
      });
      return;
    }

    // ---- API: POST /api/auth ----
    if (req.method === "POST" && pathname === "/api/auth") {
      let body;
      try {
        body = await readBodyLimited(req, MAX_BODY_BYTES);
      } catch (err) {
        sendJson(res, err.code === "PAYLOAD_TOO_LARGE" ? 413 : 400, { ok: false, error: err.message });
        return;
      }
      try {
        const { address, signature, challenge: challengeStr } = JSON.parse(body);

        if (!address || !signature || !challengeStr) {
          sendJson(res, 400, { ok: false, error: "Missing address, signature, or challenge" });
          return;
        }

        const challengeData = challenges.get(challengeStr);
        if (!challengeData || Date.now() > challengeData.expiresAt) {
          challenges.delete(challengeStr);
          sendJson(res, 401, { ok: false, error: "Challenge expired or invalid. Request a new one." });
          return;
        }

        if (address.toLowerCase() !== LENDER_ADDRESS.toLowerCase()) {
          challenges.delete(challengeStr);
          sendJson(res, 403, { ok: false, error: `Address ${address} is not the lender (${LENDER_ADDRESS})` });
          return;
        }

        const message = `Morpho Blue Monitor\n\nSign in with address: ${LENDER_ADDRESS}\nNonce: ${challengeStr}`;
        const recovered = await recoverSignerAddress(message, signature);

        if (!recovered || recovered !== LENDER_ADDRESS.toLowerCase()) {
          challenges.delete(challengeStr);
          sendJson(res, 401, { ok: false, error: "Signature verification failed" });
          return;
        }

        challenges.delete(challengeStr);
        const token = createSessionToken(recovered, SESSION_EXPIRY_MS);
        const now = Date.now();
        const expiresAt = new Date(now + SESSION_EXPIRY_MS).toISOString();

        console.log(
          `[${new Date().toISOString()}] 🔑 New session for ${recovered} ` +
            `(expires ${new Date(now + SESSION_EXPIRY_MS).toLocaleString("vi-VN")})`
        );

        sendJson(res, 200, { ok: true, token, expiresAt });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    // ---- API: GET /api/presign ----
    // ---- API: GET /api/overview — trạng thái bundle của MỌI market ----
    // Auth như /api/presign (đọc registry). Trả summary theo allow-list;
    // market không có bundle → { exists: false }. Nonce on-chain không nằm ở
    // đây (webapp không chạy RPC server-side); browser tự tính cảnh báo
    // trùng nonce từ các nonce của bundle.
    if (req.method === "GET" && pathname === "/api/overview") {
      if (!verifyToken(req, LENDER_ADDRESS)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      try {
        const registry = readRegistry(presignedPath);
        // Multi-nonce ladder (v3): mỗi market có THỂ giữ nhiều bundle (nonce
        // liên tiếp). Trả ladder nonce tăng dần + rounds cùng nonce để browser
        // vẽ overview và cảnh báo race. Chỉ bundle của LENDER_ADDRESS hiện tại:
        // volume có thể còn bundle của lender cũ sau khi đổi .env.
        const rounds = nonceRounds(registry, LENDER_ADDRESS, { includeAmbiguous: true })
          .map(({ nonce, entries }) => ({
            nonce,
            markets: entries
              .map((e) => ({ id: e.marketId, key: e.key, ...registrySummary(e.bundle) }))
              .sort((a, b) => (markets.findIndex((m) => m.id === a.id) - markets.findIndex((m) => m.id === b.id))),
          }));
        sendJson(res, 200, {
          ok: true,
          lenderAddress: LENDER_ADDRESS,
          markets: markets.map((market) => ({
            id: market.id,
            ladder: marketBundles(registry, market.id, LENDER_ADDRESS, { includeAmbiguous: true }).map(({ key, bundle }) => ({ key, ...registrySummary(bundle) })),
          })),
          rounds,
        });
      } catch (err) {
        sendJson(res, statusForError(err), errorPayload(err));
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/presign") {
      if (!verifyToken(req, LENDER_ADDRESS)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      try {
        const marketId = requireMarket(new URL(req.url, "http://localhost").searchParams.get("market"));
        // v3: trả LADDER — mọi bundle của market này, nonce tăng dần, chỉ lender hiện tại.
        const ladder = marketBundles(readRegistry(presignedPath), marketId, LENDER_ADDRESS, { includeAmbiguous: true })
          .map(({ key, bundle }) => ({ key, ...registrySummary(bundle) }));
        const head = ladder[0];
        sendJson(res, 200, {
          ok: true,
          ladder,
          // Back-compat head: bundle nonce thấp nhất (shape cũ per-market).
          ...(head ? { ...head } : { exists: false }),
        });
      } catch (err) {
        sendJson(res, statusForError(err), { ...errorPayload(err), exists: false });
      }
      return;
    }

    // ---- API: POST /api/bundle — relay metadata từ frontend sang proxy ----
    if (req.method === "POST" && pathname === "/api/bundle") {
      if (!verifyToken(req, LENDER_ADDRESS)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      let body;
      try {
        body = await readBodyLimited(req, MAX_BODY_BYTES);
      } catch (err) {
        sendJson(res, err.code === "PAYLOAD_TOO_LARGE" ? 413 : 400, { ok: false, error: err.message });
        return;
      }
      try {
        const authHeader = internalAuthSecret
          ? "Basic " + Buffer.from(":" + internalAuthSecret).toString("base64")
          : null;
        const proxyResp = await fetchImpl(`${proxyUrl}/bundle`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(authHeader ? { "Authorization": authHeader } : {}),
          },
          body,
        });
        const result = await proxyResp.json();
        sendJson(res, proxyResp.status, result);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: "Proxy unreachable: " + err.message });
      }
      return;
    }

    // ---- API: GET /api/captured — proxy đã capture chữ ký nào (hash + nonce thật) ----
    // Relay đúng khuôn POST /api/bundle (Bearer của phiên → Basic nội bộ), chỉ khác chiều: browser
    // hỏi "chữ ký tôi vừa gửi nằm ở nonce nào". Đây là nguồn DUY NHẤT của bằng chứng đó — nonce
    // chỉ tồn tại trong byte đã ký, mà browser không bao giờ giữ signedTx. Có đường này thì webapp
    // phát hiện được ví bỏ qua nonce NGAY khi ký, thay vì để bước Lưu nổ 400 trần (chẩn đoán
    // 2026-09-26). Không có state mới ở server: chỉ chuyển tiếp.
    if (req.method === "GET" && pathname === "/api/captured") {
      if (!verifyToken(req, LENDER_ADDRESS)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      try {
        const authHeader = internalAuthSecret
          ? "Basic " + Buffer.from(":" + internalAuthSecret).toString("base64")
          : null;
        const proxyResp = await fetchImpl(`${proxyUrl}/captured`, {
          headers: authHeader ? { Authorization: authHeader } : {},
        });
        const result = await proxyResp.json();
        sendJson(res, proxyResp.status, result);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: "Proxy unreachable: " + err.message });
      }
      return;
    }

    // ---- Block access to sensitive files ----
    const blockedPatterns = [/\.(json|env|log|tar)$/i];
    if (req.method === "GET" && blockedPatterns.some(p => p.test(pathname))) {
      sendJson(res, 403, { ok: false, error: "Forbidden" });
      return;
    }

    // ---- API: DELETE /api/presign ----
    if (req.method === "DELETE" && pathname === "/api/presign") {
      if (!verifyToken(req, LENDER_ADDRESS)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      const urlObj = new URL(req.url, "http://localhost");
      const tierIdx = urlObj.searchParams.get("tier");

      try {
        const marketId = requireMarket(urlObj.searchParams.get("market"));
        const nonceParam = urlObj.searchParams.get("nonce");
        // Kiểm rẻ tiền trước lock (P0.2); giới hạn trên phải chờ đọc registry.
        const tierIndex = tierIdx === null ? null : parseInt(tierIdx, 10);
        if (tierIdx !== null && (isNaN(tierIndex) || tierIndex < 0)) {
          throw Object.assign(new Error(`Invalid tier index: ${tierIdx}`), { code: MARKET_INPUT_INVALID });
        }
        let outcome;
        await updateRegistry(presignedPath, (registry) => {
          // v3: bundles are keyed `marketId@nonce`. DELETE without nonce →
          // delete EVERY bundle of this market (old per-market semantics,
          // still guarded by the active-claim check). With nonce → only that
          // ladder rung.
          const targets = marketBundles(registry, marketId, LENDER_ADDRESS, { includeAmbiguous: true });
          if (tierIdx !== null) {
            // v3 ladder: `tier` KHÔNG kèm `nonce` là mơ hồ khi market có nhiều
            // rung — trước fix luôn sửa rung nonce thấp nhất, có thể khác rung
            // user đang xem ⇒ mất tier ở sai rung mà vẫn trả ok (audit F3).
            if (nonceParam === null && targets.length > 1) {
              throw Object.assign(
                new Error(`market có ${targets.length} rung bundle — cần chỉ định ?nonce=<n> để xóa tier đúng rung`),
                { code: MARKET_INPUT_INVALID }
              );
            }
            const rung = nonceParam !== null ? targets.filter((t) => String(t.bundle.nonce) === nonceParam) : targets;
            const bundle = rung[0]?.bundle;
            if (nonceParam !== null && !bundle) {
              throw Object.assign(
                new Error(`market này không có bundle ở nonce ${nonceParam}`),
                { code: MARKET_INPUT_INVALID }
              );
            }
            if (bundle) {
              const idx = tierIndex;
              if (isNaN(idx) || idx < 0 || idx >= (bundle.withdrawals?.length || 0)) {
                throw Object.assign(new Error(`Invalid tier index: ${tierIdx}`), { code: MARKET_INPUT_INVALID });
              }
              const removed = bundle.withdrawals.splice(idx, 1)[0];
              console.log(
                `[${new Date().toISOString()}] 🗑️  Removed tier "${removed.label}" from presigned bundle ${rung[0].key} (${bundle.withdrawals.length} remaining)`
              );
              outcome = { ok: true, removed: removed.label, remaining: bundle.withdrawals.length };
            } else {
              outcome = { ok: true, removed: null, remaining: 0 };
            }
          } else if (nonceParam !== null) {
            // Rung-scoped delete: `?nonce=` mà KHÔNG có `tier` (audit 2026-09-26). Trước fix nhánh
            // này bỏ qua `nonce` và xoá MỌI rung của market — trái với chính comment ngay trên
            // ("With nonce → only that ladder rung"): client tưởng đang xoá đúng rung lại nhận cả
            // bậc thang bị xoá, im lặng. Không thấy rung ⇒ 400, giống nhánh theo tier.
            const rung = targets.filter((t) => String(t.bundle?.nonce) === nonceParam);
            if (!rung[0]?.bundle) {
              throw Object.assign(
                new Error(`market này không có bundle ở nonce ${nonceParam}`),
                { code: MARKET_INPUT_INVALID }
              );
            }
            delete registry.bundles[rung[0].key];
            console.log(
              `[${new Date().toISOString()}] 🗑️  Presigned rung deleted for market ${marketId.slice(0, 12)}… (nonce ${nonceParam}, ${targets.length - 1} rung còn lại)`
            );
            outcome = { ok: true, deleted: 1, nonce: Number(nonceParam), remaining: targets.length - 1 };
          } else {
            let deleted = 0;
            for (const { key, bundle } of targets) {
              if (bundle) deleted++;
              delete registry.bundles[key];
            }
            console.log(
              `[${new Date().toISOString()}] 🗑️  Presigned bundle deleted for market ${marketId.slice(0, 12)}… (${deleted} bundle)`
            );
            outcome = { ok: true, deleted };
          }
        }, { origin: "user", lenderAddress: LENDER_ADDRESS });
        // Response only after the mutation committed (guard passed).
        sendJson(res, 200, outcome);
      } catch (err) {
        sendJson(res, statusForError(err), errorPayload(err));
      }
      return;
    }

    // ---- API: POST /api/presign ----
    if (req.method === "POST" && pathname === "/api/presign") {
      const session = verifyToken(req, LENDER_ADDRESS);
      const isInternal = checkInternalSecret(req);
      if (!session && !isInternal) {
        console.warn(
          `[${new Date().toISOString()}] 🔒 POST /api/presign rejected: invalid credentials`
        );
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      let body;
      try {
        body = await readBodyLimited(req, MAX_BODY_BYTES);
      } catch (err) {
        sendJson(res, err.code === "PAYLOAD_TOO_LARGE" ? 413 : 400, { ok: false, error: err.message });
        return;
      }

      try {
        // Validate TRƯỚC khi lấy lock (audit P0.2): parse JSON, kiểm withdrawals,
        // allow-list market, version, nonce và verify calldata đều KHÔNG cần đọc
        // registry. Trước đây chúng nằm trong mutation nên một request rác vẫn
        // chiếm cross-process lock (và khi thư mục registry/vừa thiếu thì lỗi
        // lock — 500 — che mất lỗi validate — 400).
        let parsed;
        try { parsed = JSON.parse(body); } catch (err) {
          throw Object.assign(new Error(`Invalid JSON body: ${err.message}`), { code: MARKET_INPUT_INVALID });
        }
        if (!parsed.withdrawals || parsed.withdrawals.length === 0) {
          throw Object.assign(new Error("Invalid bundle: withdrawals empty"), { code: MARKET_INPUT_INVALID });
        }

        // Fail-closed: verify Morpho withdraw calldata trước khi persist
        const marketId = requireMarket(parsed.marketId);
        if (parsed.version !== 2) {
          throw Object.assign(new Error("Presigned bundle must use version 2"), { code: MARKET_INPUT_INVALID });
        }
        if (!Number.isFinite(Number(parsed.nonce))) {
          throw Object.assign(new Error("Presigned bundle requires a numeric nonce"), { code: MARKET_INPUT_INVALID });
        }
        const incoming = sanitizePendingBundle(parsed);
        incoming.marketId = marketId; // v3: bundle tự mang marketId của nó
        // Verify TRƯỚC khi stamp chain: bundle khai chain khác bị từ chối với
        // lỗi chainId rõ ràng (không bị overwrite rồi báo nhầm là bundle hỏng).
        // Chữ ký vẫn được kiểm chainId thật ở verifyWithdrawCalldata.
        const verified = await verifyPresignedBundle(incoming, {
          chainId: CHAIN_ID,
          morphoBlueAddress: MORPHO_BLUE_ADDRESS,
          lenderAddress: LENDER_ADDRESS,
          marketId,
        });
        if (!verified.ok) {
          throw Object.assign(new Error(`Calldata verify failed: ${verified.error}`), { code: MARKET_INPUT_INVALID });
        }
        // Server sở hữu identity sau khi verify: chữ ký đã recover ra đúng
        // LENDER_ADDRESS, nên stamp lại để bundle luôn có field scope kể cả
        // client cũ không gửi lenderAddress.
        incoming.lenderAddress = LENDER_ADDRESS;
        // Server sở hữu chain trong registry — không lưu chainId do client gửi.
        incoming.chainId = CHAIN_ID;

        let outcome;
        await updateRegistry(presignedPath, async (registry) => {
          let merged = incoming;
          let action = "saved";
          // Key của rung sẽ ghi. Rung được tra theo IDENTITY (marketId, nonce)
          // đọc từ VALUE — KHÔNG tra bằng key composite: registry v2 migrate giữ
          // nguyên key cũ (plain marketId) và key là opaque, nên tra bằng
          // `marketId@nonce` sẽ bỏ sót rung legacy ⇒ ghi thêm một rung trùng
          // identity, ladder báo race giả và broadcaster claim nhầm bản cũ (audit F1).
          let targetKey = bundleKey(marketId, incoming.nonce);

          {
            // Claim sống phải được phát hiện KỂ CẢ record legacy thiếu
            // lenderAddress: nó có thể là claim của chính lender hiện tại, và
            // bỏ qua sẽ cho phép ghi đè/orphan một tx đang bay (fail open).
            const allSameIdentity = marketBundles(registry, marketId, LENDER_ADDRESS, { includeAmbiguous: true })
              .filter(({ bundle }) => Number(bundle?.nonce) === Number(incoming.nonce));
            const sameIdentity = marketBundles(registry, marketId, LENDER_ADDRESS)
              .filter(({ bundle }) => Number(bundle?.nonce) === Number(incoming.nonce));

            // Claim sống phải được xử lý TRƯỚC khi chọn key để ghi: nếu bản sao
            // `broadcasting` đứng SAU bản `pending` (đúng thứ tự file mà bug
            // tra-key trước F1 tạo ra), `sameIdentity[0]` là bản pending ⇒ merged
            // được ghi vào bản pending và bản broadcasting không bị dọn ⇒ registry
            // còn HAI rung cùng identity (marketId, nonce) ⇒ overview báo race GIẢ
            // cho cùng một market, đúng triệu chứng mà F1 sinh ra để xoá (audit D4).
            // Ký lại một nonce đang được broadcast là mơ hồ ⇒ 409 rõ nghĩa, không
            // ghi gì (lifecycle guard cũng sẽ chặn — nay chặn sớm và có thông báo).
            const liveClaim = allSameIdentity.find(({ bundle }) => bundle?.status === "broadcasting");
            if (liveClaim) {
              throw Object.assign(
                new Error(
                  `nonce ${incoming.nonce} đang được broadcast (claim ${liveClaim.key}) — chờ tx mine hoặc lấy nonce mới rồi ký lại`
                ),
                { code: ACTIVE_CLAIM_CONFLICT }
              );
            }

            // Rung đã chết: nonce bị tiêu thụ vĩnh viễn ⇒ chữ ký mới ở nonce đó không thể mine.
            // Trả 409 rõ nghĩa thay vì hồi sinh record thành `pending` và thêm tier vào bundle nonce
            // cũ; registry không bị chạm (throw TRƯỚC mọi mutation). Dùng allSameIdentity:
            // record legacy thiếu lenderAddress vẫn có thể là rung CHẾT của chính lender
            // hiện tại; bỏ qua nó sẽ hồi sinh nonce đã tiêu thụ (D16/R1).
            const deadRung = allSameIdentity.find(({ bundle }) => NON_MERGEABLE_STATUSES.has(bundle?.status));
            if (deadRung) {
              throw Object.assign(
                new Error(
                  deadRung.bundle.status === "invalid"
                    // `invalid` là status NON_MERGEABLE DUY NHẤT không hàm ý nonce đã bị tiêu thụ: nó được
                    // set khi verify NỘI DUNG bundle thất bại, TRƯỚC mọi lần broadcast ⇒ nonce còn nguyên
                    // trên chain và chữ ký mới ở nonce đó vẫn hợp lệ sau khi xoá rung chặn. Mách "lấy nonce
                    // mới" ở đây là chỉ sai đường (audit 2026-09-26).
                    ? `nonce ${incoming.nonce} đang bị một rung cùng nonce chặn (bundle ${deadRung.key.slice(0, 22)}… ở trạng thái invalid) — nonce CHƯA bị tiêu thụ: xoá rung đó (nút 🗑 ở rung nonce ${incoming.nonce}, mục “Bundle trên server”) rồi lưu lại, chữ ký vẫn dùng được`
                    : `nonce ${incoming.nonce} đã hết hạn (bundle ${deadRung.key.slice(0, 22)}… ở trạng thái ${deadRung.bundle.status}) — lấy nonce mới rồi ký lại`
                ),
                { code: NONCE_NOT_CLAIMABLE }
              );
            }

            // Chỉ có record legacy không rõ lender (không có bundle nào thuộc
            // lender hiện tại ở identity này): không thể merge an toàn — có thể
            // là bundle của lender cũ, merge vào sẽ trộn chữ ký hai tài khoản.
            // Ghi một rung mới cùng identity cũng tạo ladder trùng. Fail closed;
            // người dùng ký ở nonce khác (hoặc operator dọn record legacy).
            if (sameIdentity.length === 0 && allSameIdentity.length > 0) {
              throw Object.assign(
                new Error(
                  `nonce ${incoming.nonce} đang có bundle legacy không có lenderAddress (${allSameIdentity[0].key.slice(0, 22)}…) — không thể merge an toàn; xoá rung đó trong mục “Bundle trên server” rồi lưu lại, hoặc ký ở nonce khác`
                ),
                { code: NONCE_NOT_CLAIMABLE }
              );
            }

            const target = sameIdentity[0];
            // Bản sao identity (state hỏng do bug tra-key trước F1): giữ bản đầu,
            // dọn MỌI bản còn lại — không còn nhánh `broadcasting` nào ở đây vì
            // claim sống đã bị chặn ở trên.
            for (const dup of sameIdentity.slice(1)) {
              delete registry.bundles[dup.key];
              console.log(
                `[${new Date().toISOString()}] 🧹 Deduped bundle ${dup.key.slice(0, 22)}… (trùng identity market ${marketId.slice(0, 10)}…@${incoming.nonce})`
              );
            }
            if (target) targetKey = target.key;
            // Key canonical vẫn có thể đang bị record của lender KHÁC chiếm
            // (broadcasting/terminal) sau khi đổi .env. Không ghi đè record đó:
            // chọn key có namespace lender cho bundle hiện tại để identity của
            // lender cũ vẫn nguyên vẹn và không chặn POST của lender mới.
            if (!target && registry.bundles[targetKey]
              && !bundleBelongsToLender(registry.bundles[targetKey], LENDER_ADDRESS, registry, { includeAmbiguous: true })) {
              targetKey = `${normalizeLenderAddress(LENDER_ADDRESS)}:${marketId}@${incoming.nonce}`;
            }
            try {
              const old = target?.bundle;
              if (old && old.withdrawals && old.withdrawals.length > 0 && !HISTORY_STATUSES.includes(old.status)) {
                if (Number(old.nonce) === Number(incoming.nonce)) {
                  const getMergeKey = (w) => {
                    if (w.type === "all-shares") return `__all_shares__`;
                    return w.amountWei || null;
                  };
                  const map = new Map();
                  let added = 0, replaced = 0;
                  for (const w of old.withdrawals) {
                    const key = getMergeKey(w);
                    if (key) map.set(key, w);
                  }
                  for (const w of incoming.withdrawals) {
                    const key = getMergeKey(w);
                    if (!key) continue;
                    if (map.has(key)) replaced++; else added++;
                    map.set(key, w);
                  }
                  merged = {
                    ...incoming,
                    createdAt: old.createdAt,
                    updatedAt: new Date().toISOString(),
                    withdrawals: [...map.values()],
                  };
                  const parts = [];
                  if (added > 0) parts.push(`${added} new`);
                  if (replaced > 0) parts.push(`${replaced} updated`);
                  if (map.size - added - replaced > 0) parts.push(`${map.size - added - replaced} kept`);
                  action = `merged (${parts.join(", ")})`;
                } else {
                  action = "replaced (new nonce)";
                }
              }
            } catch { /* malformed prior bundle — overwrite */ }
          }

          // Re-verify sau merge — tier cũ giữ lại cũng phải hợp lệ
          const mergedVerified = await verifyPresignedBundle(merged, {
            chainId: CHAIN_ID,
            morphoBlueAddress: MORPHO_BLUE_ADDRESS,
            lenderAddress: LENDER_ADDRESS,
            marketId,
          });
          if (!mergedVerified.ok) {
            throw Object.assign(new Error(`Merged bundle verify failed: ${mergedVerified.error}`), { code: MARKET_INPUT_INVALID });
          }

          const key = targetKey;
          registry.bundles[key] = merged;

          console.log(
            `[${new Date().toISOString()}] 📝 Presigned bundle ${action} at ${key.slice(0, 22)}…: ` +
              `${merged.withdrawals.length} tiers, nonce=${incoming.nonce}`
          );
          outcome = { ok: true, tiers: merged.withdrawals.length, action, key };
        }, { origin: "user", lenderAddress: LENDER_ADDRESS });
        // Response only after the mutation committed (guard passed).
        sendJson(res, 200, outcome);
      } catch (err) {
        sendJson(res, statusForError(err), errorPayload(err));
      }
      return;
    }

    // ---- Unknown API route: JSON 404, không rơi vào SPA HTML 200 ----
    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { ok: false, error: `Unknown API route: ${req.method} ${pathname}` });
      return;
    }

    // ---- Static: browser modules (A.1 / A.1b / P2.7) ----
    if (req.method === "GET" && BROWSER_MODULE_RE.test(pathname)) {
      const body = scriptSources[pathname.slice(1)];
      if (!body) {
        // Đường dẫn .mjs là module ĐÃ BIẾT mà chưa cấu hình ⇒ 404 JSON, KHÔNG rơi
        // vào SPA fallback: trả HTML 200 sẽ khiến browser bỏ qua import hỏng lặng lẽ.
        sendJson(res, 404, { ok: false, error: "app script not configured" });
        return;
      }
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Content-Type", "text/javascript; charset=utf-8");
      // Không cache: module đổi giữa các lần deploy, browser giữ bản cũ sẽ chạy
      // JS lệch với HTML (đúng lớp lỗi mà việc tách file này muốn tránh).
      res.setHeader("Cache-Control", "no-store");
      res.writeHead(200);
      res.end(body);
      return;
    }

    // ---- Static webapp ----
    // Security headers
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Type", "text/html; charset=utf-8");

    res.on("error", (err) => {
      if (err.code !== "EPIPE" && err.code !== "ECONNRESET") {
        console.error(`[${new Date().toISOString()}] ⚠️ Response error:`, err.message);
      }
    });

    // content có thể là string hoặc hàm trả string (lớp hybrid RPC: HTML
    // rebuild khi danh sách verified đổi — webapp-server.mjs). build failure
    // giữa chừng không được phép chết request: giữ servingHtml cũ.
    let body;
    try {
      body = typeof content === "function" ? content() : content;
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ⚠️ content() build failed:`, err.message);
      body = "";
    }

    res.writeHead(200);
    res.end(body);
  };

  // Cleanup timer do bootstrap (webapp-server.mjs) tạo — test import handler
  // không để lại interval treo (M10).
  handler.sweepExpired = sweepExpired;
  handler.startCleanupTimer = (intervalMs = CLEANUP_INTERVAL_MS) => {
    const timer = setInterval(sweepExpired, intervalMs);
    timer.unref?.();
    handler.stopCleanupTimer = () => clearInterval(timer);
    return timer;
  };
  handler.stopCleanupTimer = () => {};
  return handler;
}
