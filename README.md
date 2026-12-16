# ⚡ BlockWay Launcher v42.9.5 PRO — Pure Horizon Glass Unified Edition (`blockway-launcher`)

<p align="center">
  <img src="docs/app-banner.png" alt="BlockWay Launcher — Every World, One Place" width="100%" style="border-radius:14px;" />
</p>

<p align="center">
  <a href="https://buiduchuy2010qn-prog.github.io/blockway-launcher/"><img src="https://img.shields.io/badge/Official_Website-BlockWay_Launcher-0284c7?style=for-the-badge" alt="Website" /></a>
  <a href="https://github.com/buiduchuy2010qn-prog/blockway-launcher/releases/latest"><img src="https://img.shields.io/badge/Release-v42.9.5_PRO-6b4bff?style=for-the-badge" alt="Latest Release" /></a>
  <a href="https://github.com/buiduchuy2010qn-prog/blockway-launcher"><img src="https://img.shields.io/badge/Minecraft_1.7.10_to_26.3-8_Core_Loaders_+_Horizon_Rust-f97316?style=for-the-badge" alt="8 Core Loaders" /></a>
</p>

**BlockWay Launcher** (*Every World, One Place* — phát triển bởi **buiduchuy2010qn-prog**) là trình khởi chạy Minecraft đa nền tảng (**Windows & Linux**) hợp nhất cả **Electron Launcher (`src/`)** lẫn **Nhân mã nguồn Rust (`rust-engine/`)** trong **1 repo duy nhất (`buiduchuy2010qn-prog/blockway-launcher`)**, kết hợp đầy đủ **7 Mod Loader Java truyền thống** (`Vanilla`, `OptiFine`, `Fabric`, `Forge`, `NeoForge`, `Quilt`, `Legacy Fabric`) cùng nhân thứ 8 **🦀 Horizon Rust** (client & server viết bằng Rust chạy trên Vulkan / DirectX 12). Hỗ trợ **Tài khoản Microsoft** (kiểm tra quyền sở hữu Minecraft: Java Edition chính thức), **Tài khoản Cloud 24/7** và **Chế độ Offline** để chơi đơn / LAN.

