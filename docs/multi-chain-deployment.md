# Multi-chain deployment (một compose project, nhiều profile)

Một VPS chạy **một compose project `morpho-monitor`** với một container cho mỗi
chain. ETH là mặc định; Base/Monad là service có profile, chỉ được tạo khi bật
`--profile base` / `--profile monad`. Mỗi service build từ cùng `build: .` (cùng
Dockerfile) nhưng có image tag riêng do Compose đặt (`morpho-monitor-morpho`,
`morpho-monitor-morpho-base`, `morpho-monitor-morpho-monad`); tất cả dùng chung
domain và nginx 443. Mỗi chain có env riêng, volume dữ liệu riêng và proxy RPC
port riêng. Không còn clone source hay compose project riêng cho từng chain.

## 1. Kiến trúc, URL và port

| Chain | Service | Profile | Container | Volume dữ liệu | Webapp URL |
| --- | --- | --- | --- | --- | --- |
| Ethereum | `morpho` | mặc định | `morpho` | `morpho-monitor_presigned_data` | `https://cypherpunk.chainno.de/` |
| Base | `morpho-base` | `base` | `morpho-base` | `morpho-monitor_presigned_data_base` | `https://cypherpunk.chainno.de/base/` |
| Monad | `morpho-monad` | `monad` | `morpho-monad` | `morpho-monitor_presigned_data_monad` | `https://cypherpunk.chainno.de/monad/` |

| Thành phần | Port trên host | Đích trong Docker | Public |
| --- | --- | --- | --- |
| nginx (TLS termination) | `443` | `morpho-nginx:443` | có |
| ETH proxy RPC | `8545` | `morpho:8545` | có, TLS trực tiếp |
| Base proxy RPC | `8546` | `morpho-base:8546` | có, TLS trực tiếp |
| Monad proxy RPC | `8547` | `morpho-monad:8547` | có, TLS trực tiếp |
| ETH webapp | không publish | `morpho:3000` | chỉ nginx |
| Base webapp | không publish | `morpho-base:3001` | chỉ nginx |
| Monad webapp | không publish | `morpho-monad:3002` | chỉ nginx |

`nginx/default.conf` route theo path:

- `/` → `morpho:3000` (ETH, **không** bị `/base/` hay `/monad/` che).
- `/base/` → `morpho-base:3001`; `/base` redirect 301 sang `/base/`.
- `/monad/` → `morpho-monad:3002`; `/monad` redirect 301 sang `/monad/`.

nginx strip prefix trước khi proxy (`rewrite ^/base/(.*)$ /$1 break`), nên webapp
Base/Monad vẫn nhận `/api/...`, `/webapp-app.mjs`, … như khi chạy ở root.
`resolver 127.0.0.11` + `proxy_pass` qua biến cho phép nginx start dù profile
Base/Monad chưa bật; request tới path chưa có upstream trả 502, không làm sập
nginx. Helper `normalizeBasePath` hỗ trợ path lồng nhau (`/foo/bar`), nhưng nginx
chỉ có location cho `/base/` và `/monad/`; muốn dùng path lồng nhau phải thêm
location/upstream tương ứng trong `nginx/default.conf`.

**Challenge rate limit sau nginx:** webapp giới hạn `/api/challenge` theo địa
chỉ socket peer (10 request/60 giây). Sau nginx, peer luôn là container nginx,
nên toàn bộ visitor dùng chung một bucket thay vì mỗi IP một bucket. Deployment
này chỉ phục vụ một người dùng; **không** mở cho nhiều người dùng không tin cậy
trừ khi chỉ tin `X-Real-IP`/`X-Forwarded-For` từ mạng nội bộ của nginx và đổi
limiter để dùng các header đó.

## 2. Chain metadata

`config/chains.json` là nguồn duy nhất cho metadata công khai của chain:

- `id`, `name`, `viemChain` (nếu có trong `viem/chains`)
- `morphoBlueAddress`
- `explorerUrl` / `explorerName`
- `nativeCurrency`
- `publicRpcUrls` / `wsRpcUrls` (key-less, dùng cho browser và fallback server)

`CHAIN_ID` chọn entry. `RPC_URLS`, `WSS_URLS`, `PUBLIC_RPC_URLS`,
`MORPHO_BLUE_ADDRESS` trong env chỉ là override; không set để lấy từ config.
Riêng `WSS_URLS=` (set rỗng) tắt hẳn WebSocket để chạy HTTP-only.
Sai địa chỉ Morpho so với chain đang chọn sẽ fail-fast (trừ khi cố ý chạy fork
với `ALLOW_CUSTOM_MORPHO=1`).

