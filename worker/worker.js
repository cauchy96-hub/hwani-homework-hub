/**
 * 화니 수학 · 숙제 제출함 Worker (Cloudflare Workers + R2 바인딩 BUCKET)
 *
 * - R2 접속 키/시크릿은 코드에 없습니다. Cloudflare의 네이티브 R2 바인딩(env.BUCKET)만 씁니다.
 * - 학생은 URL 토큰(t=...)으로만 구분하며, 자기 폴더(problems/{이름}/ · submissions/{이름}/)만 다룹니다.
 * - answers/ 폴더(답지)는 학생에게 절대 노출되지 않습니다.
 * - 관리자(선생님) 기능은 환경 변수 ADMIN_PIN(Worker Variables)으로 잠깁니다.
 * - 학생 차단 상태는 R2의 _meta/students.json 에 저장합니다.
 */

const STUDENTS = [
  { name: "예성", token: "esvCapsQG94a" },
  { name: "현태", token: "SLpTUHFm2kdY" },
  { name: "도한", token: "4mYECYY8csf5" },
  { name: "리우", token: "xpNUURtjYEhx" },
  { name: "호담", token: "hC3LGtZBDFEe" },
  { name: "예준", token: "YRdYL7ANFVRb" },
  { name: "희원", token: "yPc2kUdrsCfM" },
  { name: "하윤고2", token: "a2EnYZtvDnqk" },
  { name: "유나", token: "LAeJCwCCuWpQ" },
  { name: "도윤", token: "vwNs3uzNkTex" },
  { name: "유림", token: "5H66mAhTCtrm" },
  { name: "서현", token: "FmLw43bLKPhV" },
  { name: "하윤", token: "GXL6apueg2DA" },
  { name: "서윤", token: "65sWXADp6j3P" },
  { name: "정찬", token: "ttXXu9UBD55F" },
];

const STUDENT_BY_TOKEN = Object.fromEntries(STUDENTS.map((s) => [s.token, s.name]));
const STUDENT_NAMES = new Set(STUDENTS.map((s) => s.name));

const META_KEY = "_meta/students.json";
const PART_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_FILE_SIZE = 2 * 1024 * 1024 * 1024; // 2GB
const MAX_PART_BYTES = 25 * 1024 * 1024; // 한 part 요청 상한(브라우저는 5MB씩 보냄)
const R2_FREE_BYTES = 10 * 1024 * 1024 * 1024; // R2 무료 10GB
const DISABLED_MSG = "접근이 종료된 링크입니다";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Pin, X-Student-Token",
  "Access-Control-Max-Age": "86400",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

function kstStamp(date = new Date()) {
  const t = new Date(date.getTime() + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}-` +
    `${p(t.getUTCHours())}${p(t.getUTCMinutes())}${p(t.getUTCSeconds())}`
  );
}

/** 경로 구분자를 떼고 안전한 파일 이름만 남긴다. (한글은 NFC로 통일) */
function cleanFilename(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.replace(/\\/g, "/");
  s = s.split("/").pop() || "";
  s = s.replace(/[\u0000-\u001f\u007f]/g, "").trim().normalize("NFC");
  if (!s || s === "." || s === ".." || s.length > 180) return null;
  return s;
}

function isSafeFilename(raw) {
  if (typeof raw !== "string" || !raw) return false;
  if (raw.includes("/") || raw.includes("\\")) return false;
  if (raw === "." || raw === ".." || raw.includes("..")) return false;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return false;
  return raw.length <= 180;
}

function isSafeKey(key) {
  if (typeof key !== "string" || !key || key.length > 1024) return false;
  if (key.startsWith("/") || key.includes("//") || key.includes("..")) return false;
  if (/[\u0000-\u001f\u007f]/.test(key)) return false;
  return true;
}

function isAllowedAdminKey(key) {
  return (
    isSafeKey(key) &&
    (key.startsWith("problems/") || key.startsWith("answers/") || key.startsWith("submissions/"))
  );
}

function contentDisposition(filename, inline = false) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const enc = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${enc}`;
}

