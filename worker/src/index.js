/**
 * Proxy đẩy đơn từ app invoice sang NextX Open API Bán hàng.
 * Giữ khóa NextX ở phía server; app chỉ gọi proxy này kèm mã đẩy đơn (X-Push-Code).
 *   POST /orders              tạo đơn bán (chi nhánh do proxy chọn)
 *   GET  /orders/{externalId} xem trạng thái đơn
 *   GET  /branches            danh sách chi nhánh (để kiểm tra cấu hình)
 */
const NEXTX = "https://api.nextx.vn/api/v1/sales/open";
const TIMEOUT_MS = 25_000;
const BRANCH_TTL_MS = 10 * 60_000;
let branchCache = { id: "", at: 0 };

const json = (obj, status, cors) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function nextx(env, method, path, body) {
  return fetch(`${NEXTX}${path}`, {
    method,
    headers: { "X-Api-Key": env.NEXTX_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/** Chi nhánh nhận đơn: ưu tiên UUID ghim sẵn, nếu không thì tìm theo mã/tên (mặc định "main"). */
async function resolveBranchId(env) {
  if (env.NEXTX_BRANCH_ID) return { id: env.NEXTX_BRANCH_ID };
  if (branchCache.id && Date.now() - branchCache.at < BRANCH_TTL_MS) return { id: branchCache.id };
  const res = await nextx(env, "GET", "/branches");
  if (!res.ok) return { error: `BRANCH_LOOKUP_HTTP_${res.status}` };
  const list = await res.json();
  const want = String(env.NEXTX_BRANCH_NAME || "main").trim().toLowerCase();
  const hit = list.find((b) => String(b.code ?? "").toLowerCase() === want || String(b.name ?? "").toLowerCase() === want);
  if (!hit) return { error: "BRANCH_NOT_FOUND", available: list.map((b) => `${b.name} (${b.code ?? "-"})`) };
  branchCache = { id: hit.id, at: Date.now() };
  return { id: hit.id };
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const cors = allowed.includes(origin)
      ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Content-Type, X-Push-Code", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", Vary: "Origin" }
      : {};

    if (req.method === "OPTIONS") return new Response(null, { status: cors["Access-Control-Allow-Origin"] ? 204 : 403, headers: cors });
    if (!cors["Access-Control-Allow-Origin"]) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403, {});
    if (!env.NEXTX_API_KEY || !env.PUSH_CODE) return json({ error: "PROXY_NOT_CONFIGURED" }, 500, cors);
    if (!safeEqual(req.headers.get("X-Push-Code") || "", env.PUSH_CODE)) return json({ error: "PUSH_CODE_INVALID" }, 401, cors);

    const url = new URL(req.url);
    try {
      if (req.method === "GET" && url.pathname === "/branches") {
        const res = await nextx(env, "GET", "/branches");
        return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
      }

      const one = url.pathname.match(/^\/orders\/([^/]{1,100})$/);
      if (req.method === "GET" && one) {
        const res = await nextx(env, "GET", `/orders/${encodeURIComponent(decodeURIComponent(one[1]))}`);
        return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
      }

      if (req.method === "POST" && url.pathname === "/orders") {
        let body;
        try { body = await req.json(); } catch { return json({ error: "BAD_JSON" }, 400, cors); }
        if (!body || typeof body.externalOrderId !== "string" || !body.externalOrderId || !Array.isArray(body.items) || !body.items.length)
          return json({ error: "BAD_ORDER" }, 400, cors);
        const branch = await resolveBranchId(env);
        if (branch.error) return json({ error: branch.error, available: branch.available }, 502, cors);
        body.branchId = branch.id; // chi nhánh do proxy quyết định, bỏ qua giá trị client gửi
        const res = await nextx(env, "POST", "/orders", body);
        return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
      }

      return json({ error: "NOT_FOUND" }, 404, cors);
    } catch (e) {
      return json({ error: "UPSTREAM_FAILED", detail: String(e?.message || e) }, 502, cors);
    }
  },
};