Các chain có sẵn: `1` Ethereum, `8453` Base, `143` Monad. Thêm chain mới bằng
một entry trong `config/chains.json`, không cần sửa module nào.

Lớp RPC công khai cho browser có thể tinh chỉnh bằng `PUBLIC_RPC_REFRESH_HOURS`,
`PUBLIC_RPC_MIN_ENDPOINTS`, `PUBLIC_RPC_MAX_ENDPOINTS`,
`PUBLIC_RPC_CACHE_MAX_AGE_HOURS`, `PUBLIC_RPC_HEALTH_PATH` và
`PUBLIC_RPC_PROBE_TIMEOUT_MS`; mặc định và giải thích nằm trong `.env.example`.

## 3. Env riêng cho từng chain

ETH đọc `./.env`. Base/Monad đọc `env/base.env` / `env/monad.env` (được mount
thành `/app/.env` trong container). `env/` bị gitignore và phải chứa secret —
tạo file với mode `600`:

```bash
mkdir -p env
install -m 600 .env.example env/base.env
$EDITOR env/base.env
# tương tự với env/monad.env khi bật profile monad
```

Sửa các key sau so với template: `CHAIN_ID`, `WEBAPP_URL` (path), `WEBAPP_PORT`,
`WEBAPP_SSL=0`, `PROXY_PORT`, `PROXY_RPC_URL`, `MARKETS_FILE`, `LENDER_ADDRESS`
và `INTERNAL_AUTH_SECRET` riêng cho từng chain (xem bảng key khác nhau bên dưới).
Không dùng chung secret giữa các chain.

> Tạo `env/<chain>.env` trên host **trước** khi bật profile. Nếu bind source
> không tồn tại, Docker tự tạo một directory tại đó và container fail với lỗi
> khó hiểu kiểu `/app/.env is a directory`.

Các key khác nhau giữa các chain:

| Key | ETH (`./.env`) | Base (`env/base.env`) | Monad (`env/monad.env`) |
| --- | --- | --- | --- |
| `CHAIN_ID` | `1` | `8453` | `143` |
| `WEBAPP_URL` | `https://cypherpunk.chainno.de` | `https://cypherpunk.chainno.de/base` | `https://cypherpunk.chainno.de/monad` |
| `WEBAPP_PORT` | `3000` | `3001` | `3002` |
| `WEBAPP_SSL` | `0` | `0` | `0` |
| `PROXY_PORT` | `8545` | `8546` | `8547` |
| `PROXY_RPC_URL` | `https://cypherpunk.chainno.de:8545` | `https://cypherpunk.chainno.de:8546` | `https://cypherpunk.chainno.de:8547` |
| `MARKETS_FILE` | `./config/markets.json` | `./config/markets.base.json` | `./config/markets.monad.json` |
| `LENDER_ADDRESS` | ví ETH hiện tại | ví Base | ví Monad |
| `NTFY_TOPIC` | topic ETH | topic Base | topic Monad |
| `SSL_CERT_PATH` / `SSL_KEY_PATH` | cùng cert `cypherpunk.chainno.de` | cùng | cùng |
| `INTERNAL_AUTH_SECRET` | chuỗi riêng | chuỗi riêng, khác ETH | chuỗi riêng, khác ETH/Base |

Quy tắc:

- `WEBAPP_PORT` chỉ là port nội bộ trong container; không publish ra host.
  nginx là đường vào duy nhất cho webapp.
- `WEBAPP_SSL=0` tắt TLS **của riêng webapp** vì nginx đã terminate TLS. Proxy
  RPC vẫn dùng `SSL_CERT_PATH` / `SSL_KEY_PATH` để chạy HTTPS trực tiếp trên
  port proxy của chain.
- `WEBAPP_URL` quyết định `basePath`: path của URL phải khớp location nginx
  (`/base`, `/monad`). ETH để root. Không thêm dấu `/` cuối.
- `INTERNAL_AUTH_SECRET` là **secret nội bộ** giữa webapp và proxy trong cùng
  một chain (HMAC cho session token + HTTP Basic cho call nội bộ), không phải
  mật khẩu đăng nhập của người dùng. Webapp và proxy của một chain phải dùng
  cùng giá trị; mỗi chain một giá trị riêng. Đổi giá trị làm mất phiên đăng
  nhập hiện có.
