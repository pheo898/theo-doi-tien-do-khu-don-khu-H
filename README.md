# Horizon PDF Vector — Đa Lớp & S Pen (Bản tách 3 file)

Bản tách mã nguồn từ `horizon-pdf-vector-spen_2.html` (bản đã vá `DOMMatrix` hatch khi xuất PNG, dọn `renderVisibleHiResTile()`, dịch kính lúp `#loupeWrap` khi mở tìm kiếm và sửa `dragleave`).

## Cấu trúc thư mục

- `index.html` — khung HTML5 giao diện, liên kết `./styles.css` và `./app.js` (không dùng ES module nên mở được cả trực tiếp lẫn qua HTTP).
- `styles.css` — toàn bộ CSS thuần phẳng, tương thích iOS Safari, Chrome, Samsung Internet và WebView.
- `app.js` — toàn bộ logic PDF.js Vector, dựng tile HiDPI, công cụ vẽ & tô màu, S Pen (Galaxy Note 10+), lưu 3 tầng, ghi chú màu, tách lớp xuất PNG và hook kiểm thử `window.__HORIZON_DEBUG__`.
- `horizon_sample_project.json` — dữ liệu mẫu (`schemaVersion: 2`) để kiểm thử nhập/xuất, tính diện tích và nhãn.
- `TEST_CHECKLIST.md` — ma trận kiểm thử `REG-01` → `SPLIT-01` và lưu ý kỹ thuật cho agent kiểm thử.

> Lưu ý: Gói này không kèm file PDF gốc `20112026.Đào đất - Horizon.pdf` để giữ gói nhẹ và an toàn khi đẩy lên GitHub. Đặt file PDF cùng thư mục ngoài máy khi cần chạy kiểm thử PDF thực tế.

## Cách chạy nhanh

### 1. Chạy qua HTTP server cục bộ (khuyên dùng)
```bash
python3 -m http.server 8080
```
Mở `http://localhost:8080` (hoặc truy cập qua IP LAN từ điện thoại để test cảm ứng / S Pen).

### 2. Mở trực tiếp hoặc đưa lên GitHub Pages
- Giữ `index.html`, `styles.css`, `app.js` nằm cùng một thư mục.
- Nếu đưa lên GitHub Pages, giữ cố định URL/tên file để trình duyệt giữ lại dữ liệu `localStorage` và `IndexedDB` giữa các lần mở.
- Khi cần đọc PDF vector, thiết bị cần kết nối mạng lần đầu để tải PDF.js `3.11.174` từ CDN (`cdnjs` -> dự phòng `jsdelivr`).

## Khóa lưu trữ & Chuẩn tọa độ

- Hệ tọa độ thế giới: point PDF ở `scale = 1.0` (độc lập với zoom và `devicePixelRatio`).
- Tỉ lệ mặc định Horizon: `DEFAULT_MM_PER_PT = 94.6334` (kiểm chứng chéo từ `X1-1..X1-22`, `Y1-17..Y1-1`, `Y14..Y1`).
- Khung tham chiếu Khối H2 mặc định: `{ x: 400, y: 1210, w: 1280, h: 990 }`.
- `localStorage["horizon_v2_state"]`: trạng thái chính.
- `localStorage["horizon_v2_checkpoints"]`: tối đa 15 mốc lưu nhanh.
- `IndexedDB`: database `horizon_pdf_db_v2`, store `pdfs`, key `"current_pdf"`.
- Dự phòng di động: xuất/nhập `.horizon.json` và mã Base64 UTF-8 tiền tố `HZN1:`.

## Quy tắc chống hồi quy khi sửa ở chat khác / Codex / Claude Code

1. Giữ CSS thuần phẳng: không dùng Tailwind, không dùng `@layer`, không nạp stylesheet CDN ngoài; mọi modal/overlay phải mặc định `display: none`.
2. Mặc định công cụ `pan` khi mới mở; giữ thanh công cụ 2 tầng nằm gọn trong `100dvh` + `env(safe-area-inset-bottom)`.
3. Mặc định `labelMode: "off"` để nhãn không đè lên ô vẽ; thông tin vùng hiển thị ở `#selectionBar` đáy màn hình.
4. Giữ nguyên `<link rel="stylesheet" href="./styles.css">` và `<script src="./app.js"></script>` cùng các khóa `localStorage`/`IndexedDB` để không mất dữ liệu cũ.
5. Nếu xuất bản lại dữ liệu đang vẽ dở trước khi nâng cấp URL, hãy bấm **Lưu -> Xuất .horizon.json** hoặc tạo mã `HZN1:`.

## Prompt mẫu để dùng khi sang chat mới hoặc giao cho agent khác

```text
Tôi đính kèm dự án web Horizon PDF Vector gồm 3 file `index.html`, `styles.css`, `app.js` (cùng `horizon_sample_project.json` và `TEST_CHECKLIST.md`).
Hãy giữ nguyên kiến trúc PDF.js 3.11.174 (2 CDN dự phòng), hệ tọa độ point PDF scale=1.0 (`DEFAULT_MM_PER_PT = 94.6334`), khóa lưu trữ `horizon_v2_state` / `horizon_v2_checkpoints` / `horizon_pdf_db_v2`, và `window.__HORIZON_DEBUG__`.
Bắt buộc tuân thủ 3 quy tắc chống hồi quy: CSS thuần phẳng (mọi modal/overlay mặc định `display: none`), mặc định công cụ `pan` trong khung `100dvh`, và mặc định `labelMode: "off"`.
Hãy chỉ sửa đúng file/khối liên quan (hoặc đưa patch rõ ràng) cho yêu cầu sau:
[Viết yêu cầu sửa tại đây]
```