function objectResponse(obj, filename, { inline = false } = {}) {
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  if (!headers.get("Content-Type")) headers.set("Content-Type", "application/octet-stream");
  headers.set("Content-Length", String(obj.size));
  headers.set("Content-Disposition", contentDisposition(filename || obj.key.split("/").pop(), inline));
  headers.set("ETag", obj.httpEtag);
  headers.set("Cache-Control", "private, no-store");
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(obj.body, { status: 200, headers });
}

async function listAll(bucket, prefix) {
  const out = [];
  let cursor;
  do {
    const res = await bucket.list({ prefix, cursor, limit: 1000 });
    out.push(...res.objects);
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  return out;
}

/* ───────────────────────── 학생 상태(_meta/students.json) ───────────────────────── */

async function loadStatus(env) {
  const status = {};
  for (const s of STUDENTS) status[s.name] = { name: s.name, token: s.token, enabled: true };
  try {
    const obj = await env.BUCKET.get(META_KEY);
    if (obj) {
      const data = await obj.json();
      const map = (data && data.students) || data || {};
      for (const s of STUDENTS) {
        const v = map[s.name];
        let enabled;
        if (typeof v === "boolean") enabled = v;
        else if (v && typeof v.enabled === "boolean") enabled = v.enabled;
        if (typeof enabled === "boolean") status[s.name].enabled = enabled;
      }
    }
  } catch (e) {
    // 메타 파일이 없거나 깨졌으면 기본값(전원 사용)으로 동작
  }
  return status;
}

async function saveStatus(env, status) {
  const students = {};
  for (const s of STUDENTS) students[s.name] = { enabled: status[s.name].enabled !== false };
  const payload = { updatedAt: new Date().toISOString(), students };
  await env.BUCKET.put(META_KEY, JSON.stringify(payload, null, 2), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
  return payload;
}

async function authStudent(request, env, url) {
  let token = url.searchParams.get("t") || request.headers.get("X-Student-Token") || "";
  token = String(token).trim();
  const name = STUDENT_BY_TOKEN[token];
  if (!name) return { error: json({ ok: false, error: "링크가 올바르지 않아요. 선생님께 받은 링크로 다시 들어와 주세요." }, 401) };
  const status = await loadStatus(env);
  const st = status[name];
  if (!st || st.enabled === false) {
    return { error: json({ ok: false, error: DISABLED_MSG }, 403) };
  }
  return { name };
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function checkAdmin(request, env, url) {
  const pin = String(request.headers.get("X-Admin-Pin") || url.searchParams.get("pin") || "");
  if (env.ADMIN_PIN) {
    if (!timingSafeEqual(pin, String(env.ADMIN_PIN))) {
      return { error: json({ ok: false, error: "PIN이 올바르지 않습니다" }, 401) };
    }
    return { ok: true };
  }
  const obj = await env.BUCKET.get("_meta/admin_pin.json");
  if (!obj) {
    return { error: json({ ok: false, error: "관리자 PIN이 설정되지 않았습니다." }, 503) };
  }
  let stored = null;
  try {
    stored = await obj.json();
  } catch (_) {
    return { error: json({ ok: false, error: "관리자 PIN 설정을 읽지 못했습니다." }, 503) };
  }
  if (!stored || !stored.salt || !stored.sha256) {
    return { error: json({ ok: false, error: "관리자 PIN 설정이 올바르지 않습니다." }, 503) };
  }
  const digest = await sha256Hex(`${stored.salt}:${pin}`);
  if (!timingSafeEqual(digest, String(stored.sha256))) {
    return { error: json({ ok: false, error: "PIN이 올바르지 않습니다" }, 401) };
  }
  return { ok: true };
}

/* ───────────────────────── multipart 공통 처리 ───────────────────────── */

async function handleInit(env, key, filename, contentType) {
  const mp = await env.BUCKET.createMultipartUpload(key, {
    httpMetadata: { contentType: contentType || "application/octet-stream" },
    customMetadata: { uploadedAt: new Date().toISOString() },
  });
  return json({
    ok: true,
    key,
    uploadId: mp.uploadId,
    partSize: PART_SIZE,
    filename,
  });
}

async function handlePart(env, request, url) {
  const key = url.searchParams.get("key") || "";
  const uploadId = url.searchParams.get("uploadId") || "";
  const partNumber = Number(url.searchParams.get("partNumber") || "0");
  if (!isSafeKey(key) || !uploadId) return json({ ok: false, error: "업로드 정보가 올바르지 않습니다" }, 400);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return json({ ok: false, error: "partNumber가 올바르지 않습니다" }, 400);
  }
  if (!request.body) return json({ ok: false, error: "업로드할 내용이 없습니다" }, 400);
  const len = Number(request.headers.get("content-length") || "0");
  if (len > MAX_PART_BYTES) return json({ ok: false, error: "한 번에 보낼 수 있는 조각이 너무 큽니다" }, 413);
  try {
    const mp = env.BUCKET.resumeMultipartUpload(key, uploadId);
    const part = await mp.uploadPart(partNumber, request.body);
    return json({ ok: true, partNumber: part.partNumber, etag: part.etag });
  } catch (e) {
    return json({ ok: false, error: "조각 업로드 실패: " + String(e && e.message ? e.message : e) }, 500);
  }
}

async function handleComplete(env, request, url) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ ok: false, error: "요청 형식이 올바르지 않습니다" }, 400);
  }
  const key = body && body.key;
  const uploadId = body && body.uploadId;
  const parts = body && body.parts;
  if (!isSafeKey(key) || !uploadId || !Array.isArray(parts) || parts.length === 0) {
    return json({ ok: false, error: "업로드 정보가 올바르지 않습니다" }, 400);
  }
  const normalized = parts
    .map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag || "") }))
    .filter((p) => Number.isInteger(p.partNumber) && p.partNumber >= 1 && p.etag)
    .sort((a, b) => a.partNumber - b.partNumber);
  if (normalized.length !== parts.length) return json({ ok: false, error: "조각 정보가 올바르지 않습니다" }, 400);
  try {
    const mp = env.BUCKET.resumeMultipartUpload(key, uploadId);
    const obj = await mp.complete(normalized);
    return json({
      ok: true,
      key,
      name: key.split("/").pop(),
      size: obj.size,
      uploaded: obj.uploaded instanceof Date ? obj.uploaded.toISOString() : new Date().toISOString(),
    });
  } catch (e) {
    return json({ ok: false, error: "업로드 마무리 실패: " + String(e && e.message ? e.message : e) }, 500);
  }
}

