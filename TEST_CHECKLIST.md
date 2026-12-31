# Danh sách kiểm thử — Horizon PDF Vector (Bản tách 3 file)

Chưa có trình duyệt headless / Node.js trong môi trường đóng gói, nên gói mới vượt qua kiểm tra tĩnh (HTML/CSS/JS/DOM IDs). Agent kiểm thử nên phục vụ thư mục qua HTTP server cục bộ và chạy Playwright trên cả viewport mobile `390×844` (touch) và desktop `1440×900`.

## Ma trận kiểm thử

| Mã | Nhóm | Kịch bản | Tiêu chí đạt |
| :--- | :--- | :--- | :--- |
| **REG-01** | Hồi quy vỡ CSS | Mở `index.html` trên `390×844` và `1440×900` | Không màn hình đen, không lộ modal/nút `✕` phóng to khi mới mở, 0 lỗi console/pageerror |
| **REG-02** | Hồi quy mất thanh công cụ | Kiểm tra `#topBar` và `#bottomDock` trên `390×844` | Đủ 2 tầng (lớp màu + 9 công cụ) nằm gọn trong `100dvh`, mặc định công cụ `pan` |
| **REG-03** | Hồi quy nhãn đè ô vẽ | Nhập `horizon_sample_project.json` | Mặc định `labelMode === "off"`, bảng chú thích nổi tắt, thông tin vùng hiện ở `#selectionBar` đáy khi chọn |
| **MATH-01** | Diện tích & chu vi mẫu | Nhập `horizon_sample_project.json` (`94.6334 mm/pt`) | `Vùng 1` = ~`317.6 m²` (chu vi ~`71.35 m`), `Vùng 2` = ~`913.5 m²` (chu vi ~`121.13 m`) |
| **PDF-01** | Nạp PDF & tự hiệu chuẩn | Nạp `20112026.Đào đất - Horizon.pdf` qua UI hoặc `loadPdfArrayBuffer` | `mmPerWorldPx` nằm quanh `94.63 ± 0.5%`, tìm đủ 3 cặp trục, zoom `250%` kích hoạt `#pdfHiResCanvas` |
| **PDF-02** | Tìm kiếm & Zoom H2 | Bấm `H2`, tìm `SW-1` hoặc `H2-PC` | Vùng nhìn căn vào Khối H2, khoanh sáng và nhảy kết quả; `#loupeWrap` tự dịch xuống `top: 56px` khi mở thanh tìm kiếm |
| **DRAW-01** | Tâm ngắm + Kính lúp 3× | Chọn `rect`/`polygon`/`measure` trên `<= 900px` | Hiện `#crosshairOverlay` và `#loupeWrap`, kéo 1 ngón trượt nền, `←↑↓→` dịch `1 px`, `Chốt điểm` tạo đúng đỉnh |
| **DRAW-02** | Thùng sơn & Sửa đỉnh | Vẽ 1 vùng, đổi màu/kiểu tô bằng `bucket`, kéo đỉnh & bấm `+` giữa cạnh | Đổi đúng lớp/hatch, cập nhật diện tích `m²` trực tiếp, double-click xóa đỉnh (giữ tối thiểu 3 đỉnh) |
| **HIST-01** | Undo / Redo / Xóa | Chấm 2 điểm đa giác rồi bấm `↶`, hoàn tác xóa vùng, bấm `↷`, mở menu `🗑️` | `↶` lùi điểm trước rồi mới lùi lịch sử (tối đa 50 bước) |
| **SPEN-01** | Giả lập S Pen (Note 10+) | Đổi preset `auto` -> `spen` -> `touch_pc`; bắn `PointerEvent` `pointerType: 'pen'`, `pressure: 0.72`, `buttons: 32` | Ở `spen`, `touch` chỉ kéo/zoom; `pen` hiện Air View hover, đọc lực nhấn trên `#spenTestPad`, nhận nút thân bút (`ortho90`/`erase`/`undo`) |
| **SAVE-01** | Lưu 3 tầng & HZN1 | Tạo checkpoint, xuất `.horizon.json`, encode/decode `HZN1:`, reload trang | Vùng, nét viết, ghi chú tiếng Việt UTF-8 và PDF trong IndexedDB khôi phục nguyên vẹn |
| **NOTE-01** | Ghi chú màu & Zalo | Sửa hạng mục/tổ đội/cao độ/trạng thái `Chờ nghiệm thu`/tiến độ `%`, gọi `buildZaloSummary()` | Tổng `m²` khớp tổng vùng từng màu, tiếng Việt đúng UTF-8 |
| **SPLIT-01** | Tách lớp & xuất PNG | Mở tab `Tách`, đổi `splitPdfOpacity` (`0%`/`35%`/`100%`), đổi `Toàn mặt bằng` <-> `Cận cảnh Khối H2` | Đủ thẻ nền + từng lớp màu; xuất PNG kèm khung ghi chú khi bật checkbox; hatch đồng đều giữa preview `640 px` và ảnh `1800 px` |

## API kiểm thử tự động (`window.__HORIZON_DEBUG__`)

- `version` (`"2.0.0"`)
- `getState()`, `getMetrics()`, `getTransform()`
- `setTool(tool)`, `zoomFit()`, `zoomH2()`
- `importProjectObject(obj)`, `encodeBase64Utf8(str)`, `decodeBase64Utf8(code)`
- `buildZaloSummary()`, `setSpenSettings(patch)`
- `loadPdfArrayBuffer(arrayBuf, name)`, `resetAll()`

## Điểm lưu ý kỹ thuật cần rà trên thiết bị thật

- `renderVisibleHiResTile()` khi đổi `devicePixelRatio` hoặc pan/pinch liên tục trên iOS Safari thật.
- Ứng dụng dùng `window.prompt` (5 chỗ) và `window.confirm` (3 chỗ); một số WebView có thể chặn hộp thoại gốc — cân nhắc đổi sang modal nội bộ nếu gặp lỗi.
- `encodeBase64Utf8()` dùng `btoa()` trên chuỗi byte UTF-8; kiểm tra thêm hiệu năng/bộ nhớ nếu dự án có rất nhiều nét vẽ `ink`.
- Trên Android (Samsung Galaxy Note 10+), nên kiểm tra trực tiếp bằng Chrome hoặc Samsung Internet thay vì khung xem trong ứng dụng khác.
