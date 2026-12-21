/**
 * Proxy đẩy đơn từ app invoice sang NextX Open API Bán hàng.
 * Giữ khóa NextX và mã đẩy ở phía server; app không cần biết các bí mật này.
 *   POST /orders              tạo đơn bán (chi nhánh do proxy chọn)
 *   GET  /orders/{externalId} xem trạng thái đơn
 *   GET  /branches            danh sách chi nhánh (để kiểm tra cấu hình)
 */
const NEXTX_ROOT = "https://api.nextx.vn/api/v1";
const NEXTX = `${NEXTX_ROOT}/sales/open`;
const NEXTX_DMS = `${NEXTX_ROOT}/dms`;
const TIMEOUT_MS = 25_000;
const BRANCH_TTL_MS = 10 * 60_000;
const EMPLOYEE_TTL_MS = 10 * 60_000;
const CALL_AGENT_TTL_MS = 10 * 60_000;
const CONTACT_TTL_MS = 10 * 60_000;
let branchCache = { id: "", at: 0 };
const employeeCache = new Map();
const callAgentCache = new Map();
const contactCache = new Map();

const json = (obj, status, cors) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });

const PRICE_MODE_HEADER = "X-NextX-Price-Mode";

function textResponse(text, status, cors, extraHeaders = {}) {
  return new Response(text, {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors, ...extraHeaders },
  });
}

async function forwardUpstream(res, cors, extraHeaders = {}) {
  return textResponse(await res.text(), res.status, cors, extraHeaders);
}

function hasExplicitPrices(body) {
  return body.items.some((item) => item && item.unitPrice !== undefined && item.unitPrice !== null);
}

function hasFreeItems(body) {
  return body.items.some((item) => Number(item?.unitPrice) === 0);
}

function isPriceOverrideForbidden(status, problem) {
  if (status < 400) return false;
  return JSON.stringify(problem || {}).toUpperCase().includes("PRICE_OVERRIDE_FORBIDDEN");
}

function withoutPrices(body) {
  return {
    ...body,
    items: body.items.map(({ unitPrice, ...item }) => item),
  };
}

// UpdateOpenApiOrderRequest không nhận customer/externalOrderId/assignedTo;
// giữ allowlist để các trường nội bộ của invoice không bị gửi nhầm sang NextX.
function openOrderUpdateBody(body) {
  const allowed = [
    "items",
    "discountAmount",
    "shippingFee",
    "shippingDiscount",
    "codAmount",
    "notes",
    "deliveryName",
    "deliveryPhone",
    "deliveryAddressLine",
    "deliveryProvince",
    "deliveryWard",
    "deliveryProvinceCode",
    "deliveryWardCode",
    "customFields",
    "source",
  ];
  return Object.fromEntries(allowed.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
}

// Một số dữ liệu cũ có thể đã bị decode UTF-8 thành Windows-1252 trước khi
// tới proxy (ví dụ "Nguyá»…n"). Chỉ sửa khi điểm mojibake giảm, tránh đụng
// vào tiếng Việt hợp lệ hoặc các mã SKU/ID.
const CP1252_BYTES = {
  "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85, "†": 0x86, "‡": 0x87,
  "ˆ": 0x88, "‰": 0x89, "Š": 0x8a, "‹": 0x8b, "Œ": 0x8c, "Ž": 0x8e,
  "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97,
  "˜": 0x98, "™": 0x99, "š": 0x9a, "›": 0x9b, "œ": 0x9c, "ž": 0x9e, "Ÿ": 0x9f,
};

function mojibakeScore(value) {
  return (String(value).match(/(?:Ã.|Â.|Ä.|Å.|Ð.|Ñ.|â.|[\u00a0-\u00bf]{2}|�)/g) || []).length;
}

function repairUtf8Text(value) {
  const clean = String(value ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r\n?/g, "\n");
  if (mojibakeScore(clean) === 0) return clean;

  const bytes = [];
  for (const char of clean) {
    const code = char.codePointAt(0);
    if (code <= 0xff) bytes.push(code);
    else if (Object.prototype.hasOwnProperty.call(CP1252_BYTES, char)) bytes.push(CP1252_BYTES[char]);
    else return clean;
  }
  try {
    const repaired = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes)).normalize("NFC");
    return mojibakeScore(repaired) < mojibakeScore(clean) ? repaired : clean;
  } catch {
    return clean;
  }
}