async function handleAbort(env, request) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ ok: false, error: "요청 형식이 올바르지 않습니다" }, 400);
  }
  const key = body && body.key;
  const uploadId = body && body.uploadId;
  if (!isSafeKey(key) || !uploadId) return json({ ok: false, error: "업로드 정보가 올바르지 않습니다" }, 400);
  try {
    await env.BUCKET.resumeMultipartUpload(key, uploadId).abort();
    return json({ ok: true });
  } catch (e) {
    return json({ ok: false, error: "취소 실패: " + String(e && e.message ? e.message : e) }, 500);
  }
}

/* ───────────────────────── 학생 API ───────────────────────── */

async function handleStudent(request, env, url, sub) {
  const auth = await authStudent(request, env, url);
  if (auth.error) return auth.error;
  const student = auth.name;

  // GET /api/student
  if (sub === "" || sub === "/") {
    return json({ ok: true, student, enabled: true });
  }

  // GET /api/student/files — 내 숙제(문제) 목록
  if (sub === "/files" && request.method === "GET") {
    const objs = await listAll(env.BUCKET, `problems/${student}/`);
    const files = objs
      .filter((o) => !o.key.endsWith("/"))
      .map((o) => ({
        name: o.key.split("/").pop(),
        key: o.key,
        size: o.size,
        uploaded: o.uploaded instanceof Date ? o.uploaded.toISOString() : null,
      }))
      .sort((a, b) => (b.uploaded || "").localeCompare(a.uploaded || ""));
    return json({ ok: true, student, files });
  }

  // GET /api/student/download?name=파일명 — 내 문제 다운로드
  if ((sub === "/download" || sub === "/file") && request.method === "GET") {
    const name = url.searchParams.get("name") || "";
    if (!isSafeFilename(name)) return json({ ok: false, error: "파일 이름이 올바르지 않습니다" }, 400);
    const key = `problems/${student}/${name}`;
    const obj = await env.BUCKET.get(key);
    if (!obj) return json({ ok: false, error: "파일을 찾을 수 없어요" }, 404);
    return objectResponse(obj, name);
  }

  // GET /api/student/submissions — 내가 제출한 숙제 목록
  if (sub === "/submissions" && request.method === "GET") {
    const objs = await listAll(env.BUCKET, `submissions/${student}/`);
    const submissions = objs
      .filter((o) => !o.key.endsWith("/"))
      .map((o) => {
        const seg = o.key.split("/");
        return {
          name: seg[seg.length - 1],
          folder: seg[2] || "",
          key: o.key,
          size: o.size,
          uploaded: o.uploaded instanceof Date ? o.uploaded.toISOString() : null,
        };
      })
      .sort((a, b) => (b.uploaded || "").localeCompare(a.uploaded || ""));
    return json({ ok: true, student, submissions });
  }

  // POST /api/student/upload/init
  if (sub === "/upload/init" && request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ ok: false, error: "요청 형식이 올바르지 않습니다" }, 400);
    }
    const filename = cleanFilename(body && body.filename);
    if (!filename) return json({ ok: false, error: "파일 이름을 확인해 주세요" }, 400);
    const size = Number(body && body.size) || 0;
    if (size > MAX_FILE_SIZE) return json({ ok: false, error: "2GB보다 큰 파일은 올릴 수 없어요" }, 413);
    const folder = `${kstStamp()}__${crypto.randomUUID().slice(0, 8)}`;
    const key = `submissions/${student}/${folder}/${filename}`;
    return handleInit(env, key, filename, body && body.contentType);
  }

  // POST /api/student/upload/part?key=&uploadId=&partNumber=
  if (sub === "/upload/part" && request.method === "POST") {
    const key = url.searchParams.get("key") || "";
    if (!key.startsWith(`submissions/${student}/`) || !isSafeKey(key)) {
      return json({ ok: false, error: "업로드 정보가 올바르지 않습니다" }, 400);
    }
    return handlePart(env, request, url);
  }

  // POST /api/student/upload/complete
  if (sub === "/upload/complete" && request.method === "POST") {
    let peek;
    try {
      peek = await request.clone().json();
    } catch (e) {
      return json({ ok: false, error: "요청 형식이 올바르지 않습니다" }, 400);
    }
    const key = peek && peek.key;
    if (typeof key !== "string" || !key.startsWith(`submissions/${student}/`) || !isSafeKey(key)) {
      return json({ ok: false, error: "업로드 정보가 올바르지 않습니다" }, 400);
    }
    return handleComplete(env, request, url);
  }

  // POST /api/student/upload/abort
  if (sub === "/upload/abort" && request.method === "POST") {
    let peek;
    try {
      peek = await request.clone().json();
    } catch (e) {
      return json({ ok: false, error: "요청 형식이 올바르지 않습니다" }, 400);
    }
    const key = peek && peek.key;
    if (typeof key !== "string" || !key.startsWith(`submissions/${student}/`) || !isSafeKey(key)) {
      return json({ ok: false, error: "업로드 정보가 올바르지 않습니다" }, 400);
    }
    return handleAbort(env, request);
  }

  return json({ ok: false, error: "없는 주소입니다" }, 404);
}

