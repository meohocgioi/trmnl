/**
 * TRMNL × MangaDex — Cloudflare Worker
 *
 *   GET  /          → JSON cho TRMNL (Polling URL)
 *   GET  /preview   → xem thử khung 800×480 trên trình duyệt
 *   GET  /img?...   → proxy ảnh trang truyện (MangaDex không cho hotlink)
 *   GET  /setup     → trang cài đặt bot Telegram (dán token 1 lần)
 *   POST /tg        → webhook Telegram
 *
 * Cài đặt + trạng thái được lưu trong 1 Durable Object (miễn phí, tự tạo khi deploy).
 */
import { DurableObject } from "cloudflare:workers";
import { VERSION } from "./version.js";
import { mergeOptions, pickPages, publicResult, handleImage, pinChapter, isUuid, loadHistory, recordHistory, scanRecurring, debugChapter } from "./manga.js";
import { tg, handleUpdate, notifyNewVersion, COMMANDS } from "./telegram.js";
import { setupPage, previewPage } from "./pages.js";
import { buildClientScript, buildClientScriptAscii } from "./panels-client.js";
import { screenPage } from "./screen.js";
import { labPage } from "./lab.js";
import { AUTO_AUTHOR } from "./manga.js";

export class Store extends DurableObject {
  async getItem(key) {
    return (await this.ctx.storage.get(key)) ?? null;
  }
  async setItem(key, value) {
    await this.ctx.storage.put(key, value);
  }
  async deleteItem(key) {
    await this.ctx.storage.delete(key);
  }
}

