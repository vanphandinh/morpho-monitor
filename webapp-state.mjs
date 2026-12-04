/**
 * State + cấu hình + ABI dùng chung của webapp (audit P5).
 *
 * Module LÁ của đồ thị browser: không import module browser nào khác ⇒ không thể tạo vòng import.
 * Mọi state MUTABLE dùng chung giữa các luồng nằm trong MỘT object, và object đó bị `Object.seal`:
 * gán sai tên thành TypeError ngay, thay vì im lặng tạo thuộc tính mới rồi undefined ở chỗ khác.
 *
 * State chỉ MỘT module dùng KHÔNG nằm ở đây (xem `let` đầu module luồng tương ứng) — cố ý, để
 * container chung không phình thành "global bag".
 *
 * Được phục vụ công khai: KHÔNG chứa secret (xem CLAUDE.md, M2).
 */

import { createWebappPaths } from "./webapp-base-path.mjs";

// ============================================================
// CONFIG (injected by server via window.MORPHO_CONFIG)
// ============================================================
export const CFG = window.MORPHO_CONFIG || {};

// Multi-chain nginx paths: mọi request API và khoá storage đi qua helper này.
// Root ("") giữ nguyên "/api/..." và "morpho-*" cũ; "/base" ⇒ "/base/api/..." và
// "morpho-base-*". Config cũ không có `basePath` ⇒ normalize(undefined) = "".
const webappPaths = createWebappPaths(CFG.basePath);
export const BASE_PATH = webappPaths.basePath;
export const apiUrl = webappPaths.apiUrl;
export const storageKey = webappPaths.storageKey;

export const SERVER_MARKETS = Array.isArray(CFG.markets) ? CFG.markets : [];

export const SERVER_LENDER_ADDRESS = CFG.lenderAddress || null;

export const SERVER_PROXY_RPC_URL = CFG.proxyRpcUrl || "http://127.0.0.1:8545";

// Ngưỡng recovery của presigned-broadcast.mjs (inject từ server). Claim đang
// broadcasting lâu hơn ngưỡng này là dấu hiệu bị thay thế/kẹt — phải hiện UI.
export const CLAIM_RECOVERY_MS = Number(CFG.claimRecoveryMs) > 0 ? Number(CFG.claimRecoveryMs) : 180000;

// R4: ngân sách xác minh tx (TX_VERIFY_ATTEMPTS / TX_VERIFY_DELAY_MS) nay nằm
// trong webapp-logic.mjs cùng với txVisibleOnChain() — xem module đó.

// Chain metadata do server inject (webapp-config.mjs → buildWebappConfig).
// Không còn `mainnet`/`0x1`/Etherscan hardcode trong bất kỳ module browser nào:
// cùng một bundle chạy đúng trên Ethereum, Base hay Monad khi config đổi.
export const CHAIN = CFG.chain || null;
export const CHAIN_ID = CHAIN?.id ?? (Number(CFG.chainId) > 0 ? Number(CFG.chainId) : null);
export const CHAIN_HEX = CHAIN_ID ? `0x${CHAIN_ID.toString(16)}` : null;
export const CHAIN_NAME = CHAIN?.name || CFG.chainName || "";
export const NATIVE_CURRENCY = CHAIN?.nativeCurrency || CFG.nativeCurrency || { name: "Ether", symbol: "ETH", decimals: 18 };
export const EXPLORER_URL = CFG.explorerUrl || "";
export const EXPLORER_NAME = CFG.explorerName || "Block explorer";

// Địa chỉ Morpho Blue của chain đang chạy — server inject từ config/chains.json.
// Không fallback về địa chỉ Ethereum: nếu config thiếu, mọi request sẽ fail rõ
// ràng thay vì gửi tiền tới contract của chain khác.
export const MORPHO_BLUE = CFG.morphoBlueAddress || "";

// M2 + Round-4 phụ lục (2026-09-25): KHÔNG hardcode URL kèm API key trong
// file được phục vụ công khai. Danh sách thật do server inject qua
// window.MORPHO_CONFIG.rpcUrls (derive từ PUBLIC_RPC_URLS — endpoint key-less
// đã probe thật; xem webapp-config.mjs). Không còn danh sách ETH fallback:
// chain khác sẽ nhận RPC của chính nó, và config thiếu thì UI báo lỗi rõ.
export const RPC_URLS = Array.isArray(CFG.rpcUrls) ? CFG.rpcUrls.filter((u) => typeof u === "string" && u.trim()) : [];