/* ───────────────────────── 관리자 API ───────────────────────── */

async function handleAdmin(request, env, url, sub) {
  const auth = await checkAdmin(request, env, url);
  if (auth.error) return auth.error;

  // GET /api/admin/ping — PIN 확인
  if (sub === "/ping" && request.method === "GET") {
    return json({ ok: true, ts: new Date().toISOString() });
  }

  // GET /api/admin/students — 학생 15명 + 차단 상태
  if (sub === "/students" && request.method === "GET") {
    const status = await loadStatus(env);
    const students = STUDENTS.map((s) => ({
      name: s.name,
      token: s.token,
      enabled: status[s.name].enabled !== false,
    }));
    return json({ ok: true, students });
  }

  // POST /api/admin/student-toggle — {name 또는 token, enabled:true/false}
  if (sub === "/student-toggle" && request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ ok: false, error: "요청 형식이 올바르지 않습니다" }, 400);
    }
    let name = body && body.name;
    if ((!name || !STUDENT_NAMES.has(name)) && body && body.token) {
      name = STUDENT_BY_TOKEN[String(body.token).trim()];
    }
    if (!name || !STUDENT_NAMES.has(name)) return json({ ok: false, error: "학생을 찾을 수 없어요" }, 404);
    if (typeof (body && body.enabled) !== "boolean") {
      return json({ ok: false, error: "enabled 값은 true 또는 false여야 합니다" }, 400);
    }
    const status = await loadStatus(env);
    status[name].enabled = body.enabled;
    const saved = await saveStatus(env, status);
    return json({ ok: true, name, enabled: body.enabled, updatedAt: saved.updatedAt });
  }

  // GET /api/admin/submissions?student=&since=
  if (sub === "/submissions" && request.method === "GET") {
    const student = url.searchParams.get("student") || "";
    const since = url.searchParams.get("since") || "";
    const prefix = student && student !== "all" ? `submissions/${student}/` : "submissions/";
    const objs = await listAll(env.BUCKET, prefix);
    let sinceMs = 0;
    if (since) {
      const t = Date.parse(since);
      if (!Number.isNaN(t)) sinceMs = t;
    }
    const submissions = objs
      .filter((o) => !o.key.endsWith("/"))
      .map((o) => {
        const seg = o.key.split("/");
        const uploaded = o.uploaded instanceof Date ? o.uploaded.toISOString() : null;
        return {
          student: seg[1] || "",
          folder: seg[2] || "",
          name: seg[seg.length - 1],
          key: o.key,
          size: o.size,
          uploaded,
        };
      })
      .filter((s) => !sinceMs || (s.uploaded && Date.parse(s.uploaded) >= sinceMs))
      .sort((a, b) => (b.uploaded || "").localeCompare(a.uploaded || ""));
    return json({ ok: true, count: submissions.length, submissions });
  }

  // GET /api/admin/files?type=problems|answers|all&student=
  if (sub === "/files" && request.method === "GET") {
    const type = url.searchParams.get("type") || "all";
    const student = url.searchParams.get("student") || "";
    const types = type === "all" ? ["problems", "answers"] : [type];
    if (types.some((t) => t !== "problems" && t !== "answers")) {
      return json({ ok: false, error: "type은 problems, answers, all 중 하나여야 합니다" }, 400);
    }
    const files = [];
    for (const t of types) {
      const prefix = student && student !== "all" ? `${t}/${student}/` : `${t}/`;
      const objs = await listAll(env.BUCKET, prefix);
      for (const o of objs) {
        if (o.key.endsWith("/")) continue;
        const seg = o.key.split("/");
        files.push({
          type: t,
          student: seg[1] || "",
          name: seg[seg.length - 1],
          key: o.key,
          size: o.size,
          uploaded: o.uploaded instanceof Date ? o.uploaded.toISOString() : null,
        });
      }
    }
    files.sort((a, b) => (b.uploaded || "").localeCompare(a.uploaded || ""));
    return json({ ok: true, count: files.length, files });
  }

  // GET /api/admin/download?key=...
  if (sub === "/download" && request.method === "GET") {
    const key = url.searchParams.get("key") || "";
    if (!isAllowedAdminKey(key)) return json({ ok: false, error: "파일 경로가 올바르지 않습니다" }, 400);
    const obj = await env.BUCKET.get(key);
    if (!obj) return json({ ok: false, error: "파일을 찾을 수 없어요" }, 404);
    return objectResponse(obj, key.split("/").pop());
  }

  // POST /api/admin/upload/init — {type, student, filename, size, contentType}
  if (sub === "/upload/init" && request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ ok: false, error: "요청 형식이 올바르지 않습니다" }, 400);
    }
    const type = body && body.type;
    const student = body && body.student;
    if (type !== "problems" && type !== "answers") {
      return json({ ok: false, error: "종류는 problems(문제) 또는 answers(답지)여야 합니다" }, 400);
    }
    if (!STUDENT_NAMES.has(student)) return json({ ok: false, error: "학생을 찾을 수 없어요" }, 404);
    let filename = cleanFilename(body && body.filename);
    if (!filename) return json({ ok: false, error: "파일 이름을 확인해 주세요" }, 400);
    if (!filename.includes(student)) {
      const prefixed = cleanFilename(`${student}_${filename}`);
      if (!prefixed) return json({ ok: false, error: "파일 이름이 너무 길어요" }, 400);
      filename = prefixed;
    }
    const size = Number(body && body.size) || 0;
    if (size > MAX_FILE_SIZE) return json({ ok: false, error: "2GB보다 큰 파일은 올릴 수 없어요" }, 413);
    const key = `${type}/${student}/${filename}`;
    return handleInit(env, key, filename, body && body.contentType);
  }

  // POST /api/admin/upload/part?key=&uploadId=&partNumber=
  if (sub === "/upload/part" && request.method === "POST") {
    const key = url.searchParams.get("key") || "";
    if (!isAllowedAdminKey(key)) return json({ ok: false, error: "업로드 경로가 올바르지 않습니다" }, 400);
    return handlePart(env, request, url);
  }

  // POST /api/admin/upload/complete
  if (sub === "/upload/complete" && request.method === "POST") {
    let peek;
    try {
      peek = await request.clone().json();
    } catch (e) {
      return json({ ok: false, error: "요청 형식이 올바르지 않습니다" }, 400);
    }
    if (!peek || !isAllowedAdminKey(peek.key)) {
      return json({ ok: false, error: "업로드 경로가 올바르지 않습니다" }, 400);
    }
    return handleComplete(env, request, url);
  }

  // POST /api/admin/upload/abort
  if (sub === "/upload/abort" && request.method === "POST") {
    let peek;
    try {
      peek = await request.clone().json();
    } catch (e) {
      return json({ ok: false, error: "요청 형식이 올바르지 않습니다" }, 400);
    }
    if (!peek || !isAllowedAdminKey(peek.key)) {
      return json({ ok: false, error: "업로드 경로가 올바르지 않습니다" }, 400);
    }
    return handleAbort(env, request);
  }

  // DELETE /api/admin/file — {key} 또는 {keys:[...]} 또는 ?key=
  if (sub === "/file" && request.method === "DELETE") {
    let keys = [];
    try {
      const body = await request.json();
      if (body && Array.isArray(body.keys)) keys = body.keys;
      else if (body && body.key) keys = [body.key];
    } catch (e) {
      // body 없이 ?key= 로 온 경우 허용
    }
    const qKey = url.searchParams.get("key");
    if (keys.length === 0 && qKey) keys = [qKey];
    if (keys.length === 0) return json({ ok: false, error: "지울 파일을 지정해 주세요" }, 400);
    if (keys.length > 200) return json({ ok: false, error: "한 번에 200개까지만 지울 수 있어요" }, 400);
    for (const k of keys) {
      if (!isAllowedAdminKey(k)) return json({ ok: false, error: "지울 수 없는 경로입니다: " + String(k).slice(0, 80) }, 400);
    }
    if (keys.length === 1) await env.BUCKET.delete(keys[0]);
    else await env.BUCKET.delete(keys);
    return json({ ok: true, deleted: keys });
  }

  // GET /api/admin/stats — 용량 사용량(무료 10GB 기준)
  if (sub === "/stats" && request.method === "GET") {
    const objs = await listAll(env.BUCKET, "");
    const byType = {
      problems: { count: 0, bytes: 0 },
      answers: { count: 0, bytes: 0 },
      submissions: { count: 0, bytes: 0 },
      meta: { count: 0, bytes: 0 },
    };
    let totalBytes = 0;
    let totalObjects = 0;
    for (const o of objs) {
      if (o.key.endsWith("/")) continue;
      totalObjects += 1;
      totalBytes += o.size || 0;
      const head = o.key.split("/")[0];
      if (byType[head]) {
        byType[head].count += 1;
        byType[head].bytes += o.size || 0;
      } else {
        byType.meta.count += 1;
        byType.meta.bytes += o.size || 0;
      }
    }
    return json({
      ok: true,
      totalObjects,
      totalBytes,
      byType,
      limitBytes: R2_FREE_BYTES,
      remainingBytes: Math.max(0, R2_FREE_BYTES - totalBytes),
    });
  }

  return json({ ok: false, error: "없는 주소입니다" }, 404);
}