function getStore(env) {
  return env.STORE.get(env.STORE.idFromName("main"));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const store = getStore(env);
    try {
      switch (url.pathname) {
        case "/":
        case "/pages":
          return await handleTrmnl(url, env, ctx, store);
        case "/img":
          return await handleImage(url, ctx);
        case "/preview": {
          if (!(await keyOk(url, store))) return html(previewPage({ ok: false, error: "Link thiếu mã khoá. Gõ /url cho bot để lấy link xem thử." }), 403);
          const w = url.searchParams.get("w"); // cur = đang hiện trên TRMNL · next = lần làm mới tới
          let d;
          if (w === "cur") {
            d = (await store.getItem("last_trmnl")) || { ok: false, error: "TRMNL chưa lấy dữ liệu lần nào." };
          } else if (w === "next") {
            d = (await store.getItem("pin_next")) || (await store.getItem("queued_next")) || { ok: false, error: "Chưa có cặp trang chuẩn bị sẵn — sẽ có sau lần TRMNL làm mới kế tiếp." };
          } else {
            const settings = await store.getItem("settings");
            try {
              d = await pickPages(mergeOptions(settings, url.searchParams), url.origin, store);
            } catch (e) {
              d = { ok: false, error: e.message };
            }
          }
          return html(previewPage(d, w));
        }
        case "/screen": {
          // Khung TRMNL dựng lại để máy chụp của bot chụp (w=cur đang hiện · w=next lần tới)
          if (!(await keyOk(url, store))) return new Response("forbidden", { status: 403 });
          const w = url.searchParams.get("w");
          const d = w === "next" ? (await store.getItem("pin_next")) || (await store.getItem("queued_next")) : await store.getItem("last_trmnl");
          const blk = ((await store.getItem("fp_block")) || []).map((b) => b.h).filter(Boolean).slice(-300);
          const b64 = btoa((blk.length ? "var __MDX_BLOCK = " + JSON.stringify(blk) + ";\n" : "") + buildClientScriptAscii());
          return html(screenPage(d || { ok: false, error: "Chưa có dữ liệu" }, b64));
        }
        case "/screen.png": {
          // Ảnh chụp màn TRMNL (giống nút trên bot) – để kiểm tra nhanh trên trình duyệt
          if (!(await keyOk(url, store))) return new Response("forbidden", { status: 403 });
          if (!env.BROWSER) return new Response("no browser binding", { status: 501 });
          const { shootScreen } = await import("./screen.js");
          const w = url.searchParams.get("w") === "next" ? "next" : "cur";
          const shot = await shootScreen(env.BROWSER, `${url.origin}/screen?key=${encodeURIComponent(url.searchParams.get("key") || "")}&w=${w}&t=${Date.now()}`);
          return new Response(shot.png, { headers: { "content-type": "image/png", "x-mdx-end": shot.end, "x-mdx-label": encodeURIComponent(shot.label), "cache-control": "no-store" } });
        }
        case "/dbg/shot": {
          // Tự kiểm tra máy chụp (giới hạn 1 lần/phút) – ảnh chỉ là trang truyện công khai đang hiện
          if (!env.BROWSER) return new Response("no browser binding", { status: 501 });
          const lastShot = (await store.getItem("dbg_shot_at")) || 0;
          if (Date.now() - lastShot < 60e3) return new Response("rate limited", { status: 429 });
          await store.setItem("dbg_shot_at", Date.now());
          const cfg = (await store.getItem("config")) || {};
          const { shootScreen } = await import("./screen.js");
          const t0 = Date.now();
          const shot = await shootScreen(env.BROWSER, `${url.origin}/screen?key=${encodeURIComponent(cfg.accessKey || "")}&w=${url.searchParams.get("w") === "next" ? "next" : "cur"}&t=${t0}`);
          return new Response(shot.png, { headers: { "content-type": "image/png", "x-mdx-end": shot.end, "x-mdx-label": encodeURIComponent(shot.label), "x-mdx-ms": String(Date.now() - t0), "cache-control": "no-store" } });
        }
        case "/setup":
          return await handleSetup(request, url, env, store);
        case "/dbg/chapter": {
          // Gỡ lỗi cắt ô: /dbg/chapter?m=<mangaId>&v=<tập>&c=<số chương> → link ảnh các trang
          const m = url.searchParams.get("m") || "";
          if (!isUuid(m)) return json({ ok: false, error: "m?" }, 400);
          return json(await debugChapter(m, url.searchParams.get("v") || "", url.searchParams.get("c") || "", url.searchParams.get("lang") || "en", url.origin));
        }
        case "/dbg/beacon": {
          // Màn TRMNL báo từng bước vẽ (không chứa dữ liệu riêng tư)
          const list = (await store.getItem("beacons")) || [];
          const q = Object.fromEntries(url.searchParams);
          list.push({ at: new Date().toISOString(), ua: (request.headers.get("user-agent") || "").slice(0, 80), ...q });
          await store.setItem("beacons", list.slice(-40));
          return new Response("", { status: 204, headers: { "Access-Control-Allow-Origin": "*" } });
        }
        case "/dbg/beacons":
          return json(((await store.getItem("beacons")) || []).slice().reverse());
        case "/dbg/fp": {
          // Gỡ lỗi chặn trang credit: số trang đã học / đã chặn (không chứa dữ liệu riêng tư)
          const [seen, block, last] = await Promise.all([store.getItem("fp_seen"), store.getItem("fp_block"), store.getItem("last_trmnl")]);
          const scans = [];
          return json({
            seen: (seen || []).length,
            seen_sample: (seen || []).slice(-30).map((e) => ({ c: e.c.slice(0, 8), n: e.n, h: e.h.slice(0, 16) })),
            block: (block || []).map((b) => ({ why: b.why, label: b.label, h: b.h })),
            last: last && { title: last.manga_title, ch: last.chapter_label, p: [last.page_first, last.page_second], fps: last.page_fps, files: [last.tg_first_image, last.tg_second_image].map((u) => (u || "").split("f=")[1]) },
          });
        }
        case "/lab":
        case "/lab/pick":
        case "/lab/vote":
          return await handleLab(request, url, env, store);
        case "/tg":
          return await handleWebhook(request, url, env, ctx, store);
        case "/panels.js":
          return new Response(buildClientScript(), {
            headers: {
              "Content-Type": "application/javascript; charset=utf-8",
              "Cache-Control": "public, max-age=300",
              "Access-Control-Allow-Origin": "*",
            },
          });
        case "/pin": {
          // Ghim 1 chương/trang cho lần làm mới TRMNL tới (cần mã khoá): /pin?key=…&ch=<chapterId>&p=<index trang đầu, từ 0>
          const cfg = (await store.getItem("config")) || {};
          if (!cfg.accessKey || url.searchParams.get("key") !== cfg.accessKey) return json({ ok: false, error: "forbidden" }, 403);
          const ch = url.searchParams.get("ch") || "";
          const idx = Number.parseInt(url.searchParams.get("p") || "0", 10);
          if (!isUuid(ch) || !(idx >= 0)) return json({ ok: false, error: "ch/p không hợp lệ" }, 400);
          const settings = await store.getItem("settings");
          const r = await pinChapter(ch, idx, mergeOptions(settings, url.searchParams), url.origin);
          await store.setItem("pin_next", r);
          return json({ ok: true, pinned: `${r.manga_title} · ${r.chapter_label} · p.${r.page_first}–${r.page_second}`, view: r.view });
        }
        case "/notify": {
          // Gọi ngay sau khi deploy để bot nhắn change log liền (cần mã khoá)
          const cfg = (await store.getItem("config")) || {};
          if (!cfg.accessKey || url.searchParams.get("key") !== cfg.accessKey) return json({ ok: false, error: "forbidden" }, 403);
          const token = await botToken(env, store);
          const before = cfg.notifiedVersion || "";
          await notifyNewVersion(store, token);
          return json({ ok: true, version: VERSION, notified: before !== VERSION });
        }
        case "/version":
          return json({ version: VERSION });
        case "/favicon.ico":
          return new Response(null, { status: 204 });
        default:
          return new Response("Not found", { status: 404 });
      }
    } catch (err) {
      const message = (err && err.message) || String(err);
      if (url.pathname === "/img") return new Response(message, { status: 502 });
      return json({ ok: false, error: message });
    }
  },

  // Chạy định kỳ (xem wrangler.jsonc): báo change log sau khi có bản mới
  async scheduled(event, env, ctx) {
    const store = getStore(env);
    const token = await botToken(env, store);
    ctx.waitUntil(notifyNewVersion(store, token).catch(() => {}));
  },
};