// Lớp hybrid (2026-09-27): server probe định kỳ và ghi "lần kiểm chứng gần
// nhất" vào config. Browser chỉ DÙNG ĐỂ HIỂN THỊ (dòng nhỏ dưới header),
// không có nó thì UI bỏ trống — danh sách RPC vẫn là CFG.rpcUrls.
export const RPC_VERIFIED_AT = typeof CFG.rpcVerifiedAt === "string" ? CFG.rpcVerifiedAt : null;
// Chu kỳ refresh server đang chạy (giờ). 0 = lớp động tắt — dòng UI cũng ẩn
// (renderRpcVerifiedAt chỉ hiện khi RPC_VERIFIED_AT có giá trị).
export const RPC_REFRESH_HOURS = Number(CFG.rpcRefreshHours) > 0 ? Number(CFG.rpcRefreshHours) : 0;

// Minimal ABI for Morpho Blue
export const MORPHO_ABI = [
  {
    type: "function", name: "withdraw",
    inputs: [
      { name: "marketParams", type: "tuple", components: [
        { name: "loanToken", type: "address" },
        { name: "collateralToken", type: "address" },
        { name: "oracle", type: "address" },
        { name: "irm", type: "address" },
        { name: "lltv", type: "uint256" },
      ]},
      { name: "assets", type: "uint256" },
      { name: "shares", type: "uint256" },
      { name: "onBehalf", type: "address" },
      { name: "receiver", type: "address" },
    ],
    outputs: [{ type: "uint256" }, { type: "uint256" }],
    stateMutability: "nonpayable",
  },
  {
    type: "function", name: "idToMarketParams",
    inputs: [{ type: "bytes32" }],
    outputs: [
      { name: "loanToken", type: "address" },
      { name: "collateralToken", type: "address" },
      { name: "oracle", type: "address" },
      { name: "irm", type: "address" },
      { name: "lltv", type: "uint256" },
    ],
    stateMutability: "view",
  },
  {
    type: "function", name: "market",
    inputs: [{ type: "bytes32" }],
    outputs: [
      { name: "totalSupplyAssets", type: "uint128" },
      { name: "totalSupplyShares", type: "uint128" },
      { name: "totalBorrowAssets", type: "uint128" },
      { name: "totalBorrowShares", type: "uint128" },
      { name: "lastUpdate", type: "uint128" },
      { name: "fee", type: "uint128" },
    ],
    stateMutability: "view",
  },
  {
    type: "function", name: "position",
    inputs: [{ type: "bytes32" }, { type: "address" }],
    outputs: [
      { name: "supplyShares", type: "uint256" },
      { name: "borrowShares", type: "uint128" },
      { name: "collateral", type: "uint128" },
    ],
    stateMutability: "view",
  },
];

// AdaptiveCurveIRM: `rateAtTarget` là mốc lãi suất hiện tại của market. Không nằm trong struct
// `market` của Morpho Blue nên phải đọc riêng; thiếu nó thì không tính được APY thật.
export const ADAPTIVE_CURVE_IRM_ABI = [
  {
    type: "function", name: "rateAtTarget",
    inputs: [{ type: "bytes32" }],
    outputs: [{ type: "int256" }],
    stateMutability: "view",
  },
];

// ERC20 minimal ABI
export const ERC20_ABI = [
  { type: "function", name: "decimals", inputs: [], outputs: [{ type: "uint8" }], stateMutability: "view" },
  { type: "function", name: "symbol", inputs: [], outputs: [{ type: "string" }], stateMutability: "view" },
  { type: "function", name: "name", inputs: [], outputs: [{ type: "string" }], stateMutability: "view" },
];

// ============================================================
// STATE DÙNG CHUNG (mutable) — seal để gán sai tên thành TypeError
// ============================================================
export const state = {
  // STATE
  marketId: null,
  lenderAddress: null,
  publicClient: null,
  walletClient: null,
  currentAccount: null,
  marketParams: null,
  marketData: null,
  positionData: null,
  // Chưa có metadata on-chain ⇒ không giả định token của chain nào.
  // Nhãn trung tính để Base/Monad không bao giờ hiện USDC/dCOMP trước khi fetch xong.
  loanToken: { decimals: 6, symbol: "—" },
  collateralToken: { decimals: 18, symbol: "—" },
  presignedNonce: null,
  // Stepper nonce (2026-09-25): sàn = nonce on-chain lần fetch gần nhất.
  // Chỉnh nonce (±) chỉ được phép sau khi đã có sàn này.
  onChainPendingNonce: null,
  presignedTiers: [],       // { amount: string, amountWei: string, signedTx: string, status: 'pending'|'signing'|'signed'|'error', savedToServer: boolean }
  presignedWithdrawAll: null, // { sharesWei: string, txHash: string, status: 'pending'|'signing'|'signed'|'error', savedToServer: boolean }
};
Object.seal(state);
