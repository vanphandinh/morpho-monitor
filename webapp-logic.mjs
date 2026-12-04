/**
 * Logic thuần của webapp — dùng chung giữa browser và test (audit A.1b).
 *
 * File này chạy **nguyên văn** trong trình duyệt: `webapp-app.mjs` (module được
 * phục vụ tại `/webapp-app.mjs`) import `./webapp-logic.mjs`, và handler phục vụ
 * nó ở cùng gốc. Nhờ vậy không còn bản sao "mirror" trong test: test import đúng
 * đoạn code đang chạy thật, nên không thể xanh trong khi UI đã khác.
 *
 * Hai bất biến của file (được ghim bằng test + scripts/check-syntax.mjs):
 *   1. KHÔNG chạm tới DOM: không đọc/ghi bất cứ thứ gì của trang (biến toàn cục,
 *      bộ nhớ trình duyệt) — nếu chạm, nó không còn import được trong Node và
 *      lại phải nhân bản trong test. Test ghim bất biến này bằng cách quét chính
 *      file bạn đang đọc (xem __tests__/webapp.test.mjs).
 *   2. KHÔNG giữ state: mọi hàm là hàm thuần (tham số vào ⇒ giá trị ra), trừ
 *      `txVisibleOnChain` chỉ nhận client qua tham số.
 *
 * Ngân sách xác minh tx của tab "Rút Tiền" (audit R4): 4 lần × 3s — đủ để tx vừa
 * gửi lan truyền tới RPC công khai, mà người dùng vẫn không phải chờ lâu.
 */
export const TX_VERIFY_ATTEMPTS = 4;
export const TX_VERIFY_DELAY_MS = 3000;

/**
 * Ngưỡng recovery mặc định của presigned-broadcast.mjs. Server inject giá trị
 * thật qua `MORPHO_CONFIG.claimRecoveryMs` (server inject); đây chỉ là fallback khi thiếu
 * config nên phải khớp hằng số trong presigned-broadcast.mjs.
 */
export const CLAIM_RECOVERY_MS_FALLBACK = 180_000;

/**
 * Ngân sách thử lại khi app đọc bundle/tổng quan qua HTTP và gặp lỗi TẠM THỜI
 * (chẩn đoán 2026-09-26 — "thông tin bundle/tier lúc hiện lúc không"): 503
 * `LOCK_STALE`, 5xx, hoặc mạng chớp. 3 lần × 400ms đủ để một lần chớp qua đi mà
 * người dùng vẫn thấy ngay khi lỗi là thật; lỗi CUỐI cùng luôn được hiển thị kèm
 * nút thử lại (trước đây lỗi bị ẩn im lặng nên mục bundle biến mất không dấu vết).
 */
export const PRESIGN_FETCH_ATTEMPTS = 3;
export const PRESIGN_FETCH_DELAY_MS = 400;

/**
 * Format một giá trị WAD (1e18) thành chuỗi phần trăm.
 */
export function wadToPercent(wad) {
  return (Number(wad) / 1e16).toFixed(2) + "%";
}

/**
 * Rút gọn địa chỉ Ethereum để hiển thị.
 *
 * Có guard cho giá trị rỗng: hàm này được gọi cho marketParams/oracle/irm và
 * lender — một field thiếu (config sai, decode lỗi) trước đây sẽ ném ngay giữa
 * `renderMarketInfo()` và làm chết cả phần render market, thay vì chỉ hiện "N/A".
 */