/* ------------------------------------------------------------------ */

async function handleTrmnl(url, env, ctx, store) {
  if (!(await keyOk(url, store))) {
    return json({ ok: false, error: "Thiếu hoặc sai mã khoá. Gõ /url cho bot để lấy link mới dán vào TRMNL." }, 403);
  }
  ctx.waitUntil(botToken(env, store).then((t) => notifyNewVersion(store, t)).catch(() => {}));
  const [settings, pinned, history] = await Promise.all([store.getItem("settings"), store.getItem("pin_next"), loadHistory(store)]);
  let result;
  if (pinned && pinned.ok && !url.searchParams.has("nopin")) {
    result = { ...pinned, pinned: true, generated_at: new Date().toISOString() };
    await store.deleteItem("pin_next");
  } else {
    const o = mergeOptions(settings, url.searchParams);
    const sig = optsSig(o);
    const queued = url.searchParams.has("nopin") ? null : await store.getItem("queued_next");
    if (queued && queued.ok && queued.sig === sig && Date.now() - Date.parse(queued.generated_at) < 12 * 3600e3) {
      // Đã chuẩn bị sẵn ở lượt trước → trả lời TRMNL ngay (không phải chờ MangaDex)
      result = { ...queued, generated_at: new Date().toISOString() };
      delete result.sig;
      await store.deleteItem("queued_next");
    } else {
      try {
        result = await pickPages(o, url.origin, store, history.avoid, history.hist);
      } catch (e) {
        return json({ ok: false, error: e.message });
      }
    }
  }
  await recordHistory(store, history, result); // ghi nhớ 7 ngày; nếu lặp cặp cũ → đổi sang ô khác
  await store.setItem("last_trmnl", result);
  await store.setItem("last_poll_at", Date.now());
  // Chạy nền (TRMNL không phải chờ): 1) quét trước trang credit của bộ đang hiện (1 lần/tuần/bộ)
  // 2) chuẩn bị sẵn cặp trang cho lần làm mới TIẾP THEO → lần sau trả lời ngay
  const o2 = mergeOptions(settings, url.searchParams);
  ctx.waitUntil(
    (async () => {
      if (result && result.ok && result.manga_id) await scanRecurring(result.manga_id, result.manga_title, o2, store).catch(() => {});
      if (!url.searchParams.has("nopin")) await prepareNext(o2, optsSig(o2), url.origin, store).catch(() => {});
    })()
  );
  // Tạm thời: kèm kết quả /lab mới nhất (trong 3 giờ) để Claude đọc qua TRMNL và tinh chỉnh thuật toán
  const out = publicResult(result);
  // Kèm danh sách trang đã chặn vào script → màn TRMNL tự bỏ trang credit nếu lỡ lọt vào
  if (out && out.panels_js_b64) {
    const blk = ((await store.getItem("fp_block")) || []).map((b) => b.h).filter(Boolean).slice(-300);
    if (blk.length) out.panels_js_b64 = btoa("var __MDX_BLOCK = " + JSON.stringify(blk) + ";\n" + buildClientScriptAscii());
  }
  const lv = (await store.getItem("lab_votes")) || [];
  const last = lv[lv.length - 1];
  if (last && Date.now() - Date.parse(last.at) < 3 * 3600e3) out.lab_last = { at: last.at, code: last.code, info: last.info || {} };
  return json(out);
}