/* ───────────────────────── 라우터 ───────────────────────── */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (!env.BUCKET) {
      return json({ ok: false, error: "R2 바인딩 BUCKET이 설정되지 않았습니다" }, 500);
    }

    try {
      if (path === "/" || path === "/health") {
        return json({ ok: true, service: "hwani-homework-hub", ts: new Date().toISOString() });
      }
      if (path === "/api/watch/submissions" && request.method === "GET") {
        const supplied = String(url.searchParams.get("k") || request.headers.get("X-Watch-Key") || "");
        const meta = await env.BUCKET.get("_meta/watch_key.json");
        if (!meta) return json({ ok: false, error: "watch key not configured" }, 503);
        let parsed = null;
        try { parsed = await meta.json(); } catch (_) {}
        if (!parsed || !parsed.key || !timingSafeEqual(supplied, String(parsed.key))) {
          return json({ ok: false, error: "unauthorized" }, 401);
        }
        const objs = await listAll(env.BUCKET, "submissions/");
        const items = objs
          .filter((o) => !o.key.endsWith("/"))
          .map((o) => ({
            key: o.key,
            size: o.size || 0,
            uploadedAt: o.uploaded ? new Date(o.uploaded).toISOString() : "",
          }))
          .sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : -1));
        return json({ ok: true, count: items.length, items });
      }
      if (path === "/api/student" || path.startsWith("/api/student/")) {
        const sub = path.slice("/api/student".length);
        return await handleStudent(request, env, url, sub);
      }
      if (path === "/api/admin" || path.startsWith("/api/admin/")) {
        const sub = path.slice("/api/admin".length);
        return await handleAdmin(request, env, url, sub);
      }
      if (path === "/api/download" && request.method === "GET") {
        // 학생 다운로드 별칭: /api/download?t=...&name=...
        const auth = await authStudent(request, env, url);
        if (auth.error) return auth.error;
        const name = url.searchParams.get("name") || "";
        if (!isSafeFilename(name)) return json({ ok: false, error: "파일 이름이 올바르지 않습니다" }, 400);
        const obj = await env.BUCKET.get(`problems/${auth.name}/${name}`);
        if (!obj) return json({ ok: false, error: "파일을 찾을 수 없어요" }, 404);
        return objectResponse(obj, name);
      }
      return json({ ok: false, error: "없는 주소입니다" }, 404);
    } catch (e) {
      return json({ ok: false, error: "서버 오류: " + String(e && e.message ? e.message : e) }, 500);
    }
  },
};