🌐 **Trang chủ chính thức:** **[https://buiduchuy2010qn-prog.github.io/blockway-launcher/](https://buiduchuy2010qn-prog.github.io/blockway-launcher/)**

---

## ✨ Điểm mới trong `v42.9.5 PRO` (Lightweight Assets, Lazy Startup & Render Polish)

- **🪶 Nén tài nguyên ảnh & Gói OTA gọn nhẹ (~2.5 MB):**
  - Chuyển `app-banner-hero.png` (`805.3 KB`) sang `app-banner-hero.webp` (`70 KB`), chuyển 6 ảnh thế giới `.jpg` sang `.webp` (tổng 8 ảnh `401.2 KB`), nén gọn `app-logo.png` (`686.6 KB` → `166 KB`), và loại banner `README` (`app-banner.png`, `810.9 KB`) khỏi gói cập nhật OTA.
- **⚡ Trì hoãn tác vụ nền & Giảm chi phí kết xuất giao diện:**
  - Chuyển các lệnh nạp trạng thái Rust Studio, RAM Coach, PvP/Replay và Local Server từ lúc mới mở app sang khi người dùng thực sự chuyển tab (`switchMainTab`), tăng chu kỳ đo phần cứng `getSystemInfo()` lên `30s` (bỏ qua khi ẩn hoặc ở tab khác), gỡ bỏ lớp `backdrop-filter: blur(8px)` kép ở `.modal-backdrop`, thêm `contain: layout style` cho danh sách thẻ và `decoding="async"` / `loading="lazy"` cho ảnh.

## ✨ Điểm mới trong `v42.9.4 PRO` (Stability, Atomic Retry, Abortable Launch & Crash Doctor 3.0)

- **🛡️ Tải tệp nguyên tử, Tự thử lại & Tự chữa bộ đệm hỏng (`v42.9.4 PRO`):**
  - Mọi lượt tải tệp JSON/JAR/Mod/Asset/Updater đều ghi tạm qua `.part`, kiểm tra tính toàn vẹn (`PK` + ZIP EOCD / JSON parse / chặn trang lỗi HTML 5xx), tự thử lại khi gặp lỗi mạng thoáng qua (`5xx` / `429` / `ECONNRESET` / `ETIMEDOUT`) và chỉ đổi tên nguyên tử khi tệp đạt chuẩn.
  - Gia cố MCLC (`checkJava`, `getJar`, `getAssets`, `downloadToDirectory`, `getVersion`) với hàng đợi giới hạn luồng (`runPool`), tự dọn tệp index/jar hỏng và bổ sung nút **Dọn & Sửa bộ đệm khởi động** (`crash:repair-cache`) ngay trong Bác Sĩ Crash.
- **⚡ Hủy mở game tức thì qua `AbortController` & Sửa lỗi tranh chấp Hủy → Mở lại:**
  - Truyền `AbortController` / `AbortSignal` xuyên suốt `launchMinecraft`, `fetchJson`, `downloadFile`, `runPool` và toàn bộ pipeline MCLC để khi bấm `✕ HỦY MỞ` lập tức ngắt socket tải đang chạy, dọn tệp `.part` và cho phép mở lại ngay không còn xung đột nền.
  - Nâng thời gian chờ thoát game an toàn lên `25s`, ghi `config.json` nguyên tử, lưu cache `.ico` về `userData`, bảo vệ mọi lời gọi IPC nền (`try/catch`) và chặn race condition ở bộ chọn phiên bản & hộp thoại xác nhận.
- **🩺 Bác Sĩ Crash 3.0 Trung Thực (Không báo sửa giả, Đồng bộ sửa lẻ ↔ 1-Click):**
  - Tách biệt hoàn toàn lỗi khởi động (`LAUNCH_ERR`) khỏi báo cáo crash cũ, loại trừ danh sách `-- System Details --` để không đổ lỗi oan cho mod vô tội, đồng bộ trạng thái `completedFixKeys` giữa nút sửa lẻ với nút `1-Click`, ghi nhận sửa đã xong qua nhiều lần Thử lại và hiển thị trạng thái trung thực khi đồng bộ Mod đã khớp chuẩn.

## ✨ Điểm mới trong `v42.9.3 PRO` (UI/UX Pro Max & WCAG AA)

- **🎨 Chuẩn UI/UX Pro Max & Tương phản WCAG AA (Dark Horizon + Light Prism/Sakura):**
  - Bổ sung biến `--accent-ink` đảm bảo độ tương phản văn bản & huy hiệu (`>= 4.5:1`), tăng độ sáng chữ phụ (`--hzl-ink-2` / `--hzl-ink-3`), làm nổi nút Cài đặt đang chọn, giữ 1 hàng `Chính thức | Snapshot | Beta`, và tránh đụng độ chữ tím trên nút `#topNotifBadge` (`#dc2626`/`#ffffff`) cùng quy chuẩn `1 Primary CTA` trên mỗi màn hình.
- **♿ Trợ năng bàn phím, IME tiếng Việt & Reduced Motion:**
  - Thêm `aria-label` đầy đủ cho 20 nút icon và các ô nhập liệu, `role="dialog" aria-modal="true"` trên mọi hộp thoại, `role="status"`/`aria-live` cho thông báo toast, chặn gửi sớm `Enter` khi đang gõ bộ gõ tiếng Việt (`e.isComposing || e.keyCode === 229`), và tạm dừng hoạt ảnh CSS/WebGL 3D khi bật `@media (prefers-reduced-motion: reduce)`.
- **🧩 Icon SVG đơn sắc & Tối ưu không gian `1024×700`:**
  - Thay biểu tượng emoji rời rạc bằng hệ SVG nét mảnh `.bw-ui-ico`, đảm bảo kích thước chạm tối thiểu `>= 24×24px`, dọn gọn bố cục sân khấu Nhân vật 3D ở cửa sổ `1024×700`, sửa thuật ngữ `Shared CDS (-Xshare:auto)` và gỡ tệp ảnh trùng `minecraft-logo.png` (`810.9 KB`).

## ✨ Điểm mới trong `v42.9.2 PRO` (Multi-Provider Skin Sync & Zero-Clone Multiplayer)

- **👕 Sửa triệt để lỗi nhân bản Skin & Hỗ trợ nguồn Skin TLauncher (`v42.9.2 PRO`):**
  - **Nhận diện Skin đa nguồn thật theo tên nhân vật (`resolveOnlineSkinByUsername`):** Tra cứu tuần tự **Mojang → TLauncher → Ely.by → LittleSkin** (tự đồng bộ đúng kiểu tay `slim` / `default` cho mô hình 3D, không còn nhận ảnh giả placeholder khi gõ tên tài khoản không có trên Mojang).
  - **Chấm dứt lỗi bạn bè biến thành bản sao giống hệt nhau:** Ngừng tạo/kích hoạt `AetherSkinSync.zip` trên mọi Mod Loader (`Fabric`, `Forge`, `NeoForge`, `Quilt`, `Horizon Rust`) và mọi kết nối Multiplayer; tự gỡ `file/AetherSkinSync.zip` khỏi `options.txt` trước khi vào game.
  - **Tự trang bị `CustomSkinLoader` & Bổ sung nguồn `TLauncher`:** Khi mở lõi Mod ở chế độ đồng bộ Skin, tự kiểm tra/cài `CustomSkinLoader` từ Modrinth và tự động bổ sung máy chủ skin **TLauncher** (`auth.tlauncher.org`) vào `CustomSkinLoader.json` kể cả với cấu hình cũ.

## ✨ Điểm mới trong `v42.9.1 PRO` (Smart Crash Doctor 2.0 & Clean Modal Footer)

- **🩺 Bác Sĩ Crash 2.0 — Bắt chuẩn xác lỗi Mod gây văng game (`v42.9.1 PRO`):**
  - **Nhận diện lỗi nạp Entrypoint, `ModLoadingException` & lệch API giữa 2 Mod:** Phân tích chính xác ngoại lệ Java (`NoSuchMethodError`, `NoClassDefFoundError`, `IncompatibleClassChangeError`, `LinkageError`...) và dòng `provided by '<modId>'`, chỉ rõ tệp `.jar` gây văng kèm Mod nền liên quan.
  - **Chuẩn hóa mã thoát & Loại bỏ báo xanh sai:** Chuyển mã thoát 32-bit Windows (`4294967295` → `-1`), không bao giờ hiện *"không phát hiện xung đột"* màu xanh khi game vừa văng (`severity: 'medium'`), tự mở trích đoạn Crash Log khi cần đối chiếu.
  - **Tự tắt đúng Mod gây văng & Giao diện 1 hàng:** `executeAutoHealAll` xử lý trực tiếp hành động `crash-culprit` trước khi đồng bộ Mod và giữ nguyên thẻ chẩn đoán gốc; chân hộp thoại `#crashDoctorModal` căn 1 hàng gọn không rớt nút `Đóng`.

## ✨ Điểm mới trong `v42.9.0 PRO` (Instant Fabric/Java Launch & Zero-Overlap Launching Bar)

- **🚀 Mở Fabric & Java 21+ tức thì, sửa triệt để điểm treo 7 phút (`v42.9.0 PRO`):**
  - **Loại bỏ cờ Dynamic AppCDS gây kẹt lớp Fabric/Mixin:** Bỏ `-XX:+AutoCreateSharedArchive -XX:SharedArchiveFile=...` khỏi mặc định trong `buildJavaAppCdsArgs` (giữ `-Xshare:auto` dùng sẵn `classes.jsa` của JDK trong `~18ms`), giảm thời gian khởi động Fabric 1.21.11 từ `~7 phút 37 giây` xuống `~1.3 giây`.
  - **Đường dẫn nhanh tìm Java & Bộ nhớ đệm `zipSig` cho thư mục `mods/`:** Tìm thẳng `runtimes/jre-<major>` trong `< 2ms` + cache `listJavaCandidates` và `checkJava`; lưu dấu vân tay `zipSig` (`size:mtimeMs`) trong `.aether-mods-meta.json` để bỏ qua đọc lặp ZIP khi bấm Chơi; mở rộng fast-skip `Handler.prototype.getAssets` cho cả Fabric/Quilt/OptiFine và tiết lưu sự kiện `progress` 80ms.
  - **Sửa dứt điểm lỗi giao diện Hero khi đang mở game:** Cho phép `.hpc-main-row` xuống hàng gọn khi hiện nút `✕ HỦY MỞ` (không còn chồng chéo `Dán IP Server | Vào phòng` lên `Turbo Smooth`), đồng bộ chiều cao `54px`, hiển thị dải trạng thái `#statusText` / `#progressPercent` trực tiếp khi đang mở hoặc báo lỗi, và tăng tương phản chữ trắng `#ffffff` cho nút `⭐ Sao Đêm`.

## ✨ Điểm mới trong `v42.8.0 PRO` (Zero-Lag Install, Non-Blocking Worker Unpack & GPU Hibernation)

- **⚡ Xóa bỏ điểm nghẽn Cài đặt ban đầu, Giao diện Launcher & Vào game (`v42.8.0 PRO`):**
  - **Không còn đứng app khi cài Java / Nhân Rust:** Tách giải nén `.zip`/`.tar.gz` sang Worker Thread / `spawn` bất đồng bộ (`extractArchiveOffThread`) kèm băm tệp streaming (`hashFileAsync`), đồng thời trì hoãn nạp module backend + kiểm tra OTA ngầm tới sau khi cửa sổ hiển thị xong để mở app tức thì.
  - **Lướt Kho Mod mượt, không tải ngầm `.jar` hàng loạt:** Bật `probeOnly: true` khi hiển thị thẻ Mod ở chế độ Nhân Rust — chỉ kiểm tra metadata & Datapack Modrinth thay vì tải từng tệp `.jar` tới 20 MB vào `.staging` chỉ để gắn nhãn.
  - **Bảo vệ chống khựng Swap/Pagefile & Tôn trọng VSync/FPS người chơi:** Chỉ bật `-XX:+AlwaysPreTouch` và `-Xms 1024M` khi máy `>= 16 GB` RAM và còn tối thiểu `allocatedRamGB + 2.5 GB` RAM trống; tự tính trần `maxFps` an toàn cho `options.txt` / `horizon-graphics.txt` bằng `onlyIfMissingKeys` để không ghi đè thiết lập VSync/FPS người dùng chỉnh trong game; giảm đồng thời worker tải asset (12 luồng) để tránh nghẽn đĩa/Antivirus.
  - **Kính mờ 12px nhẹ GPU & Đóng băng hoàn toàn khi đang chơi:** Bật `backgroundThrottling: true` (gỡ cờ ép chạy nền), cache telemetry `sys:info` 120 giây (polling `10s`), hạ bán kính `backdrop-filter` xuống `12px` và kích hoạt `html.is-gameplay-hibernated` tắt toàn bộ blur/animation/canvas khi vào Minecraft.

## ✨ Điểm mới trong `v42.7.0 PRO` (Full-App Audit Fixes, Hardened Security & Zero-Clip Horizon Glass UI)

- **🛡️ Kiểm toán & Vá toàn diện lõi Khởi chạy, Thế giới, Xác thực & Bảo mật (`v42.7.0 PRO`):**
  - **Khởi chạy & Nhân Rust (`launcher-engine.js`, `main.js`):** Khóa chặn chạy đè 2 tiến trình game đồng thời (`mcGameRunning`), sửa kiểm tra phiên bản Java yêu cầu (`await getRequiredJavaMajor`), sửa nạp lại shader/phiên `.horizon-session-*` sạch sẽ khi thoát game, dọn khóa tải modpack an toàn khi hủy hộp thoại và chặn hạ cấp OTA không hợp lệ.
  - **Bảo mật Thế giới, Tải tệp & OAuth (`world-creator.js`, `microsoft-auth.js`):** Khóa chặt giải nén & sao lưu/khôi phục Map trong phạm vi thư mục `saves/` (chặn path traversal), làm sạch vùng chunk cũ khi khôi phục, giới hạn chuyển hướng HTTP 3xx + xác thực HTTPS host trên kho Skin, nâng OTP Cloud lên `crypto.randomInt`, hủy phiên OAuth/Trình duyệt cũ gọn gàng khi mở lại.
  - **Sửa triệt để lỗi JavaScript & Giao diện (`store-features.js`, `renderer.js`, `horizon-glass.css`, `layout-v33.css`):** Loại bỏ hoàn toàn lỗi runtime khi danh sách Mod trống / xem trước UUID Crack / đồng bộ trường tài khoản (`usernameInput`, `modTargetInstanceSelect`), sửa dứt điểm cắt chữ nút (`📷 Chính diện`, `Chính thức`, `⚔️ Vũ Khí & PvP`, nút UI Studio), nâng tương phản nút OptiFine trên nền sáng Sakura/Crystal và cân đối lưới thẻ tab Công cụ.
- **🚀 Nâng cấp nền tảng hiện đại & Thanh trạng thái Nhân Rust (`v42.6.3 PRO`):**
  - Nâng cấp lõi đóng gói lên **Electron 45**, **electron-builder 26**, **`adm-zip` 0.6** và **`minecraft-launcher-core` 3.18** giúp khởi động app nhanh hơn khi dùng pin, tăng tốc giải nén Modpack/Datapack UTF-8 và vá bảo mật Chromium mới nhất.
  - Bổ sung nút hiển thị **trạng thái Nhân BlockWay Rust trực tiếp ngay thanh bên** (`🦀 Nhân Rust #commit ✓`), bấm 1 chạm để kiểm tra/nâng cấp và tự đồng bộ khi bản nâng cấp ngầm từ GitHub hoàn tất.
- **⚡ Mở game `<1s` ngay cả khi đăng nhập Microsoft & Khi dùng pin (`v42.5.0` → `v42.5.1 PRO`):**
  - **Đệm token Microsoft 24 giờ (`0ms` khi bấm Chơi)** kèm tự làm mới ngầm lúc mở app và không chặn nút Play khi vào Nhân Rust chơi đơn.
  - **Mở khóa CPU Hybrid dòng U & Chế độ Pin:** gỡ trần 3 worker trên chip lai ít P-core (như Intel Core U-series 12 luồng → `9 worker threads`), tắt giới hạn EcoQoS (`disable_thread_power_throttling`) trên toàn bộ luồng worker Rust, bỏ `batteryMode:true` mặc định, loại bỏ hoàn toàn các lệnh PowerShell đồng bộ (`EmptyWorkingSet`, `Win32Title`), lười tải backend và giữ `powerSaveBlocker` khi đang chơi.
- **🌍 Cô lập Thế giới Nhân Rust & Vào map Datapack 1 chạm (`v42.5.0` → `v42.5.2 PRO`):**
  - Tách riêng toàn bộ thế giới chơi đơn của Nhân Rust vào thư mục **`horizon-rust/saves`** (tự di chuyển map cũ bị lệch siêu dữ liệu, bảo vệ nguyên vẹn `.minecraft/saves` của Java Edition) và đồng bộ nhãn phiên bản theo đúng profile đang chọn (`1.21.11` / `26.3`) với `DataVersion: 5023` chuẩn xác.
  - Tắt bảng hỏi *"Cài đặt thử nghiệm / Experimental Settings"* khi mở các thế giới dùng Datapack thế hệ mới (*Terralith*, *SkyBlock*, *OneBlock*) từ menu **Chọn thế giới**.

## ✨ Nền tảng `v42.4.x PRO` (Instant `<1s` Rust Warm Path, Ultra-Light Rust HeapCompact & Full-Version Smooth v5)

- **⚡ Khởi chạy BlockWay Rust `<1s` (`v42.4.1 PRO`):**
  - Loại bỏ kiểm tra OTA chặn đồng bộ trên nút Play khi nhân `horizon-client.exe` và tài nguyên `26.3` đã sẵn sàng (`<1ms` warm fast-path).
  - Đọc trực tiếp metadata `blockway-rust-build.json` (`0ms`) và đệm đĩa `.launch-api-cache.json` thay cho gọi `execFileSync(horizon-client.exe --launch-api)` trên mỗi phiên mới.
  - Đệm dấu vân tay thư mục cho `portJavaJarsToHorizonRust` và `sanitizeCorruptedWorldgenDatapacks`, thu gọn dọn `.datafix` theo từng thế giới thay vì duyệt đệ quy 5 tầng, bỏ ghi lặp `options.txt`/`horizon-player.txt`/skin PNG, trì hoãn `EmptyWorkingSet` khỏi 6 giây đầu khởi tạo Vulkan/DX12 và chuyển trạng thái UI sang đang chơi trong `550ms`.

## ✨ Nền tảng `v42.4.0 PRO` (Ultra-Light Rust HeapCompact, Full-Version Smooth v5 `1.8.9` → `26.3` & 120Hz Launcher Hibernation)

0. **🚀 Ba Trụ Cột Siêu Nhẹ & Đa Phiên Bản (`v42.4.0 PRO Ultra-Light & Full-Version`):**
   - **🦀 Ultra-Light Rust Core (`horizon-threads` + `Cargo.toml`):** Bổ sung nén bộ nhớ đệm gốc Windows **`HeapCompact`** (`GetProcessHeaps`) thu hồi RAM của driver Vulkan/DX12/Win32, tinh chỉnh **`mimalloc` v3** trả trang vật lý tức thì về hệ điều hành (`PURGE_DECOMMITS=1`, `PAGE_FULL_RETAIN=0`, `PURGE_DELAY=0`, `ARENA_PURGE_MULT=1`), rút gọn stack luồng worker còn **`1 MiB`**, giải phóng bộ đệm nhàn rỗi sau **`3s`**, lược bỏ ký hiệu gỡ lỗi **`strip = "debuginfo"`** khi đóng gói release, đi kèm nhận diện **Windows Hybrid P-Core** & tắt **EcoQoS Power Throttling**.
   - **⚡ Full-Version Smooth v5 (`1.8.9` → `26.3`):** Tự động tối ưu chuẩn xác theo từng thế hệ Minecraft: bật **`useVbo:true` + `fboEnable:true`** cho bản cổ điển `1.8.9` / `1.12.2` (loại bỏ nghẽn OpenGL Display Lists), đặt **`menuBackgroundBlurriness:0`** trên `1.21`–`26.3` chống tụt FPS khi mở túi đồ/rương, tự cấu hình **`badoptimizations.txt`** cùng FerriteCore / Lithium / C2ME / MoreCulling & Rust `opaqueIce` / `lodDistance:16` (**hoàn tác nguyên bản 1-Click**), kết hợp giới hạn luồng **G1GC thông minh** cho CPU nhiều nhân + **`-XX:+AlwaysPreTouch`**, **Java 25 Compact Object Headers + Auto AppCDS (`.jsa`)** và **Windows DirectX dGPU Auto-Binding** (`GpuPreference=2;`).
   - **🖥️ 120Hz Ultra-Light Launcher (`src/main.js` + `horizon-glass.css`):** Loại bỏ hoàn toàn giật khung hình khi cuộn danh sách dài nhờ gỡ `backdrop-filter` lồng trên từng dòng thẻ và bật **`content-visibility: auto`**, kích hoạt **Chromium GPU Zero-Copy Rasterization** (`enable-gpu-rasterization`, `enable-zero-copy`) và tự động chuyển sang **Ngủ Đông 1 FPS (`setFrameRate(1)`)** khi thu nhỏ lúc đang chơi game.

1. **🌌 Hợp nhất Monorepo (`rust-engine/`), Theme Studio Kính Mờ & Ưu tiên Mod đã cài (`Pure Horizon Glass`):**
   - **Kho Mod tự động đưa gói đã cài lên đầu (`Installed-First Mod Store`):** Mọi Mod, Shader, Resource Pack và Modpack đã cài (`✓ Đã Cài`) luôn được xếp cố định ở đầu danh sách ở cả 8 Core Loaders (kể cả các gói ngoài Top 48 tìm kiếm và ngay khi vừa bấm tải cài đặt trực tiếp).
   - **Hợp nhất 100% vào repo gốc `buiduchuy2010qn-prog/blockway-launcher`:** Toàn bộ mã nguồn Nhân Rust đa phiên bản (`rust-engine/`), GitHub Actions CI (`build-rust-core.yml`, tag `rust-core`) và OTA của Launcher đều nằm chung trong 1 kho mã nguồn chính thức duy nhất.
   - **Giải nén nguyên bản & Tự phục hồi Datapack 26.3 (`Worldgen Guard`):** Phát hiện và giữ nguyên 100% cấu trúc `density_function` chuẩn Minecraft 26.3 (`left`/`right`/`input`) khi cài các Datapack thế giới lớn như *Terralith 26.3*, đồng thời tự động kiểm tra & khôi phục/cách ly Datapack lỗi trước khi vào Thế giới để chống văng game tuyệt đối.
   - **Điều hướng chính trên Thanh Kính Nổi phía trên (`Top Floating Bar`):** Toàn bộ các mục chính (`Trang chủ`, `Chơi game`, `Kho Mod`, `Modpack`, `Thế giới`, `Máy chủ`, `Skin 3D`, `Công cụ`), tìm kiếm nhanh (`Ctrl K`), Hồ sơ tài khoản Microsoft/Offline và Cài đặt nằm gọn gàng trên thanh nổi phía trên.
   - **Cột Kính Mờ bên trái chuyên biệt cho 8 Core Loaders (`Left 8-Core Rail`):** Giữ trọn **Logo chính thức của BlockWay** ở góc trái trên, bên dưới là danh sách chuyển nhanh 1 chạm cả **8 Core** (`BlockWay Rust`, `Fabric`, `Forge`, `NeoForge`, `OptiFine`, `Quilt`, `Legacy PvP`, `Vanilla`) kèm lối tắt `SMP & Co-op LAN` và thẻ trạng thái hệ thống không quảng cáo.
   - **Tinh giản triệt để ảnh nền dư thừa & Kho Mod chuẩn Horizon:** Bầu trời sao đêm dịu tĩnh kết hợp ánh hoàng hôn thấp ở chân trời; sân khấu Nhân vật 3D kính trong suốt (không chồng ảnh banner Minecraft); danh sách Thế giới gần đây và **Kho Mod** hiển thị dạng **hàng ngang kính mờ gọn sắc nét** đi kèm **Bảng Chi Tiết Cố Định (`Sticky Inspector`)** và **100% ảnh gốc từ CDN Modrinth**.

1. **🔒 Gia cố Bảo mật toàn diện (`P0 Security Hardening`):**
   - **Khóa nguồn gọi IPC (`assertTrustedIpcSender`):** Mọi kênh `ipcMain.handle` và `ipcMain.on` xác thực chặt `event.sender === mainWindow.webContents`, từ chối subframe và nguồn không phải `file://`.
   - **Kiểm tra đường dẫn & giải nén an toàn (`openDirectorySafely` + `extractZipSafely`):** Chặn đường dẫn mạng UNC (ngăn rò rỉ NTLM trên Windows), xác minh `isDirectory()` trước khi gọi `shell.openPath` để không bao giờ kích hoạt nhầm tệp thực thi, và chặn triệt để lỗ hổng `Zip-Slip` (`../`) khi giải nén.
   - **Mã hóa khóa tài khoản trên ổ cứng (`Electron safeStorage`):** Tự động mã hóa `accessToken` / `refreshToken` (Microsoft & Cloud) trong `aether-config-v5.json` và khóa API CurseForge thông qua cơ chế bảo mật gốc của hệ điều hành (Windows DPAPI / Linux Secret Service).
   - **Xác thực CSRF/State OAuth2 & Làm sạch `innerHTML`:** Bổ sung tham số `state` ngẫu nhiên 128-bit kiểm tra hằng thời gian (`crypto.timingSafeEqual`) cho luồng đăng nhập Microsoft loopback & cổng Web Cloud nội bộ; chuẩn hóa `escapeHtml` trên toàn bộ giao diện.
   - **Cập nhật OTA kiểm định SHA-256 chặt chẽ (`Fail-Closed`):** Đồng bộ bộ đọc bảng băm `ota-manifest.json` (bao gồm cả `package.json` và toàn bộ `src/**/*`), hủy cập nhật kèm cơ chế khôi phục nguyên tử (atomic rollback) nếu bất kỳ tệp nào lệch mã băm SHA-256.
2. **🦀 Nhân Horizon Rust & Kiểm định Mod trung thực 100% (`v41.7.x` → `v41.8.1`):**
   - Tích hợp trực tiếp kho gói **`.hmod`** và Shader WGSL **`.hshader`** chính thức của Horizon Rust (kiểm tra SHA-256), đi kèm **5 tiện ích Rust gốc** (*Minimap, Zoom, Tọa độ, Keystrokes, FPS*) và trình biên dịch `horizon-port-jar.exe` chuyển khối vuông, vật phẩm, công thức & Datapack sang gói chạy thật trên nhân Rust.
   - **Chặn 100% cài giả:** Mọi Mod từ Modrinth được kiểm định trước khi mở nút cài; các Mod thuần mã máy Java Mixin được phân loại rõ ràng và gợi ý chuyển sang Core `Fabric` thay vì cài nhầm vào nhân Rust.
3. **🎨 Tinh chỉnh Phân cấp Thị giác & Studio Giao diện (`P3 UI Polish`):**
   - Cân chỉnh lại độ tương phản và bề mặt nút phụ trên chủ đề **Sakura (Trắng Hồng)** để làm nổi bật rõ nút hành động chính **`▶ CHƠI NGAY`**, giảm nhiễu viền hồng đậm khi mở nhiều khu vực cùng lúc và bổ sung viền `:focus-visible` chuẩn trợ năng bàn phím.
   - Hỗ trợ **7 chủ đề màu** (*Lunar Dark, Mojang, Modrinth, Feather, Cherry, Prism Sáng, Sakura Hồng, Rust Obsidian*), tùy chọn màu nhấn, mật độ hiển thị (*Gọn / Chuẩn / Thoáng*), thanh bên thu gọn và độ bo góc.
4. **🧪 Quy trình Build tái lập & Kiểm thử tự động (`P4 Reproducible CI`):**
   - Bổ sung `package-lock.json`, chuyển GitHub Actions sang `npm ci` và chạy bộ kiểm thử tự động `npm test` (`node:test`) kiểm tra cú pháp toàn bộ mã nguồn, đối chiếu mã băm SHA-256 của `ota-manifest.json`, kiểm tra CSP/IPC/Zip-Slip và logic phân loại Mod Rust trước khi đóng gói `.exe` / `.AppImage` / `.deb`.

---

## 🧩 Tính năng cốt lõi

- **8 Core Mod Loaders (`1.7.10` → `26.3`):** `Vanilla`, `OptiFine` (hỗ trợ cả profile độc lập lẫn chế độ nạp Mod), `Fabric`, `Forge`, `NeoForge`, `Quilt`, `Legacy Fabric` và `Horizon Rust` (Vulkan / DirectX 12).
- **Kho Mod, Shader, Resource Pack & Modpack:** Tìm kiếm và cài đặt trực tiếp từ Modrinth & CurseForge, tự động tải thư viện phụ thuộc, quản lý từng hồ sơ Modpack độc lập (`instances/`), đóng gói `.mrpack` chia sẻ cho bạn bè.
- **Quản lý Thế giới, Hạt giống (Seed 16:9) & Cứu hộ NBT:** Tự động sao lưu thế giới sau mỗi phiên chơi, khôi phục 1 chạm, tạo nhanh thế giới từ kho hạt giống tuyển chọn và kiểm tra thông tin `level.dat`.
- **Trạm Server dòng lệnh (`nogui`) & Chơi chung LAN / `e4mc`:** Tự động phân tích dung lượng RAM & số luồng CPU để khuyến cáo cấu hình phù hợp trước khi mở máy chủ `server.jar` ở chế độ dòng lệnh không giao diện đồ họa, hoặc mở thế giới đơn qua mạng LAN / `e4mc`.
- **Tối ưu cấu hình thực tế & Khôi phục nguyên bản 1 chạm:** Tinh chỉnh có sao lưu các tệp cấu hình (`options.txt`, `optionsof.txt`, `sodium-options.json`, `modernfix-mixins.properties`, `entityculling.json`), tự động tắt `ofFastRender` khi phát hiện gói Shader đang bật để tránh lỗi đen hình, cho phép hoàn tác về trạng thái gốc bất kỳ lúc nào.

---

## 💻 Cài đặt & Phát triển từ mã nguồn

### Người dùng cuối
- **Windows (x64):** Tải bản cài đặt `BlockWay.Launcher-Setup-*.exe` hoặc bản chạy ngay `BlockWay.Launcher-Portable-*.exe` tại mục **[Releases](https://github.com/buiduchuy2010qn-prog/blockway-launcher/releases/latest)**.
- **Linux (x86_64):**
  - **AppImage** (Arch, Fedora, SteamOS): `chmod +x BlockWay.Launcher-Linux-*.AppImage` rồi khởi chạy (trên Ubuntu 22.04+ cần gói `libfuse2`).
  - **Debian / Ubuntu / Mint (`.deb`):** `sudo apt install ./BlockWay.Launcher-Linux-*.deb`.

### Nhà phát triển (Build & Kiểm thử cục bộ)
Yêu cầu **Node.js 20+** (khuyến nghị Node.js 22 LTS):

```bash
git clone https://github.com/buiduchuy2010qn-prog/blockway-launcher.git
cd blockway-launcher

# Cài đặt phụ thuộc chuẩn xác theo lockfile
npm ci

# Chạy bộ kiểm thử cú pháp, bảo mật & toàn vẹn SHA-256
npm test

# Khởi chạy ở chế độ phát triển
npm start

# Đóng gói bộ cài Windows hoặc Linux
npm run dist:win
npm run dist:linux
```

---

## 🛡️ Kiến trúc Bảo mật

| Thành phần | Cơ chế bảo vệ |
| :--- | :--- |
| **Electron Process Isolation** | `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, chặn cấp quyền thiết bị ngoài ý muốn (`setPermissionRequestHandler`). |
| **Content Security Policy** | Giới hạn `default-src 'self'`, `object-src 'none'`, không sử dụng `'unsafe-eval'`. |
| **IPC & Hệ thống tệp** | Cầu nối tường minh qua `src/preload.js`, xác thực `mainWindow.webContents` ở mọi IPC, chặn đường dẫn UNC, kiểm tra `isDirectory()` và chống `Zip-Slip`. |
| **Lưu trữ thông tin đăng nhập** | Mã hóa token bằng `Electron safeStorage` (DPAPI / Keyring) với quyền tệp `0600`; tự ẩn thông tin nhạy cảm (`<hidden>`, `<ip>`, `<user>`) khi chia sẻ log lỗi lên `mclo.gs`. |
| **Cập nhật OTA** | Đối chiếu mã băm SHA-256 bắt buộc từ `ota-manifest.json` cho từng tệp và tự động hoàn tác (rollback) nếu quá trình ghi gặp sự cố. |

---

## 📄 Giấy phép & Bản quyền Mã nguồn mở (License & Attribution)

- **BlockWay Launcher (`src/`):** Phát hành theo giấy phép **[MIT License](LICENSE)** — `Copyright (c) 2026 Bùi Đức Huy (@buiduchuy2010qn-prog)`.
- **Nhân Rust tích hợp (`rust-engine/`):** Phát triển mở rộng dựa trên dự án mã nguồn mở **[horizon-rust/horizon](https://github.com/horizon-rust/horizon)** (`Copyright (c) 2026 Ludovic Marie and the Horizon contributors`, **[MIT License](rust-engine/LICENSE)**). Đầy đủ thông báo bản quyền upstream và thư viện bên thứ ba được ghi nhận minh bạch tại **[NOTICE.md](NOTICE.md)** và **[rust-engine/THIRD_PARTY_NOTICES.md](rust-engine/THIRD_PARTY_NOTICES.md)**.
- **Tuyên bố Nhãn hiệu Mojang / Microsoft:**
  > **NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.**
  > Minecraft là nhãn hiệu đã đăng ký của Mojang Synergies AB / Microsoft Corporation. Kho mã nguồn này không chứa bất kỳ tệp tài nguyên hay mã nguồn độc quyền nào của Mojang.