function normalizePhone(value) {
  const raw = repairUtf8Text(value).trim();
  const compact = raw.replace(/[^0-9+]/g, "");
  if (/^\+84\d{9,10}$/.test(compact)) return `0${compact.slice(3)}`;
  if (/^84\d{9,10}$/.test(compact)) return `0${compact.slice(2)}`;
  return compact || raw;
}

function normalizeOrderText(body) {
  const result = structuredClone(body);
  if (result.customer?.phone != null) result.customer.phone = normalizePhone(result.customer.phone);
  if (result.deliveryPhone != null) result.deliveryPhone = normalizePhone(result.deliveryPhone);
  const textFields = ["fullName", "email"];
  for (const key of textFields) {
    if (result.customer && result.customer[key] != null) result.customer[key] = repairUtf8Text(result.customer[key]);
  }
  for (const key of ["notes", "deliveryName", "deliveryAddressLine", "deliveryProvince", "deliveryWard"]) {
    if (result[key] != null) result[key] = repairUtf8Text(result[key]);
  }
  if (Array.isArray(result.items)) {
    for (const item of result.items) {
      if (item?.note != null) item.note = repairUtf8Text(item.note);
      if (item?.unitCode != null) item.unitCode = repairUtf8Text(item.unitCode);
    }
  }
  if (result.assignedTo != null) result.assignedTo = repairUtf8Text(result.assignedTo).trim().toUpperCase();
  return result;
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function nextxRequest(env, base, method, path, body) {
  return fetch(`${base}${path}`, {
    method,
    headers: { "X-Api-Key": env.NEXTX_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function nextx(env, method, path, body) {
  return nextxRequest(env, NEXTX, method, path, body);
}

async function nextxDms(env, method, path, body) {
  return nextxRequest(env, NEXTX_DMS, method, path, body);
}

async function nextxRoot(env, method, path, body) {
  return nextxRequest(env, NEXTX_ROOT, method, path, body);
}

async function readJsonResponse(res) {
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { text, data };
}

function normalizeContactName(value) {
  return repairUtf8Text(value).replace(/\s+/g, " ").trim().toLocaleLowerCase("vi-VN");
}

function contactItems(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.data?.items)) return data.data.items;
  return [];
}

function contactFromResponse(data) {
  if (data?.id) return data;
  if (data?.contact?.id) return data.contact;
  if (data?.data?.id) return data.data;
  return null;
}

function contactResult(contact, customer, created = false) {
  const wantedName = normalizeContactName(customer.fullName);
  const actualName = normalizeContactName(contact.fullName);
  const nameMatches = !wantedName || !actualName || wantedName === actualName;
  return {
    crmContactId: contact.id,
    crmContactName: contact.fullName || "",
    crmContactPhone: contact.phone || "",
    crmContactMatch: nameMatches ? "PHONE_AND_NAME" : "PHONE_NAME_MISMATCH",
    crmContactCreated: created,
    ...(nameMatches ? {} : {
      crmContactWarning: `SĐT đã có contact CRM nhưng tên khác: ${contact.fullName || "(không có tên)"}. Đơn dùng contact hiện hữu, không ghi đè CRM.`,
    }),
  };
}

function contactAddressFields(deliveryAddress, addressMeta = {}) {
  const fields = {};
  if (deliveryAddress) fields.address = repairUtf8Text(deliveryAddress).slice(0, 500);
  if (addressMeta.deliveryProvince) fields.city = repairUtf8Text(addressMeta.deliveryProvince).slice(0, 200);
  if (addressMeta.deliveryWard) fields.ward = repairUtf8Text(addressMeta.deliveryWard).slice(0, 200);
  if (addressMeta.deliveryProvinceCode) fields.provinceCode = String(addressMeta.deliveryProvinceCode).trim();
  if (addressMeta.deliveryWardCode) fields.wardCode = String(addressMeta.deliveryWardCode).trim();
  return fields;
}

async function updateContactAddress(env, contact, fields) {
  if (!contact?.id || !Object.keys(fields).length) return { updated: false };
  const res = await nextxRoot(env, "PUT", `/crm/contacts/${encodeURIComponent(contact.id)}`, fields);
  const result = await readJsonResponse(res);
  if (!res.ok) return { updated: false, error: `CRM_CONTACT_ADDRESS_HTTP_${res.status}`, detail: result.data?.title || result.data?.detail || result.text.slice(0, 300) };
  const updated = contactFromResponse(result.data) || result.data;
  return { updated: true, contact: updated?.id ? updated : contact };
}

async function lookupContactByPhone(env, customer) {
  const phone = normalizePhone(customer?.phone);
  const query = new URLSearchParams({ q: phone, pageNumber: "1", pageSize: "100" });
  const res = await nextxRoot(env, "GET", `/crm/contacts?${query.toString()}`);
  const { text, data } = await readJsonResponse(res);
  if (!res.ok) {
    return { error: `CRM_CONTACT_LOOKUP_HTTP_${res.status}`, detail: data?.title || data?.detail || text.slice(0, 300) };
  }

  const matches = contactItems(data).filter((contact) => {
    const phones = [contact?.phone, contact?.phone2, contact?.phone3]
      .map(normalizePhone)
      .filter(Boolean);
    return phones.includes(phone);
  });
  if (matches.length > 1) {
    return { error: "CRM_CONTACT_PHONE_AMBIGUOUS", detail: `Có ${matches.length} contact CRM cùng SĐT ${phone}` };
  }
  return { contact: matches[0] || null };
}

async function syncCustomerContact(env, customer, deliveryAddress, addressMeta = {}) {
  const fullName = repairUtf8Text(customer?.fullName || "Khách lẻ").trim() || "Khách lẻ";
  const phone = normalizePhone(customer?.phone);
  if (!phone) return { error: "CRM_CONTACT_PHONE_REQUIRED", detail: "Đơn phải có SĐT để tra/tạo contact CRM" };

  const customerData = {
    fullName,
    phone,
    email: repairUtf8Text(customer?.email || "").trim(),
  };
  const addressFields = contactAddressFields(deliveryAddress, addressMeta);
  const cacheKey = phone;
  const cached = contactCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CONTACT_TTL_MS) {
    let contact = cached.contact;
    let addressUpdated = false;
    if (Object.keys(addressFields).length) {
      const updated = await updateContactAddress(env, contact, addressFields);
      if (updated.updated) {
        contact = updated.contact;
        addressUpdated = true;
        contactCache.set(cacheKey, { at: Date.now(), contact, created: false });
      }
    }
    return { info: { ...contactResult(contact, customerData, cached.created), crmContactAddressUpdated: addressUpdated } };
  }

  let found = await lookupContactByPhone(env, customerData);
  if (found.error) return found;
  if (found.contact) {
    const updated = await updateContactAddress(env, found.contact, addressFields);
    const contact = updated.updated ? updated.contact : found.contact;
    const info = { ...contactResult(contact, customerData), crmContactAddressUpdated: updated.updated };
    contactCache.set(cacheKey, { at: Date.now(), contact, created: false });
    return { info };
  }

  const createBody = {
    contactType: "INDIVIDUAL",
    fullName: customerData.fullName,
    phone: customerData.phone,
  };
  if (customerData.email) createBody.email = customerData.email;
  Object.assign(createBody, addressFields);

  const createRes = await nextxRoot(env, "POST", "/crm/contacts", createBody);
  const createResponse = await readJsonResponse(createRes);
  if (createRes.ok) {
    const contact = contactFromResponse(createResponse.data);
    if (!contact?.id) return { error: "CRM_CONTACT_CREATE_INVALID_RESPONSE", detail: createResponse.text.slice(0, 300) };
    const info = contactResult(contact, customerData, true);
    contactCache.set(cacheKey, { at: Date.now(), contact, created: true });
    return { info };
  }

  // Hai request chạy đồng thời có thể cùng thấy chưa có contact. Với 409, tra lại
  // trước khi báo lỗi để không tạo trùng và vẫn dùng contact vừa được tạo.
  if (createRes.status === 409) {
    found = await lookupContactByPhone(env, customerData);
    if (!found.error && found.contact) {
      const info = contactResult(found.contact, customerData);
      contactCache.set(cacheKey, { at: Date.now(), contact: found.contact, created: false });
      return { info };
    }
  }
  return {
    error: `CRM_CONTACT_CREATE_HTTP_${createRes.status}`,
    detail: createResponse.data?.title || createResponse.data?.detail || createResponse.text.slice(0, 300),
  };
}

/** Tra mã nhân viên invoice sang UUID nhân viên NextX để dùng cho assignedTo. */
async function resolveCallAgent(env, code) {
  const wanted = String(code || "").trim();
  const key = wanted.toUpperCase();
  if (!key) return { error: "EMPLOYEE_CODE_EMPTY" };
  const cached = callAgentCache.get(key);
  if (cached && Date.now() - cached.at < CALL_AGENT_TTL_MS) return cached.value;

  // Tham số search của call/agents hiện không lọc ổn định theo agentCode,
  // nên lấy danh sách rồi đối chiếu chính xác mã agentCode ở phía Worker.
  const res = await nextxRoot(env, "GET", "/call/agents?pageNumber=1&pageSize=100");
  const { text, data } = await readJsonResponse(res);
  if (!res.ok) {
    return { error: `CALL_AGENT_LOOKUP_HTTP_${res.status}`, detail: data?.title || data?.detail || text.slice(0, 300) };
  }

  const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
  const matches = items.filter((agent) => String(agent?.agentCode || "").trim().toUpperCase() === key);
  if (matches.length !== 1) {
    const value = { error: matches.length ? "CALL_AGENT_CODE_AMBIGUOUS" : "CALL_AGENT_CODE_NOT_FOUND", code: wanted };
    callAgentCache.set(key, { at: Date.now(), value });
    return value;
  }

  const agent = matches[0];
  const value = {
    id: agent.id,
    code: agent.agentCode || wanted,
    fullName: agent.displayName || "",
    source: "call_agents",
  };
  callAgentCache.set(key, { at: Date.now(), value });
  return value;
}

async function resolveEmployee(env, code) {
  const wanted = String(code || "").trim();
  const key = wanted.toUpperCase();
  if (!key) return { error: "EMPLOYEE_CODE_EMPTY" };

  const callAgent = await resolveCallAgent(env, wanted);
  if (!callAgent.error) return callAgent;

  const cached = employeeCache.get(key);
  if (cached && Date.now() - cached.at < EMPLOYEE_TTL_MS) return cached.value;

  const query = new URLSearchParams({ search: wanted, status: "ACTIVE", page: "1", pageSize: "100" });
  let res = await nextxRoot(env, "GET", `/hrm/employees?${query.toString()}`);
  let response = await readJsonResponse(res);
  // Một số API key chỉ được cấp quyền danh bạ nhân viên, không có hrm.employees.view.
  if (!res.ok && (res.status === 401 || res.status === 403)) {
    const directoryQuery = new URLSearchParams({ search: wanted, page: "1", pageSize: "100" });
    res = await nextxRoot(env, "GET", `/hrm/employees/directory?${directoryQuery.toString()}`);
    response = await readJsonResponse(res);
  }
  const { text, data } = response;
  if (!res.ok) {
    const value = { error: `EMPLOYEE_LOOKUP_HTTP_${res.status}`, detail: data?.title || data?.detail || text.slice(0, 300) };
    employeeCache.set(key, { at: Date.now(), value });
    return value;
  }

  const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
  const matches = items.filter((employee) => String(employee?.code ?? employee?.employeeCode ?? "").trim().toUpperCase() === key);
  if (matches.length !== 1) {
    const value = { error: matches.length ? "EMPLOYEE_CODE_AMBIGUOUS" : "EMPLOYEE_CODE_NOT_FOUND", code: wanted };
    employeeCache.set(key, { at: Date.now(), value });
    return value;
  }

  const employee = matches[0];
  const value = {
    id: employee.id,
    code: employee.code ?? employee.employeeCode ?? wanted,
    fullName: employee.fullName ?? employee.name ?? "",
  };
  employeeCache.set(key, { at: Date.now(), value });
  return value;
}

/** Gán NV phụ trách sau khi Open API tạo đơn, vì CreateOpenApiOrderRequest không có assignedTo. */
async function assignOrderEmployee(env, order, agentCode) {
  const orderId = order?.orderId || order?.id;
  if (!orderId) return { error: "ORDER_ID_MISSING" };
  const employee = await resolveEmployee(env, agentCode);
  if (employee.error) return employee;

  const res = await nextxDms(env, "PUT", `/orders/${encodeURIComponent(orderId)}`, { assignedTo: employee.id });
  const { text, data } = await readJsonResponse(res);
  if (!res.ok) {
    return { error: `ORDER_ASSIGN_HTTP_${res.status}`, detail: data?.title || data?.detail || text.slice(0, 300), employee };
  }
  return { assigned: true, employee };
}

function assignmentRef(value) {
  if (typeof value === "string") return { id: value, name: "" };
  if (!value || typeof value !== "object") return null;
  const id = value.id || value.userId || value.assignedTo;
  if (!id) return null;
  return { id: String(id), name: value.name || value.fullName || value.displayName || "" };
}

async function readOrderAssignmentState(env, orderId) {
  if (!orderId) return { ok: false, error: "ORDER_ID_MISSING" };
  try {
    const res = await nextxDms(env, "GET", `/orders/${encodeURIComponent(orderId)}`);
    const result = await readJsonResponse(res);
    if (!res.ok) return { ok: false, error: `ORDER_ASSIGN_LOOKUP_HTTP_${res.status}`, detail: result.data?.title || result.data?.detail || result.text.slice(0, 300) };
    const data = result.data;
    const ref = assignmentRef(data?.assignedTo);
    return { ok: true, assignment: ref ? { ...ref, name: ref.name || data?.assignedToName || "" } : null };
  } catch {
    return { ok: false, error: "ORDER_ASSIGN_LOOKUP_FAILED", detail: "Không truy vấn được người phụ trách hiện tại trên NextX" };
  }
}

async function readOrderAssignment(env, orderId) {
  const result = await readOrderAssignmentState(env, orderId);
  return result.ok ? result.assignment : null;
}

async function readExistingAssignment(env, orderId) {
  if (!orderId) return { ok: false, error: "ORDER_ID_MISSING" };
  try {
    const salesRes = await nextxRoot(env, "GET", `/sales/orders/${encodeURIComponent(orderId)}`);
    if (salesRes.ok) {
      const data = await salesRes.json();
      const ref = assignmentRef(data?.assignedTo);
      if (ref) return { ok: true, assignment: { ...ref, name: ref.name || data?.assignedToName || "" } };
      return { ok: true, assignment: null };
    }
  } catch {}
  return readOrderAssignmentState(env, orderId);
}

async function setOrderAssignment(env, orderId, userId) {
  if (!orderId || !userId) return { ok: false, error: "ORDER_ASSIGNMENT_INPUT_MISSING" };
  const res = await nextxDms(env, "PUT", `/orders/${encodeURIComponent(orderId)}`, { assignedTo: userId });
  const result = await readJsonResponse(res);
  return res.ok
    ? { ok: true }
    : {
        ok: false,
        error: `ORDER_ASSIGN_HTTP_${res.status}`,
        detail: result.data?.title || result.data?.detail || result.text.slice(0, 300),
      };
}

async function finalizeOpenOrderUpdate(res, env, cors, extraHeaders = {}, previousAssignment = null, recoveryAgentCode = "") {
  const { text, data } = await readJsonResponse(res);
  if (!res.ok || !data || typeof data !== "object")
    return textResponse(text, res.status, cors, extraHeaders);
  if (!previousAssignment?.id && recoveryAgentCode) {
    const assignment = await assignOrderEmployee(env, data, recoveryAgentCode);
    if (assignment.error) {
      return json({
        ...data,
        assignmentPreserved: false,
        assignmentError: assignment.error,
        assignmentErrorDetail: assignment.detail || `Không khôi phục được mã nhân viên ${recoveryAgentCode}`,
      }, res.status, { ...cors, ...extraHeaders });
    }
    return json({
      ...data,
      assignedTo: assignment.employee.id,
      assignedToName: assignment.employee.fullName,
      assignmentPreserved: true,
    }, res.status, { ...cors, ...extraHeaders });
  }
  if (!previousAssignment?.id) return json(data, res.status, { ...cors, ...extraHeaders });

  // NextX có thể làm rơi assignee khi chạy luồng mở lại → sửa → xác nhận.
  // Khôi phục đúng người đang phụ trách trước đó, không dùng nhân viên từ Invoice.
  const orderId = data.orderId;
  if (!orderId) {
    return json({
      ...data,
      assignedTo: previousAssignment.id,
      assignedToName: previousAssignment.name,
      assignmentPreserved: false,
      assignmentError: "ORDER_ID_MISSING",
      assignmentErrorDetail: "Không lấy được mã nội bộ đơn để giữ người phụ trách NextX",
    }, res.status, { ...cors, ...extraHeaders });
  }
  const restore = await setOrderAssignment(env, orderId, previousAssignment.id);
  if (!restore.ok) {
    return json({
      ...data,
      assignedTo: previousAssignment.id,
      assignedToName: previousAssignment.name,
      assignmentPreserved: false,
      assignmentError: restore.error,
      assignmentErrorDetail: restore.detail,
    }, res.status, { ...cors, ...extraHeaders });
  }
  return json({
    ...data,
    assignedTo: previousAssignment.id,
    assignedToName: previousAssignment.name,
    assignmentPreserved: true,
  }, res.status, { ...cors, ...extraHeaders });
}

async function finalizeOpenOrder(res, body, env, cors, extraHeaders = {}, contactInfo = null) {
  const { text, data } = await readJsonResponse(res);
  if (!res.ok || !body.customFields?.agent_code || !data || typeof data !== "object")
    return contactInfo && res.ok && data && typeof data === "object"
      ? json({ ...data, ...contactInfo }, res.status, { ...cors, ...extraHeaders })
      : textResponse(text, res.status, cors, extraHeaders);

  // Legacy callers may still send customFields.agent_code. New callers should
  // use the native Open API assignedTo field and do not need this fallback.
  const agentCode = body.customFields.agent_code;
  const assignment = await assignOrderEmployee(env, data, agentCode);
  if (assignment.error) {
    // Đơn đã được NextX tạo/idempotent replay thành công. Không biến lỗi phân
    // công hậu xử lý thành lỗi đẩy đơn; trả cờ cảnh báo để invoice lưu mã đơn
    // và hiển thị rõ rằng cần cấp scope hoặc xử lý gán NV sau.
    return json({
      ...data,
      ...contactInfo,
      agentCode,
      assignmentApplied: false,
      assignmentError: assignment.error,
      assignmentErrorDetail: assignment.detail || `Không tìm thấy/không gán được mã nhân viên ${agentCode}`,
    }, res.status, { ...cors, ...extraHeaders });
  }

  return json({
    ...data,
    ...contactInfo,
    agentCode,
    assignedTo: assignment.employee.id,
    assignedToName: assignment.employee.fullName,
    assignmentApplied: true,
  }, res.status, { ...cors, ...extraHeaders });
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
      ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Content-Type, X-Push-Code", "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS", "Access-Control-Expose-Headers": PRICE_MODE_HEADER, Vary: "Origin" }
      : {};

    if (req.method === "OPTIONS") return new Response(null, { status: cors["Access-Control-Allow-Origin"] ? 204 : 403, headers: cors });
    if (!cors["Access-Control-Allow-Origin"]) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403, {});
    if (!env.NEXTX_API_KEY || !env.PUSH_CODE) return json({ error: "PROXY_NOT_CONFIGURED" }, 500, cors);
    // Chế độ tự động chỉ được bật ở Worker. PUSH_CODE vẫn tồn tại phía server,
    // không gửi xuống browser; origin đã được kiểm tra chính xác ở phía trên.
    const automaticPush = String(env.NEXTX_AUTO_PUSH || "").toLowerCase() === "true";
    if (!automaticPush && !safeEqual(req.headers.get("X-Push-Code") || "", env.PUSH_CODE))
      return json({ error: "PUSH_CODE_INVALID" }, 401, cors);

    const url = new URL(req.url);
    try {
      if (req.method === "GET" && url.pathname === "/branches") {
        const res = await nextx(env, "GET", "/branches");
        return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
      }

      if (req.method === "GET" && url.pathname === "/address-codes/provinces") {
        const res = await nextx(env, "GET", "/address-codes/provinces");
        return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
      }

      const wards = url.pathname.match(/^\/address-codes\/provinces\/([^/]{1,10})\/wards$/);
      if (req.method === "GET" && wards) {
        const res = await nextx(env, "GET", `/address-codes/provinces/${encodeURIComponent(decodeURIComponent(wards[1]))}/wards`);
        return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
      }

      const one = url.pathname.match(/^\/orders\/([^/]{1,100})$/);
      if (req.method === "GET" && one) {
        const res = await nextx(env, "GET", `/orders/${encodeURIComponent(decodeURIComponent(one[1]))}`);
        const text = await res.text();
        let detail;
        try { detail = JSON.parse(text); } catch {}
        if (!res.ok || !detail?.orderId) {
          return new Response(text, { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
        }

        // Open API không luôn echo assignedTo. Đọc thêm chi tiết sales để xác nhận
        // người phụ trách đã được gán sau khi tạo/sửa đơn bằng mã nhân viên.
        let salesDetail = null;
        try {
          const salesRes = await nextxRoot(env, "GET", `/sales/orders/${encodeURIComponent(detail.orderId)}`);
          if (salesRes.ok) salesDetail = await salesRes.json();
        } catch {}
        const dmsAssignment = await readOrderAssignment(env, detail.orderId);
        const assigned = salesDetail?.assignedTo || dmsAssignment?.id;
        const assignedToName = detail.assignedToName
          || (typeof assigned === "object" ? assigned?.name : "")
          || salesDetail?.assignedToName
          || dmsAssignment?.name
          || "";

        // Open API trả snapshot hiện tại; nhật ký chuyển trạng thái nằm ở endpoint sales thường.
        // Gộp hai nguồn để invoice có thể hiển thị mốc DRAFT → CONFIRMED trong cùng một lần cập nhật.
        const historyRes = await nextxRoot(env, "GET", `/sales/orders/${encodeURIComponent(detail.orderId)}/status-history`);
        if (!historyRes.ok) {
          return json({ ...detail, assignedTo: detail.assignedTo || assigned || null, assignedToName, statusHistory: [] }, res.status, cors);
        }
        let statusHistory = [];
        try {
          const history = await historyRes.json();
          statusHistory = Array.isArray(history) ? history : [];
        } catch {}
        return json({ ...detail, assignedTo: detail.assignedTo || assigned || null, assignedToName, statusHistory }, res.status, cors);
      }

      if (req.method === "PUT" && one) {
        const externalOrderId = decodeURIComponent(one[1]);
        let body;
        try { body = await req.json(); } catch { return json({ error: "BAD_JSON" }, 400, cors); }
        if (!body || !Array.isArray(body.items) || !body.items.length)
          return json({ error: "BAD_ORDER" }, 400, cors);

        body = normalizeOrderText(body);
        const contact = await syncCustomerContact(env, body.customer, body.deliveryAddressLine, body);
        if (contact.error) {
          const status = contact.error === "CRM_CONTACT_PHONE_AMBIGUOUS" ? 409 : 502;
          return json({
            error: "CRM_CONTACT_SYNC_REQUIRED",
            contactSyncError: contact.error,
            detail: contact.detail || "Không thể tra/tạo contact CRM trước khi cập nhật đơn",
            requiredScopes: ["crm.contacts.view", "crm.contacts.create"],
          }, status, cors);
        }

        const recoveryAgentCode = String(body.customFields?.agent_code || "").trim().toUpperCase();
        const updateBody = openOrderUpdateBody(body);
        let previousAssignment = null;
        let currentOrderId = "";
        let assignmentState = { ok: true, assignment: null };
        try {
          const currentRes = await nextx(env, "GET", `/orders/${encodeURIComponent(externalOrderId)}`);
          if (currentRes.ok) {
            const current = await currentRes.json();
            currentOrderId = current?.orderId || "";
            assignmentState = await readExistingAssignment(env, currentOrderId);
            previousAssignment = assignmentState.assignment;
          }
        } catch {}
        if (!assignmentState.ok && !recoveryAgentCode) {
          return json({
            error: "ASSIGNEE_LOOKUP_REQUIRED",
            detail: "Không xác minh được nhân viên hiện tại trên NextX nên chưa cập nhật để tránh làm mất phân công.",
            assignmentError: assignmentState.error,
            assignmentErrorDetail: assignmentState.detail,
            requiredScope: "dms.orders.view",
          }, 409, cors);
        }
        if (previousAssignment?.id && currentOrderId) {
          // Kiểm tra quyền giữ assignee trước khi NextX chạy luồng mở lại → sửa.
          // Nếu không có dms.orders.manage thì chặn từ đầu để không làm mất NV.
          const assignmentGuard = await setOrderAssignment(env, currentOrderId, previousAssignment.id);
          if (!assignmentGuard.ok) {
            return json({
              error: "ASSIGNEE_PRESERVE_REQUIRED",
              detail: "Đơn đang có nhân viên phụ trách nhưng API key chưa có quyền giữ nhân viên khi update.",
              assignmentError: assignmentGuard.error,
              assignmentErrorDetail: assignmentGuard.detail,
              crmContactAddressUpdated: contact.info?.crmContactAddressUpdated || false,
              requiredScope: "dms.orders.manage",
            }, 409, cors);
          }
        }
        const res = await nextx(env, "PUT", `/orders/${encodeURIComponent(externalOrderId)}`, updateBody);
        if (res.ok || !hasExplicitPrices(updateBody))
          return finalizeOpenOrderUpdate(res, env, cors, {}, previousAssignment, recoveryAgentCode);

        const firstText = await res.text();
        let firstProblem = null;
        try { firstProblem = JSON.parse(firstText); } catch {}
        if (isPriceOverrideForbidden(res.status, firstProblem) && !hasFreeItems(updateBody)) {
          const catalogRes = await nextx(env, "PUT", `/orders/${encodeURIComponent(externalOrderId)}`, withoutPrices(updateBody));
          if (catalogRes.ok) return finalizeOpenOrderUpdate(catalogRes, env, cors, { [PRICE_MODE_HEADER]: "catalog" }, previousAssignment, recoveryAgentCode);
          return forwardUpstream(catalogRes, cors);
        }
        return new Response(firstText, { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
      }

      if (req.method === "POST" && url.pathname === "/orders") {
        let body;
        try { body = await req.json(); } catch { return json({ error: "BAD_JSON" }, 400, cors); }
        if (!body || typeof body.externalOrderId !== "string" || !body.externalOrderId || !Array.isArray(body.items) || !body.items.length)
          return json({ error: "BAD_ORDER" }, 400, cors);
        const branch = await resolveBranchId(env);
        if (branch.error) return json({ error: branch.error, available: branch.available }, 502, cors);
        body.branchId = branch.id; // chi nhánh do proxy quyết định, bỏ qua giá trị client gửi
        body = normalizeOrderText(body);
        const contact = await syncCustomerContact(env, body.customer, body.deliveryAddressLine, body);
        if (contact.error) {
          const status = contact.error === "CRM_CONTACT_PHONE_AMBIGUOUS" ? 409 : 502;
          return json({
            error: "CRM_CONTACT_SYNC_REQUIRED",
            contactSyncError: contact.error,
            detail: contact.detail || "Không thể tra/tạo contact CRM trước khi đẩy đơn",
            requiredScopes: ["crm.contacts.view", "crm.contacts.create"],
          }, status, cors);
        }
        const contactInfo = contact.info;
        const res = await nextx(env, "POST", "/orders", body);
        if (!hasExplicitPrices(body)) return finalizeOpenOrder(res, body, env, cors, {}, contactInfo);

        // API key không có quyền ghi đè giá: thử lại không gửi unitPrice để NextX
        // tự lấy giá niêm yết. Không làm fallback với hàng tặng giá 0 vì sẽ bị tính tiền.
        if (res.status >= 400) {
          const firstText = await res.text();
          let firstProblem = null;
          try { firstProblem = JSON.parse(firstText); } catch {}
          if (isPriceOverrideForbidden(res.status, firstProblem) && !hasFreeItems(body)) {
            const catalogRes = await nextx(env, "POST", "/orders", withoutPrices(body));
            if (catalogRes.ok) return finalizeOpenOrder(catalogRes, body, env, cors, { [PRICE_MODE_HEADER]: "catalog" }, contactInfo);
            return forwardUpstream(catalogRes, cors);
          }
          return new Response(firstText, { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors } });
        }
        return finalizeOpenOrder(res, body, env, cors, {}, contactInfo);
      }

      return json({ error: "NOT_FOUND" }, 404, cors);
    } catch (e) {
      return json({ error: "UPSTREAM_FAILED", detail: String(e?.message || e) }, 502, cors);
    }
  },
};
