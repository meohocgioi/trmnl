/* 🖼 Chụp màn hình TRMNL ngay trên Cloudflare (Browser Rendering) → gửi ảnh vào bot.
   /screen dựng lại đúng khung TRMNL (CSS framework của TRMNL, 800×480, markup như full.liquid)
   và chạy đúng script chọn ô với cùng seed → ảnh giống màn hình thật. */

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const trunc = (s, n) => (String(s || "").length > n ? String(s).slice(0, n - 3) + "..." : String(s || ""));

export function screenPage(d, scriptB64) {
  const inner = d && d.ok
    ? (() => {
        const lo = d.first_on_left ? 1 : 2;
        const ro = d.first_on_left ? 2 : 1;
        return `<div id="mdx-root" class="layout layout--row" data-nobeacon="1" data-view="${esc(d.view || "pages")}" data-seed="${esc(d.panel_seed)}" data-dir="${esc(d.direction)}" style="width: 100%; gap: 8px; align-items: stretch;">
  <div style="flex: 1 1 0; min-width: 0; height: 100%; display: flex; align-items: center; justify-content: center;">
    <img crossorigin="anonymous" data-order="${lo}" class="image image--contain image-dither" style="width: 100%; height: 100%;" src="${esc(d.left_image)}">
  </div>
  <div style="flex: 1 1 0; min-width: 0; height: 100%; display: flex; align-items: center; justify-content: center;">
    <img crossorigin="anonymous" data-order="${ro}" class="image image--contain image-dither" style="width: 100%; height: 100%;" src="${esc(d.right_image)}">
  </div>
</div>
<div class="title_bar">
  <span class="title">${esc(trunc(d.manga_title, 42))}</span>
  <span class="instance"><span id="mdx-panels"></span>${esc(d.chapter_label)} · p.${d.page_first}–${d.page_second}/${d.pages_total} · ${esc(trunc(d.credit, 32))}</span>
</div>
${d.view !== "pages" && scriptB64 ? `<script>(function(){var s=document.createElement("script");s.text=atob("${scriptB64}");document.body.appendChild(s);})();</script>` : `<script>window.__mdxEnd="pages"</script>`}`;
      })()
    : `<div class="layout layout--col layout--center"><span class="title">MangaDex</span><span class="description">${esc((d && d.error) || "Chưa có dữ liệu")}</span></div>
<div class="title_bar"><span class="title">Manga Pages</span></div><script>window.__mdxEnd="error"</script>`;
  return `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://usetrmnl.com/css/latest/plugins.css">
<script src="https://usetrmnl.com/js/latest/plugins.js"></script>
<style>html,body{margin:0;width:800px;height:480px;overflow:hidden;background:#fff}body{filter:grayscale(1)}</style>
</head><body class="environment trmnl"><div class="screen"><div class="view view--full">
${inner}
</div></div></body></html>`;
}

/** Mở /screen trong trình duyệt của Cloudflare, chờ script vẽ xong, chụp PNG 800×480. */
export async function shootScreen(browserBinding, url) {
  const { default: puppeteer } = await import("@cloudflare/puppeteer");
  const browser = await puppeteer.launch(browserBinding);
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 800, height: 480, deviceScaleFactor: 1 });
    await page.goto(url, { waitUntil: "networkidle0", timeout: 25000 }).catch(() => {});
    const end = await page
      .waitForFunction(() => window.__mdxEnd, { timeout: 15000 })
      .then((h) => h.jsonValue())
      .catch(() => "timeout");
    const label = await page.evaluate(() => (document.getElementById("mdx-panels") || {}).textContent || "").catch(() => "");
    const png = await page.screenshot({ type: "png", clip: { x: 0, y: 0, width: 800, height: 480 } });
    return { png, end: String(end), label: String(label).replace(/\s*·\s*$/, "") };
  } finally {
    await browser.close().catch(() => {});
  }
}
