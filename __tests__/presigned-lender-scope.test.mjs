import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { keccak256, stringToHex } from "viem";
import { lenderAccount, MARKET_PARAMS_A, pendingBundle as signedPendingBundle } from "./helpers/signed-withdraw.mjs";
import { broadcastEligible } from "../presigned-broadcast.mjs";
import {
  bundleKey,
  consumedWatermark,
  marketBundles,
  nonceRounds,
  readRegistry,
  updateRegistry,
} from "../presigned-store.mjs";

/**
 * Nonce là SỐ THEO TÀI KHOẢN, nhưng registry cũ chỉ có một `consumedNonce`
 * chung. Khi đổi LENDER_ADDRESS trên cùng volume, watermark của lender cũ
 * (nonce cao hơn) làm mọi bundle nonce thấp của lender mới bị expire ngay —
 * đúng alert "Presigned Nonce Expired" sau khi ký.
 *
 * Fix: mọi phép đọc watermark/ladder/broadcast phải scope theo
 * `bundle.lenderAddress`; file cũ không có field này vẫn dùng fallback cũ.
 */

const OLD_LENDER = "0x" + "a".repeat(40);
const NEW_LENDER = "0x" + "b".repeat(40);
const MARKET_ID = "0x" + "c".repeat(64);
const snapshot = { market: { liquidity: 100n, totalSupplyAssets: 100n, totalSupplyShares: 100n } };

function tempRegistryPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "presign-lender-scope-"));
  return path.join(dir, "presigned.json");
}

function seedRegistry(filePath, registry) {
  fs.writeFileSync(filePath, JSON.stringify(registry, null, 2));
}

const terminalBundle = (lenderAddress, nonce) => ({
  marketId: MARKET_ID,
  lenderAddress,
  nonce,
  status: "submitted",
  terminalAt: "2026-11-28T00:00:00.000Z",
  withdrawals: [],
});

const pendingBundle = (lenderAddress, nonce) => ({
  marketId: MARKET_ID,
  lenderAddress,
  nonce,
  status: "pending",
  withdrawals: [{ label: "small", amountWei: "50", signedTx: "0x02" }],
});

const minedReceipt = () => ({
  status: "success",
  blockHash: "0x" + "d".repeat(64),
  blockNumber: 1n,
  transactionHash: "0x" + "e".repeat(64),
});