- `INTERNAL_AUTH_SECRET` rỗng = dev mode, toàn bộ auth bị bỏ qua. Bind public
  với secret rỗng sẽ fail-fast lúc start; override có chủ ý bằng
  `WEBAPP_ALLOW_INSECURE=1` (chỉ dùng local hoặc khi biết rõ rủi ro).
- `WEBAPP_PASSWORD` là alias deprecated trong một release. Nếu
  `INTERNAL_AUTH_SECRET=""` trong khi `WEBAPP_PASSWORD` vẫn set khác rỗng,
  startup fail-fast thay vì âm thầm dùng alias.
- Migrate tên secret cũ: chạy `sh scripts/migrate-auth-secret.sh <env-file>`;
  thêm `--remove-legacy` sau rollback window. Script không in giá trị secret.
- `PRESIGNED_FILE` mặc định `./data/presigned.json`; mỗi container có volume
  `/app/data` riêng nên không cần đổi path. Tuyệt đối không mount chung volume.
- `CONTAINER_NAME` chỉ còn ý nghĩa với ETH (mặc định `morpho`); Base/Monad đã
  cố định container name trong compose.

## 4. Markets theo chain

`MARKETS_FILE` phải trỏ tới file riêng của chain:

- ETH: `config/markets.json` (giữ nguyên allow-list hiện có).
- Base: `config/markets.base.json`.
- Monad: `config/markets.monad.json`.

Base/Monad dùng **market thủ công**: lender đang biết không có vị thế supply
nào trên hai chain này (kiểm tra qua Morpho API ngày 2026-12-03), nên auto
discovery sẽ fail-fast vì 0 market. Copy từ file mẫu rồi điền market id thật:

```bash
cp config/markets.example.json config/markets.base.json
# sửa id/minLiquidity/suddenDrainMultiplier theo token của Base
```

Quy ước chung của market config:

- File thủ công tồn tại ⇒ nó THẮNG và auto discovery tắt.
- Không có file thủ công ⇒ `docker-entrypoint.sh` dò market đang có vị thế
  supply của `LENDER_ADDRESS` trên `CHAIN_ID` qua Morpho REST API, ghi
  `data/markets.auto.json` trong volume riêng của chain. Discovery fail (0
  market, >9 market, API lỗi) ⇒ container exit; `restart: unless-stopped` sẽ
  restart theo backoff, xem log `[markets]` rồi sửa config/API.
- `config/markets.overrides.json` (tùy chọn) chỉ đổi field của market đã có;
  id không khớp bị cảnh báo và bỏ qua. Override thắng auto nhưng không thêm/bớt
  market.
- Đổi `LENDER_ADDRESS`: xóa `data/markets.auto.json` trong volume của chain
  trước khi restart để tránh `AUTO_LENDER_MISMATCH`.
- `config/markets.*.json` đã được gitignore; giữ `!config/markets.*.example.json`
  để file mẫu vẫn được commit.

## 5. Lệnh vận hành

```bash
# ETH + nginx (mặc định)
docker compose up -d

# ETH + nginx + Base (không tắt các service không có profile)
docker compose --profile base up -d

# Thêm Monad sau khi VPS đủ RAM
docker compose --profile monad up -d

# Log / dừng / gỡ riêng một chain
docker compose logs -f morpho-base
docker compose stop morpho-base
docker compose down morpho-base        # gỡ container Base, GIỮ volume Base
```

`docker compose --profile base up -d` không làm mất ETH/nginx đang chạy; các
service không có profile được giữ nguyên. `down` không có `-v` không xóa
volume.

Kiểm tra nhanh sau khi start:

```bash
# ETH webapp qua nginx
curl -sk -o /dev/null -w '%{http_code}\n' https://cypherpunk.chainno.de/

# Đúng chain qua proxy (Base trả 0x2105)
curl -sk -X POST https://cypherpunk.chainno.de:8546/ \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'

# Base webapp qua path (khi profile base đang chạy)
curl -sk -o /dev/null -w '%{http_code}\n' https://cypherpunk.chainno.de/base/
```

Trong webapp, kết nối ví sẽ tự `wallet_switchEthereumChain` sang `CHAIN_ID`;
nếu ví chưa có chain, webapp gọi `wallet_addEthereumChain` bằng RPC/explorer
của chain đó. Proxy trả `eth_chainId`/`net_version`/`morpho_proxyInfo` theo
`CHAIN_ID`.

## 6. Bất biến an toàn