async function handleWebhook(request, url, env, ctx, store) {
  if (request.method !== "POST") return new Response("OK");
  const config = (await store.getItem("config")) || {};
  const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!config.webhookSecret || secret !== config.webhookSecret) return new Response("Forbidden", { status: 403 });
  const token = await botToken(env, store);
  await ensureAccessKey(store);
  const update = await request.json().catch(() => null);
  if (!update || !token) return new Response("OK");
  // Trả lời Telegram ngay, xử lý phía sau (lấy ảnh từ MangaDex có thể mất vài giây)
  ctx.waitUntil(
    (async () => {
      await notifyNewVersion(store, token).catch(() => {});
      await handleUpdate(update, { store, origin: url.origin, token, ctx, browser: env.BROWSER }).catch((e) => console.log("update error", e));
    })()
  );
  return new Response("OK");
}

async function handleSetup(request, url, env, store) {
  const config = (await store.getItem("config")) || {};
  let message = "";
  let error = "";

  if (request.method === "POST") {
    const form = await request.formData();
    const action = form.get("action") || "";
    const submitted = String(form.get("token") || "").trim();
    if (!action && submitted) {
      if (config.botToken || env.BOT_TOKEN) {
        error = "Bot đã có token rồi. Muốn đổi bot, hãy nhờ người hỗ trợ.";
      } else if (!/^\d{5,}:[\w-]{30,}$/.test(submitted)) {
        error = "Token không đúng định dạng. Copy lại nguyên văn từ BotFather nhé.";
      } else {
        try {
          await tg(submitted, "getMe");
          config.botToken = submitted;
          await store.setItem("config", config);
          message = "✅ Đã lưu token.";
        } catch (e) {
          error = "Telegram báo token sai hoặc đã bị thu hồi.";
        }
      }
    }
    const token = await botToken(env, store);
    if (token && !error) {
      try {
        await registerWebhook(token, url.origin, store);
        message = (message ? message + " " : "") + "✅ Đã nối bot với Worker.";
      } catch (e) {
        error = e.message;
      }
    }
  }

  const fresh = (await store.getItem("config")) || {};
  const token = await botToken(env, store);
  let bot = null;
  let webhook = null;
  if (token) {
    bot = await tg(token, "getMe").catch(() => null);
    webhook = await tg(token, "getWebhookInfo").catch(() => null);
  }
  return html(setupPage({ origin: url.origin, config: { ...fresh, botToken: token }, bot, webhook, message, error }));
}