const silent = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe("presigned registry — scope nonce theo lender", () => {
  it("watermark của lender cũ KHÔNG expire bundle nonce thấp của lender mới", async () => {
    const filePath = tempRegistryPath();
    seedRegistry(filePath, {
      version: 3,
      consumedNonce: 2550,
      bundles: {
        [bundleKey(MARKET_ID, 2550)]: terminalBundle(OLD_LENDER, 2550),
        [bundleKey(MARKET_ID, 7)]: pendingBundle(NEW_LENDER, 7),
      },
    });

    const before = readRegistry(filePath);
    expect(consumedWatermark(before, OLD_LENDER)).toBe(2550);
    expect(consumedWatermark(before, NEW_LENDER)).toBe(-1);

    const send = vi.fn(async () => "0xaccepted");
    const client = {
      getTransactionCount: async () => 7,
      sendRawTransaction: send,
      waitForTransactionReceipt: async () => minedReceipt(),
    };

    const claim = await broadcastEligible({
      client,
      lenderAddress: NEW_LENDER,
      filePath,
      snapshots: new Map([[MARKET_ID, snapshot]]),
      updateRegistry,
      verifyBundle: async () => ({ ok: true }),
      isEligible: () => true,
      logger: silent,
    });

    expect(claim.id).toBe(bundleKey(MARKET_ID, 7));
    expect(send).toHaveBeenCalledTimes(1);

    const stored = readRegistry(filePath);
    expect(stored.bundles[bundleKey(MARKET_ID, 7)].status).toBe("submitted");
    expect(stored.bundles[bundleKey(MARKET_ID, 2550)].status).toBe("submitted");
    expect(stored.bundles[bundleKey(MARKET_ID, 7)].lifecycleAlerts ?? []).toEqual([]);
  });

  it("watermark mồ côi (record cũ đã bị dọn) cũng không poison lender mới", async () => {
    const filePath = tempRegistryPath();
    // Đúng trạng thái sau lần ký lỗi: chỉ còn bundle của lender mới + field
    // consumedNonce cũ; không còn record terminal nào của lender cũ.
    seedRegistry(filePath, {
      version: 3,
      consumedNonce: 2550,
      bundles: {
        [bundleKey(MARKET_ID, 7)]: pendingBundle(NEW_LENDER, 7),
      },
    });

    const before = readRegistry(filePath);
    expect(consumedWatermark(before, NEW_LENDER)).toBe(-1);

    const send = vi.fn(async () => "0xaccepted");
    const client = {
      getTransactionCount: async () => 7,
      sendRawTransaction: send,
      waitForTransactionReceipt: async () => minedReceipt(),
    };

    const claim = await broadcastEligible({
      client,
      lenderAddress: NEW_LENDER,
      filePath,
      snapshots: new Map([[MARKET_ID, snapshot]]),
      updateRegistry,
      verifyBundle: async () => ({ ok: true }),
      isEligible: () => true,
      logger: silent,
    });

    expect(claim.id).toBe(bundleKey(MARKET_ID, 7));
    expect(send).toHaveBeenCalledTimes(1);
    const stored = readRegistry(filePath);
    expect(stored.bundles[bundleKey(MARKET_ID, 7)].status).toBe("submitted");
    // Terminal mới chỉ đóng góp nonce 7; watermark 2550 mồ côi vẫn không được
    // gán cho lender mới.
    expect(consumedWatermark(stored, NEW_LENDER)).toBe(7);
  });

  it("terminal cũ thiếu lenderAddress không được gán mù cho lender mới", async () => {
    const filePath = tempRegistryPath();
    seedRegistry(filePath, {
      version: 3,
      consumedNonce: 2550,
      bundles: {
        // Record kiểu trước khi bundle có field lenderAddress.
        [bundleKey(MARKET_ID, 2550)]: {
          marketId: MARKET_ID,
          nonce: 2550,
          status: "submitted",
          terminalAt: "2026-11-28T00:00:00.000Z",
          withdrawals: [],
        },
        [bundleKey(MARKET_ID, 7)]: pendingBundle(NEW_LENDER, 7),
      },
    });

    const before = readRegistry(filePath);
    expect(consumedWatermark(before, NEW_LENDER)).toBe(-1);
    expect(consumedWatermark(before, OLD_LENDER)).toBe(-1); // không có bằng chứng chủ sở hữu
  });

  it("pending cũ thiếu lenderAddress trong file hỗn hợp không bị claim thay lender mới", async () => {
    const filePath = tempRegistryPath();
    seedRegistry(filePath, {
      version: 3,
      consumedNonce: -1,
      bundles: {
        [bundleKey(MARKET_ID, 7)]: {
          marketId: MARKET_ID,
          nonce: 7,
          status: "pending",
          withdrawals: [{ label: "old", amountWei: "50", signedTx: "0x01" }],
        },
        [bundleKey(MARKET_ID, 8)]: pendingBundle(NEW_LENDER, 8),
      },
    });

    const send = vi.fn(async () => "0xaccepted");
    const client = {
      getTransactionCount: async () => 8,
      sendRawTransaction: send,
      waitForTransactionReceipt: async () => minedReceipt(),
    };

    const claim = await broadcastEligible({
      client,
      lenderAddress: NEW_LENDER,
      filePath,
      snapshots: new Map([[MARKET_ID, snapshot]]),
      updateRegistry,
      verifyBundle: async () => ({ ok: true }),
      isEligible: () => true,
      logger: silent,
    });

    expect(claim.id).toBe(bundleKey(MARKET_ID, 8));
    expect(send).toHaveBeenCalledTimes(1);
    const stored = readRegistry(filePath);
    expect(stored.bundles[bundleKey(MARKET_ID, 8)].status).toBe("submitted");
    // Record legacy mơ hồ không bị expire/claim bởi lender mới.
    expect(stored.bundles[bundleKey(MARKET_ID, 7)].status).toBe("pending");
  });

  it("global consumedNonce do lender khác đẩy lên không poison watermark của lender explicit", async () => {
    const filePath = tempRegistryPath();
    seedRegistry(filePath, {
      version: 3,
      lenderAddress: OLD_LENDER,
      consumedNonce: 3000,
      bundles: {
        [bundleKey(MARKET_ID, 10)]: terminalBundle(OLD_LENDER, 10),
        [bundleKey(MARKET_ID, 3000)]: terminalBundle(NEW_LENDER, 3000),
        [bundleKey(MARKET_ID, 11)]: pendingBundle(OLD_LENDER, 11),
      },
    });

    const before = readRegistry(filePath);
    expect(consumedWatermark(before, OLD_LENDER)).toBe(10);
    expect(consumedWatermark(before, NEW_LENDER)).toBe(3000);

    const send = vi.fn(async () => "0xaccepted");
    const client = {
      getTransactionCount: async () => 11,
      sendRawTransaction: send,
      waitForTransactionReceipt: async () => minedReceipt(),
    };

    const claim = await broadcastEligible({
      client,
      lenderAddress: OLD_LENDER,
      filePath,
      snapshots: new Map([[MARKET_ID, snapshot]]),
      updateRegistry,
      verifyBundle: async () => ({ ok: true }),
      isEligible: () => true,
      logger: silent,
    });

    expect(claim.id).toBe(bundleKey(MARKET_ID, 11));
    expect(send).toHaveBeenCalledTimes(1);
    expect(consumedWatermark(readRegistry(filePath), OLD_LENDER)).toBe(11);
  });

  it("legacy broadcasting thiếu lenderAddress trong file hỗn hợp không bị rebroadcast bằng lender mới", async () => {
    const filePath = tempRegistryPath();
    const rawTx = stringToHex("old-claim");
    seedRegistry(filePath, {
      version: 3,
      consumedNonce: -1,
      bundles: {
        [bundleKey(MARKET_ID, 7)]: {
          marketId: MARKET_ID,
          nonce: 7,
          status: "broadcasting",
          broadcastingAt: new Date().toISOString(),
          broadcastingTier: "old",
          rawTx,
          txHash: keccak256(rawTx),
          withdrawals: [{ label: "old", amountWei: "50", signedTx: rawTx }],
        },
        [bundleKey(MARKET_ID, 8)]: pendingBundle(NEW_LENDER, 8),
      },
    });

    const send = vi.fn(async () => "0xaccepted");
    const client = {
      getTransactionCount: async () => 8,
      sendRawTransaction: send,
      waitForTransactionReceipt: async () => minedReceipt(),
    };

    const result = await broadcastEligible({
      client,
      lenderAddress: NEW_LENDER,
      filePath,
      snapshots: new Map([[MARKET_ID, snapshot]]),
      updateRegistry,
      verifyBundle: async () => ({ ok: true }),
      isEligible: () => true,
      logger: silent,
    });

    expect(result.stuck).toBe(true);
    expect(result.diagnostic).toContain("no lenderAddress");
    expect(send).not.toHaveBeenCalled();
    const stored = readRegistry(filePath);
    expect(stored.bundles[bundleKey(MARKET_ID, 7)].status).toBe("broadcasting");
    expect(stored.bundles[bundleKey(MARKET_ID, 8)].status).toBe("pending");
  });

  it("legacy broadcasting recover được signer lender khác ⇒ inert, không chặn ladder", async () => {
    const signedBy = lenderAccount();
    const old = await signedPendingBundle({
      marketId: MARKET_ID,
      marketParams: MARKET_PARAMS_A,
      nonce: 7,
      tiers: [{ amountWei: "50000000000", label: "old" }],
    });
    const rawTx = old.withdrawals[0].signedTx;
    const filePath = tempRegistryPath();
    seedRegistry(filePath, {
      version: 3,
      consumedNonce: -1,
      bundles: {
        [bundleKey(MARKET_ID, 7)]: {
          marketId: MARKET_ID,
          nonce: 7,
          status: "broadcasting",
          broadcastingAt: new Date().toISOString(),
          broadcastingTier: "old",
          rawTx,
          txHash: keccak256(rawTx),
          withdrawals: [],
        },
        [bundleKey(MARKET_ID, 8)]: pendingBundle(NEW_LENDER, 8),
      },
    });

    const send = vi.fn(async () => "0xaccepted");
    const client = {
      getTransactionCount: async () => 8,
      sendRawTransaction: send,
      waitForTransactionReceipt: async () => minedReceipt(),
    };

    const claim = await broadcastEligible({
      client,
      lenderAddress: NEW_LENDER,
      filePath,
      snapshots: new Map([[MARKET_ID, snapshot]]),
      updateRegistry,
      verifyBundle: async () => ({ ok: true }),
      isEligible: () => true,
      logger: silent,
    });

    expect(claim.id).toBe(bundleKey(MARKET_ID, 8));
    expect(send).toHaveBeenCalledTimes(1);
    const stored = readRegistry(filePath);
    expect(stored.bundles[bundleKey(MARKET_ID, 7)].status).toBe("broadcasting");
    expect(stored.bundles[bundleKey(MARKET_ID, 7)].signerAddress).toBe(signedBy.address.toLowerCase());
    expect(stored.bundles[bundleKey(MARKET_ID, 8)].status).toBe("submitted");
  });

  it("legacy broadcasting recover được signer hiện tại ⇒ receipt-first reconcile", async () => {
    const current = lenderAccount();
    const own = await signedPendingBundle({
      marketId: MARKET_ID,
      marketParams: MARKET_PARAMS_A,
      nonce: 7,
      tiers: [{ amountWei: "50000000000", label: "own" }],
    });
    const rawTx = own.withdrawals[0].signedTx;
    const txHash = keccak256(rawTx);
    const filePath = tempRegistryPath();
    seedRegistry(filePath, {
      version: 3,
      consumedNonce: -1,
      bundles: {
        [bundleKey(MARKET_ID, 7)]: {
          marketId: MARKET_ID,
          nonce: 7,
          status: "broadcasting",
          broadcastingAt: new Date().toISOString(),
          broadcastingTier: "own",
          rawTx,
          txHash,
          withdrawals: [],
        },
      },
    });

    const send = vi.fn(async () => "0xaccepted");
    const result = await broadcastEligible({
      client: {
        getTransactionCount: async () => 8,
        getTransactionReceipt: async () => ({
          status: "success",
          blockHash: "0x" + "d".repeat(64),
          blockNumber: 1n,
          transactionHash: txHash,
        }),
        sendRawTransaction: send,
      },
      lenderAddress: current.address,
      filePath,
      snapshots: new Map([[MARKET_ID, snapshot]]),
      updateRegistry,
      verifyBundle: async () => ({ ok: true }),
      isEligible: () => true,
      logger: silent,
    });

    expect(result.id).toBe(bundleKey(MARKET_ID, 7));
    expect(send).not.toHaveBeenCalled();
    const stored = readRegistry(filePath);
    expect(stored.bundles[bundleKey(MARKET_ID, 7)].status).toBe("submitted");
    expect(stored.bundles[bundleKey(MARKET_ID, 7)].lenderAddress).toBe(current.address.toLowerCase());
  });

  it("bundle pending của lender cũ ở nonce thấp hơn không bị claim hay expire thay lender mới", async () => {
    const filePath = tempRegistryPath();
    seedRegistry(filePath, {
      version: 3,
      consumedNonce: -1,
      bundles: {
        [bundleKey(MARKET_ID, 7)]: pendingBundle(OLD_LENDER, 7),
        [bundleKey(MARKET_ID, 8)]: pendingBundle(NEW_LENDER, 8),
      },
    });

    const send = vi.fn(async () => "0xaccepted");
    const client = {
      getTransactionCount: async () => 8,
      sendRawTransaction: send,
      waitForTransactionReceipt: async () => minedReceipt(),
    };

    const claim = await broadcastEligible({
      client,
      lenderAddress: NEW_LENDER,
      filePath,
      snapshots: new Map([[MARKET_ID, snapshot]]),
      updateRegistry,
      verifyBundle: async () => ({ ok: true }),
      isEligible: () => true,
      logger: silent,
    });

    expect(claim.id).toBe(bundleKey(MARKET_ID, 8));
    expect(claim.bundle.lenderAddress).toBe(NEW_LENDER);
    expect(send).toHaveBeenCalledTimes(1);

    const stored = readRegistry(filePath);
    expect(stored.bundles[bundleKey(MARKET_ID, 8)].status).toBe("submitted");
    // Bundle của lender cũ là inert với lender mới, không bị expire/claim.
    expect(stored.bundles[bundleKey(MARKET_ID, 7)].status).toBe("pending");
  });

  it("ladder/rounds của webapp chỉ trả bundle thuộc lender hiện tại", async () => {
    const filePath = tempRegistryPath();
    seedRegistry(filePath, {
      version: 3,
      consumedNonce: 2550,
      bundles: {
        [bundleKey(MARKET_ID, 2550)]: terminalBundle(OLD_LENDER, 2550),
        [bundleKey(MARKET_ID, 7)]: pendingBundle(NEW_LENDER, 7),
        [bundleKey(MARKET_ID, 8)]: pendingBundle(NEW_LENDER, 8),
      },
    });

    const registry = readRegistry(filePath);
    expect(marketBundles(registry, MARKET_ID, NEW_LENDER).map(({ bundle }) => bundle.nonce))
      .toEqual([7, 8]);
    expect(nonceRounds(registry, NEW_LENDER).map(({ nonce }) => nonce)).toEqual([7, 8]);
    expect(marketBundles(registry, MARKET_ID, OLD_LENDER).map(({ bundle }) => bundle.nonce))
      .toEqual([2550]);
  });
});
