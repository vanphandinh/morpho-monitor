/**
 * Lưu bundle rồi KÝ TIẾP trên cùng trang (không refresh) — 2026-12-04.
 *
 * Lỗi người dùng: ký + lưu "rút toàn bộ shares", sau đó ký thêm một giao dịch
 * custom (hoặc ngược lại) và bấm Lưu ⇒ proxy trả
 * `Tier txHash không match captured txs (partial match rejected)`.
 *
 * Nguyên nhân: proxy xoá signed tx đã lưu khỏi `capturedTxs`
 * (`clearMatchedCaptured`) sau khi lưu thành công, nhưng webapp vẫn giữ các tier
 * đó ở `status: "signed"` và `buildPresignedBundle()` gửi lại txHash cũ ở lần
 * Lưu kế tiếp. Proxy không còn byte đã ký để ghép nên từ chối cả bundle.
 *
 * Bất biến: mỗi lần Lưu chỉ gửi những chữ ký CHƯA từng lưu thành công; tier đã
 * lưu vẫn hiện ✅ nhưng không được lặp lại trong bundle sau (server đã merge nó
 * vào rung rồi).
 */
import { describe, it, expect, afterAll } from "vitest";
import { createFakeApi, createFakeRpc, loadWebapp } from "./helpers/webapp-harness.mjs";

const api = createFakeApi();
const app = await loadWebapp({ rpc: createFakeRpc(), api });
const { state } = await import("../webapp-state.mjs");

afterAll(() => app.restore());

const el = (id) => app.env.elements.get(id);

/** Mọi body POST /api/bundle kể từ lần lấy trước. */
function bundlePosts() {
  return app
    .takeCalls()
    .map((call) => JSON.parse(call))
    .filter((call) => call.kind === "api" && call.url === "/api/bundle")
    .map((call) => call.body);
}

async function primeSigning() {
  await app.window.connectWallet();
  await app.window.signIn();
  await app.window.fetchNonce(); // sàn on-chain = 11
  app.setValue("presign-gas-maxfee", "50");
  app.setValue("presign-gas-priority", "1");
  app.window.onGasInputChange();
}

describe("lưu rồi ký tiếp — không gửi lại chữ ký đã lưu", () => {
  it("rút toàn bộ đã lưu ⇒ ký thêm tier custom ⇒ lần Lưu sau chỉ gửi chữ ký mới", async () => {
    await primeSigning();

    // Đợt 1: rút toàn bộ shares + Lưu thành công (proxy xoá capture của tx này).
    await app.window.signWithdrawAll();
    expect(state.presignedWithdrawAll.status).toBe("signed");
    const withdrawAllHash = state.presignedWithdrawAll.txHash;
    await app.window.saveToServer();

    const first = bundlePosts();
    expect(first).toHaveLength(1);
    expect(first[0].tiers).toHaveLength(1);
    expect(first[0].tiers[0].type).toBe("all-shares");
    expect(el("btn-save-server").disabled, "lưu xong thì khoá nút Lưu").toBe(true);

    // Đợt 2: ký thêm MỘT tier custom ở cùng nonce rồi Lưu.
    app.takeCalls();
    app.window.addTier();
    app.window.updateTierAmount(0, "123");
    await app.window.signAllTiers();
    const customHash = state.presignedTiers[0].txHash;
    expect(customHash).toBeTruthy();
    await app.window.saveToServer();

    const second = bundlePosts();
    expect(second).toHaveLength(1);
    expect(
      second[0].tiers.map((tier) => tier.txHash),
      "chỉ chữ ký MỚI được gửi — tx rút-toàn-bộ đã lưu không còn trong buffer proxy"
    ).toEqual([customHash]);
    expect(second[0].tiers.some((tier) => tier.txHash === withdrawAllHash)).toBe(false);
    expect(el("btn-save-server").disabled, "lưu xong đợt 2 cũng khoá nút Lưu").toBe(true);
  });

  it("tier thường đã lưu ⇒ ký thêm rút toàn bộ ⇒ lần Lưu sau chỉ gửi all-shares", async () => {
    // Ca trước đã để lại tier + all-shares ĐÃ LƯU trong state dùng chung; dọn
    // state cục bộ để ca này đo đúng một vòng "ký mới → lưu" độc lập.
    app.takeCalls();
    state.presignedTiers.length = 0;
    state.presignedWithdrawAll = null;
    await primeSigning();

    app.window.addTier();
    app.window.updateTierAmount(0, "250");
    await app.window.signAllTiers();
    await app.window.saveToServer();

    const first = bundlePosts();
    expect(first).toHaveLength(1);
    expect(first[0].tiers).toHaveLength(1);
    expect(first[0].tiers[0].type).toBeUndefined();

    // Đợt 2: ký rút toàn bộ ở cùng nonce.
    app.takeCalls();
    await app.window.signWithdrawAll();
    const withdrawAllHash = state.presignedWithdrawAll.txHash;
    await app.window.saveToServer();

    const second = bundlePosts();
    expect(second).toHaveLength(1);
    expect(
      second[0].tiers.map((tier) => tier.txHash),
      "tier 250 đã lưu không được gửi lại cùng all-shares mới"
    ).toEqual([withdrawAllHash]);
    expect(second[0].tiers[0].type).toBe("all-shares");
  });
});