async function registerWebhook(token, origin, store) {
  const config = (await store.getItem("config")) || {};
  const secret = randomHex(24);
  await tg(token, "setWebhook", {
    url: `${origin}/tg`,
    secret_token: secret,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  config.webhookSecret = secret;
  config.origin = origin;
  await store.setItem("config", config);
  await ensureAccessKey(store);
  await tg(token, "setMyCommands", {
    commands: COMMANDS.map(([command, description]) => ({ command, description })),
  }).catch(() => {});
}

// Mã khoá riêng: sau khi cài bot, link TRMNL & /preview phải có ?key=… (lấy bằng lệnh /url)
async function ensureAccessKey(store) {
  const config = (await store.getItem("config")) || {};
  if (config.accessKey) return config.accessKey;
  config.accessKey = randomHex(12);
  await store.setItem("config", config);
  return config.accessKey;
}

// Trang so sánh cách chọn ô (cần mã khoá)
async function handleLab(request, url, env, store) {
  const config = (await store.getItem("config")) || {};
  if (!config.accessKey || url.searchParams.get("key") !== config.accessKey) {
    return url.pathname === "/lab" ? html("<p>Link thiếu mã khoá. Gõ /lab cho bot để lấy link.</p>", 403) : json({ ok: false, error: "forbidden" }, 403);
  }
  if (url.pathname === "/lab") return html(labPage(config.accessKey, 10));
  if (url.pathname === "/lab/pick") {
    const i = Number.parseInt(url.searchParams.get("i") || "0", 10) || 0;
    const settings = (await store.getItem("settings")) || {};
    let s = settings;
    // 6 ví dụ đầu: nguồn đang chọn · 4 ví dụ cuối: Junji Ito (nếu nguồn đang chọn chưa phải Junji Ito)
    const isIto = !settings.mangaId && !settings.authorId && (settings.author || AUTO_AUTHOR) === AUTO_AUTHOR;
    if (i >= 6 && !isIto) {
      s = { ...settings, author: AUTO_AUTHOR };
      for (const k of ["mangaId", "mangaTitle", "mangaLang", "authorId"]) delete s[k];
    }
    try {
      const r = await pickPages(mergeOptions(s), url.origin, store);
      const { panels_js_b64, ...rest } = publicResult(r);
      return json(rest);
    } catch (e) {
      return json({ ok: false, error: e.message });
    }
  }
  // /lab/vote
  if (request.method !== "POST") return json({ ok: false, error: "POST" }, 405);
  const body = await request.json().catch(() => ({}));
  const entry = { at: new Date().toISOString(), code: String(body.code || "").slice(0, 400), note: String(body.note || "").slice(0, 500), votes: body.votes || {}, info: body.info || {} };
  const all = (await store.getItem("lab_votes")) || [];
  all.push(entry);
  await store.setItem("lab_votes", all.slice(-20));
  const token = await botToken(env, store);
  if (token && config.ownerId) {
    const esc = (t) => t.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
    await tg(token, "sendMessage", {
      chat_id: config.ownerId,
      parse_mode: "HTML",
      text: `🧪 <b>Kết quả chọn ô truyện</b>\n\n<code>LAB ${esc(entry.code || "(trống)")}${entry.note ? " | " + esc(entry.note) : ""}</code>\n\n<i>Chạm để copy rồi dán cho Claude.</i>`,
    }).catch(() => {});
  }
  return json({ ok: true });
}

// Chữ ký các tuỳ chọn ảnh hưởng tới việc chọn trang → đổi cài đặt thì bỏ cặp đã chuẩn bị
function optsSig(o) {
  return JSON.stringify([o.mangaId, o.authorId, o.author, o.lang, o.view, o.ratings, o.dir, o.quality, o.longStrip]);
}

async function prepareNext(o, sig, origin, store) {
  const history = await loadHistory(store);
  const r = await pickPages(o, origin, store, history.avoid, history.hist, Date.now() + 12000);
  if (r && r.ok) await store.setItem("queued_next", { ...r, sig });
}

async function keyOk(url, store) {
  const config = (await store.getItem("config")) || {};
  return !config.accessKey || url.searchParams.get("key") === config.accessKey;
}

function randomHex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function botToken(env, store) {
  if (env.BOT_TOKEN) return env.BOT_TOKEN;
  const config = (await store.getItem("config")) || {};
  return config.botToken || "";
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