export function shortenAddr(addr) {
  if (!addr) return "N/A";
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

/**
 * Số phút một claim đang broadcasting (null nếu thiếu/không hợp lệ mốc thời
 * gian). Server trả `broadcastingAt` trong ladder (audit R1): claim không mine
 * được sẽ chặn CẢ bậc thang, nên tuổi claim phải nhìn thấy được trong UI.
 */
export function broadcastingAgeMinutes(broadcastingAt, nowMs = Date.now()) {
  const started = Date.parse(broadcastingAt ?? "");
  if (!Number.isFinite(started)) return null;
  return Math.floor(Math.max(0, nowMs - started) / 60000);
}

/**
 * Claim đang broadcasting đã quá ngưỡng recovery (presigned-broadcast.mjs,
 * server inject qua `MORPHO_CONFIG.claimRecoveryMs`): có thể đã bị một tx khác
 * thay thế hoặc kẹt vì fee thấp.
 */
export function isClaimOverdue(r, nowMs = Date.now(), recoveryMs = CLAIM_RECOVERY_MS_FALLBACK) {
  if (!r || r.status !== "broadcasting") return false;
  const started = Date.parse(r.broadcastingAt ?? "");
  return Number.isFinite(started) && nowMs - started > recoveryMs;
}

/**
 * R4: giao dịch mà ví trả về hash có thật sự nằm trên chain?
 *
 * Tab "Rút Tiền" gửi tx qua `walletClient.writeContract` → RPC do VÍ cấu hình
 * quyết định đường đi. Nếu ví đang trỏ vào proxy (port 8545), tx chỉ bị CAPTURE
 * chứ không broadcast, nhưng UI vẫn báo thành công cho một giao dịch chưa từng
 * lên chain. Ta không đọc được RPC của ví, nhưng kiểm tra được điều ngược lại:
 * hash có xuất hiện trên RPC công khai (CFG.rpcUrls) hay không.
 *
 * Chỉ dùng để CẢNH BÁO: `false` cũng là kết quả đúng khi tx chưa lan truyền kịp,
 * nên tuyệt đối không chặn UI và không kết luận tx thất bại (H5 preflight đã bị
 * gỡ vì lý do tương tự — không có cách chắc chắn để hỏi ví).
 */
export async function txVisibleOnChain(client, hash, {
  attempts = TX_VERIFY_ATTEMPTS,
  delayMs = TX_VERIFY_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      if (await client.getTransaction({ hash })) return true;
    } catch {
      // Chưa thấy, hoặc RPC lỗi tạm thời → thử lại.
    }
    if (attempt < attempts - 1) await sleep(delayMs);
  }
  return false;
}

/**
 * Gọi `attempt(i)` tối đa `attempts` lần khi kết quả nói lỗi là TẠM THỜI.
 *
 * Hợp đồng: `attempt` trả về object có `retry: true` khi lỗi có thể qua đi (503/5xx/mạng),
 * ngược lại `retry` falsy ⇒ dừng ngay và trả chính kết quả đó. Hàm trả về kết quả của lần
 * gọi CUỐI (kể cả khi vẫn lỗi) — người gọi quyết định hiển thị gì, hàm này không che lỗi.
 * `attempt` ném ra ngoài ⇒ coi như lỗi không thử lại (người gọi tự bọc try/catch của mình).
 */