- **ETH identity là bất biến.** Service `morpho`, container `${CONTAINER_NAME:-morpho}`,
  volume key `presigned_data` và tên volume thật
  `morpho-monitor_presigned_data` phải giữ nguyên. Ngoại lệ duy nhất là migration
  legacy đã set `PRESIGNED_VOLUME_NAME` đúng volume cũ (xem
  [migration-chain-config.md](./migration-chain-config.md)). Khi recreate
  deployment ETH, kiểm tra container mới vẫn mount đúng volume đó — không có
  fallback volume rỗng.
- **Không bao giờ `docker compose down -v`.** Lệnh đó xóa toàn bộ volume, gồm
  registry presigned và market auto của mọi chain.
- **Không dùng `--remove-orphans`.** Service của profile không bật vẫn được
  định nghĩa trong compose nên không phải orphan; cờ này có thể xóa container
  không khớp cấu hình đang chạy, nên giữ rule tránh tuyệt đối.
- **Không publish webapp port.** Chỉ nginx 443 và các proxy port
  (8545/8546/8547) được ra host.
- **Một volume `presigned_data` cho mỗi chain.** Registry chứa raw signed tx;
  trộn volume giữa các chain có thể khiến monitor chain này thấy bundle chain
  khác. Compose project chung nhưng volume key khác nhau; đừng mount chung.
- **Không share network khi `down`.** `docker compose down` chỉ tác động profile
  đang active; khi chain khác vẫn chạy, dùng `docker compose stop <service>`
  hoặc `docker compose down <service>` để tránh lỗi shared network còn active
  endpoint.
- **Bundle bị ràng buộc chain.** Chữ ký EIP-155 mang `chainId`; webapp, proxy,
  monitor và CLI verify đều kiểm `chainId` trước khi lưu/broadcast. Bundle của
  chain khác bị từ chối trước khi lưu/broadcast: webapp/proxy trả lỗi 400 nêu
  rõ `chainId`, monitor phân loại là `CONFIG_MISMATCH` và giữ nguyên bundle.
- **WSS và HTTP RPC đều kiểm chain.** Endpoint trả sai `eth_chainId` bị loại
  trước khi subscribe/gửi request; tất cả endpoint sai mới fail-fast
  `CHAIN_ID_MISMATCH`.
- **Cache verified phải đủ ngưỡng.** `readVerifiedCache` trả `null` khi danh
  sách https hợp lệ dưới `PUBLIC_RPC_MIN_ENDPOINTS`; browser không bao giờ nhận
  danh sách RPC bị cụt.
- **Explorer/alert/quota theo chain.** Link tx, cảnh báo vòng đời và TTS lấy
  tên chain/explorer từ config; mỗi chain có `MAX_NOTIFICATIONS_PER_DAY` và
  `NTFY_TOPIC` riêng.
- **Cert renewal:** nginx giữ 443; certbot `standalone` vẫn cần port 80. Nếu
  không mở được port 80, dùng DNS-01 challenge thay cho HTTP-01. Tại thời điểm
  2026-12-03, cert hiện tại hết hạn 2027-02-13 (ngày này sẽ cũ sau mỗi lần
  renewal). Quy trình renewal + deploy hook (restart các container đọc cert trực
  tiếp trước, reload nginx sau) thuộc Task 8 của rollout.

## 7. Rollout khuyến nghị

1. **Monitor-only**: bật monitor cho Base trước, chưa dùng webapp để ký. Xác
   nhận market id, liquidity, alert và explorer.
2. **Webapp đọc**: mở `/base/`, kết nối ví, kiểm tra market/position và
   `window.MORPHO_CONFIG` đúng chain; chưa ký.
3. **Ký/rút**: chỉ bật sau khi đã xác nhận `eth_chainId`, Morpho address và
   một bundle thử trên chain đó. ETH giữ nguyên deployment/volume cho tới khi
   Base ổn định.
4. **Monad**: chỉ thêm sau khi VPS đủ RAM (≥ 2 GB hoặc chấp nhận monitor-only).

Nâng deployment ETH cũ lên bản chain-config (backup, volume, `.env`, verify,
rollback) xem [migration-chain-config.md](./migration-chain-config.md). Tóm tắt
tối thiểu cho ETH:

```bash
# trong .env của deployment ETH
CHAIN_ID=1
CHAIN_CONFIG_FILE=./config/chains.json
MORPHO_BLUE_ADDRESS=      # bỏ trống, lấy từ chains.json
WEBAPP_PORT=3000          # chỉ nội bộ; nginx publish 443, webapp không publish
WEBAPP_SSL=0
```

Sau đó copy `config/chains.json` lên host (Docker đã mount `./config`), rebuild
image rồi restart.