export async function retryTransient(attempt, {
  attempts = PRESIGN_FETCH_ATTEMPTS,
  delayMs = PRESIGN_FETCH_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const total = Math.max(1, attempts);
  let last;
  for (let i = 0; i < total; i++) {
    last = await attempt(i);
    if (!last || !last.retry) return last;
    if (i < total - 1) await sleep(delayMs);
  }
  return last;
}

/**
 * assets = shares * totalSupplyAssets / totalSupplyShares (chia nguyên, như Solidity).
 * totalSupplyShares = 0 ⇒ pool chưa có gì ⇒ 0.
 */
export function computeSupplyAssets(shares, totalSupplyAssets, totalSupplyShares) {
  if (totalSupplyShares === 0n) return 0n;
  return (shares * totalSupplyAssets) / totalSupplyShares;
}

/**
 * assets = shares * totalBorrowAssets / totalBorrowShares (chia nguyên).
 */
export function computeBorrowAssets(shares, totalBorrowAssets, totalBorrowShares) {
  if (totalBorrowShares === 0n) return 0n;
  return (shares * totalBorrowAssets) / totalBorrowShares;
}

/**
 * Thanh khoản khả dụng của market (không âm).
 */
export function computeLiquidity(totalSupplyAssets, totalBorrowAssets) {
  const liquidity = totalSupplyAssets - totalBorrowAssets;
  return liquidity < 0n ? 0n : liquidity;
}

/**
 * Utilization dạng WAD (1e18 = 100%).
 */
export function computeUtilization(totalBorrowAssets, totalSupplyAssets) {
  if (totalSupplyAssets === 0n) return 0n;
  return (totalBorrowAssets * BigInt(1e18)) / totalSupplyAssets;
}

// ============================================================
// APY (AdaptiveCurveIRM)
// ============================================================
// Port 1:1 `AdaptiveCurveIrmLib` + `Market#getSupplyApy` của blue-sdk — CÙNG công thức với
// `market-reader.mjs`/VoIP: cùng trạng thái market ⇒ cùng con số (khác thời điểm đọc thì vẫn
// khác, vì rate trôi theo thời gian — đó là bản chất, không phải lỗi).
// Không dùng `IRM.borrowRate()`: on-chain hàm đó trả lãi suất tại lần accrual CUỐI (Blue coi
// giá trị đó là trung bình của kỳ) và KHÔNG trôi theo `elapsed`, nên dùng làm APY sẽ ra một
// con số đứng yên giữa hai lần accrual. Số hiển thị phải là lãi suất CUỐI kỳ (rateAtTarget đã
// trôi tới hiện tại) nhân utilization rồi trừ fee.
// Các phép chia dưới đây cố ý chia nguyên (BigInt) theo đúng thứ tự Solidity.
const WAD = 10n ** 18n;
const SECONDS_PER_YEAR = 31_536_000n;
const CURVE_STEEPNESS = 4n * WAD;
const TARGET_UTILIZATION = 9n * 10n ** 17n;
const INITIAL_RATE_AT_TARGET = 4n * 10n ** 16n / SECONDS_PER_YEAR;
const ADJUSTMENT_SPEED = 5n * 10n ** 19n / SECONDS_PER_YEAR;
const MIN_RATE_AT_TARGET = 10n ** 15n / SECONDS_PER_YEAR;
const MAX_RATE_AT_TARGET = 2n * WAD / SECONDS_PER_YEAR;

const LN_2_INT = 693147180559945309n;
const LN_WEI_INT = -41446531673892822312n;
const WEXP_UPPER_BOUND = 93859467695000404319n;
const WEXP_UPPER_VALUE = 57716089161558943949701069502944508345128422502756744429568n;

const wMulDown = (a, b) => (a * b) / WAD;
const wMulUp = (a, b) => (a * b + WAD - 1n) / WAD;
const wDivDown = (a, b) => (a * WAD) / b;

/**
 * e^x dạng WAD (x cũng WAD) — port `MathLib.wExp` của blue-sdk, gồm cả hai ngưỡng bão hoà.
 */
function wExp(x) {
  if (x < LN_WEI_INT) return 0n;
  if (x >= WEXP_UPPER_BOUND) return WEXP_UPPER_VALUE;
  const roundingAdjustment = x < 0n ? -(LN_2_INT / 2n) : LN_2_INT / 2n;
  const q = (x + roundingAdjustment) / LN_2_INT;
  const r = x - q * LN_2_INT;
  const expR = WAD + r + (r * r) / WAD / 2n;
  return q >= 0n ? expR << q : expR >> -q;
}

/**
 * Lãi suất CUỐI kỳ của AdaptiveCurveIRM tại `elapsed` giây sau lần accrual cuối (WAD/giây).
 *
 * `elapsed = 0` không cần nhánh riêng: `wExp(0) = WAD` nên `wMulDown(start, WAD) = start`
 * đúng bằng `rateAtTarget` — giữ code sát bản Solidity để review từng dòng được.
 */
function adaptiveCurveEndRate(utilization, rateAtTarget, elapsed) {
  const norm = utilization > TARGET_UTILIZATION ? WAD - TARGET_UTILIZATION : TARGET_UTILIZATION;
  const err = wDivDown(utilization - TARGET_UTILIZATION, norm);
  const coeff = err < 0n ? WAD - wDivDown(WAD, CURVE_STEEPNESS) : CURVE_STEEPNESS - WAD;
  const curve = (rate) => wMulDown(wMulDown(coeff, err) + WAD, rate);

  // Market chưa accrual lần nào: IRM dùng lãi suất khởi tạo, không phải 0.
  if (rateAtTarget === 0n) return curve(INITIAL_RATE_AT_TARGET);

  const speed = wMulDown(ADJUSTMENT_SPEED, err);
  const linearAdaptation = speed * elapsed;
  const raw = wMulDown(rateAtTarget, wExp(linearAdaptation));
  const clamped = raw < MIN_RATE_AT_TARGET ? MIN_RATE_AT_TARGET : raw > MAX_RATE_AT_TARGET ? MAX_RATE_AT_TARGET : raw;
  return curve(clamped);
}

/**
 * Supply APY (lãi kép, dạng thập phân: 0.0412 = 4.12%).
 *
 * Công thức blue-sdk: `rateToApy(wMulUp(wMulDown(endBorrowRate, utilization), WAD - fee))`.
 * `rateAtTarget` null (IRM khác AdaptiveCurve, RPC chặn `eth_call`, ABI đổi) ⇒ null để nơi
 * hiển thị nói "N/A" thay vì vẽ ra 0% — một market lành vẫn có lãi suất khác 0.
 *
 * `utilization` do nơi gọi truyền vào (chính con số đang hiển thị trên card) để dòng
 * "Utilization" và "Supply APY" không bao giờ tính từ hai phép chia lệch nhau.
 * `elapsed` được clamp ≥ 0: đồng hồ máy người dùng chậm hơn chain là chuyện thường, còn
 * blue-sdk ném `InvalidInterestAccrual` khi elapsed âm.
 */
export function computeSupplyApy({ utilization, fee, rateAtTarget, lastUpdate, nowSeconds }) {
  if (rateAtTarget == null) return null;
  const now = typeof nowSeconds === "bigint" ? nowSeconds : BigInt(Math.floor(Number(nowSeconds)));
  const elapsed = now > lastUpdate ? now - lastUpdate : 0n;
  const endRate = adaptiveCurveEndRate(utilization, rateAtTarget, elapsed);
  const supplyRate = wMulUp(wMulDown(endRate, utilization), WAD - fee);
  return Math.expm1((Number(supplyRate) * Number(SECONDS_PER_YEAR)) / 1e18);
}

/**
 * Format APY thập phân thành chuỗi phần trăm 2 số lẻ (đồng bộ `wadToPercent` của webapp).
 *
 * `null`/`NaN`/`Infinity` ⇒ "N/A": rate tối đa của IRM nhân một năm có thể làm `Math.expm1`
 * tràn, và "Infinity%" trên card còn tệ hơn "không đọc được". APY dương nhưng làm tròn ra
 * 0.00% thì hiện "<0.01%" để không bị đọc thành market không có lãi.
 */
export function formatApyPercent(apy) {
  if (apy == null || !Number.isFinite(apy)) return "N/A";
  const pct = apy * 100;
  if (pct > 0 && pct < 0.01) return "<0.01%";
  return `${pct.toFixed(2)}%`;
}

/**
 * Số rút tối đa = min(số dư có thể rút, thanh khoản của market).
 */
export function computeMaxWithdraw(supplyAssets, liquidity) {
  return supplyAssets < liquidity ? supplyAssets : liquidity;
}

/**
 * Kiểm tra số lượng rút ở client trước khi gửi giao dịch on-chain.
 *
 * Trả `reason` (không trả câu chữ) để nơi gọi tự render thông báo kèm số tiền đã
 * format — cùng một phép kiểm tra vừa chặn sớm lỗi rõ ràng, vừa không trùng lặp
 * phần hiển thị.
 *
 * reason: "zero" | "over_balance" | "over_liquidity" | null
 */
export function validateWithdraw({ assets, supplyAssets, liquidity }) {
  if (assets === 0n) return { valid: false, reason: "zero" };
  if (assets > supplyAssets) return { valid: false, reason: "over_balance" };
  if (assets > liquidity) return { valid: false, reason: "over_liquidity" };
  return { valid: true, reason: null };
}

/**
 * Bước nonce của stepper presign (2026-09-25): người dùng chỉnh nonce bằng nút
 * tăng/giảm thay vì nhập tay, và KHÔNG BAO GIỜ được xuống dưới nonce on-chain.
 *
 * Sàn = nonce on-chain lúc bấm "Lấy Nonce". Giảm tại sàn ⇒ kẹp về sàn (nút [−]
 * ở UI cũng disabled tại đó — hàm này là lưới an toàn độc lập với UI). Tăng
 * không giới hạn trên: rung ở nonce tương lai là hợp lệ — chữ ký chỉ mine khi
 * đến lượt nonce của nó, và monitor chỉ claim rung đúng nonce pending hiện tại.
 *
 * Bất kỳ đầu vào thiếu (base/sàn null) ⇒ null: chưa có sàn thì không có chuyện
 * chỉnh nonce. base < sàn (state cũ sau khi ví đổi tài khoản) ⇒ tính từ sàn.
 *
 * @param {number|null} current - nonce đang hiển thị (null = chưa có)
 * @param {number|null} onChainFloor - nonce on-chain (null = chưa fetch)
 * @param {number} [delta=0] - bước nguyên bất kỳ (UI chỉ gửi ±1)
 * @returns {number|null}
 */
export function stepNonce(current, onChainFloor, delta = 0) {
  if (current === null || onChainFloor === null) return null;
  if (!Number.isInteger(delta)) return current;
  const base = current < onChainFloor ? onChainFloor : current;
  const next = base + delta;
  return next < onChainFloor ? onChainFloor : next;
}

/**
 * Chữ ký này đã ký nhưng CHƯA được `/bundle` nhận?
 *
 * Một nguồn sự thật cho cả tab ký sẵn và các nút xoá bundle (2026-12-04): proxy
 * `clearMatchedCaptured()` xoá signed tx của bundle đã lưu thành công, nên chỉ chữ
 * ký CHƯA lưu mới được phép gửi lại. Tách luật này ra hai nơi thì một bên có thể
 * mời "Lưu" vô ích hoặc gửi lại txHash mà proxy không còn capture.
 *
 * @param {{status?: string, savedToServer?: boolean}|null|undefined} entry tier hoặc withdraw-all
 * @returns {boolean}
 */
export function isUnsavedSignature(entry) {
  return entry?.status === "signed" && !entry.savedToServer;
}

/** Còn ít nhất một chữ ký đã ký nhưng chưa lưu trong state? */
export function hasUnsavedSignatures(state) {
  return state.presignedTiers.some(isUnsavedSignature) ||
    isUnsavedSignature(state.presignedWithdrawAll);
}
