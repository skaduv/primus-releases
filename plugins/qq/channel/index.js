// 乾元 QQ 机器人渠道插件（官方扫码绑定 + WebSocket 网关长连接，仅支持私聊文字与图片，凭据明文保存在 PRIMUS_CHANNEL_DATA_DIR）。
// 零第三方依赖，直接由内置 Node.js 24 运行；通过 stdin/stdout JSONL 与薄壳 ChannelHost 通信。

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const readline = require("node:readline");

const DEFAULT_QR_BASE_URL = "https://q.qq.com";
const DEFAULT_TOKEN_BASE_URL = "https://bots.qq.com";
const DEFAULT_API_BASE_URL = "https://api.sgroup.qq.com";
const DEFAULT_QR_SOURCE = "primus";
const USER_AGENT = "primus-qq/1.0.0";

const BIND_STATUS = Object.freeze({
  NONE: 0,
  PENDING: 1,
  COMPLETED: 2,
  EXPIRED: 3,
});

const GATEWAY_OP = Object.freeze({
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
});

const GATEWAY_CLOSE = Object.freeze({
  NORMAL: 1000,
  AUTH_FAILED: 4004,
  INVALID_SESSION: 4006,
  SEQ_OUT_OF_RANGE: 4007,
  RATE_LIMITED: 4008,
  SESSION_TIMEOUT: 4009,
  INSUFFICIENT_INTENTS: 4914,
  DISALLOWED_INTENTS: 4915,
});

// 最小权限：只订阅 GROUP_AND_C2C（1 << 25），用于接收 C2C 私聊消息
const INTENT_GROUP_AND_C2C = 1 << 25;
const MARKDOWN_REJECTION_CODE = 40034090;
const PASSIVE_C2C_LIMIT = 4;
const PASSIVE_MSG_TTL_MS = 4.5 * 60 * 1000;

const MAX_TEXT_CHUNK = 2000;
const MAX_SEEN_IDS = 500;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_INBOUND_IMAGES = 4;
const MAX_REDIRECTS = 3;

const HTTP_TIMEOUT_MS = 15000;
const MEDIA_TIMEOUT_MS = 30000;
const UPLOAD_TIMEOUT_MS = 60000;
const DEFAULT_QR_POLL_INTERVAL_MS = 2000;
const DEFAULT_QR_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_MISSED_ACKS = 2;
const DEFAULT_HELLO_TIMEOUT_MS = 15000;
const DEFAULT_RATE_LIMIT_DELAY_MS = 60000;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

const PAIRING_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_PAIRINGS = 20;
const MAX_FAILED_PAIR_ATTEMPTS = 5;

const CONNECT_FAILURE_THRESHOLD = 3;
const DEFAULT_RECONNECT_BASE_MS = 1000;
const DEFAULT_RECONNECT_MAX_MS = 60000;
const DEFAULT_RECONNECT_JITTER_MS = 1000;
const SEND_RETRY_ATTEMPTS = 3;
const DEFAULT_SEND_RETRY_DELAY_MS = 500;

const ALLOWED_GATEWAY_HOST_RE = /(?:^|\.)qq\.com$/i;
const ALLOWED_MEDIA_HOST_RE =
  /(?:^|\.)(?:myqcloud\.com|qpic\.cn|qq\.com|qq\.com\.cn|tencentcos\.com|ugcimg\.cn)$/i;
const IMAGE_FILENAME_RE = /\.(?:gif|jpe?g|png|webp)$/i;
const QQ_FACE_TAG_RE = /<faceType=\d+,faceId="[^"]*",ext="[^"]*">/g;
const INVALID_CRED_MSG_RE =
  /invalid.*(?:appid|secret|token|client)|clientsecret|app.*not.*exist|unauthorized/i;

const MSG_RECONNECTING = "正在连接 QQ…";
const MSG_QR_PROMPT = "请使用手机 QQ 扫码，一键创建或绑定个人机器人";
const MSG_QR_EXPIRED = "二维码已过期，请刷新二维码";
const MSG_SESSION_EXPIRED = "QQ 机器人凭据已失效，请重新扫码连接";
const MSG_INTENT_ERROR = "QQ 机器人缺少私聊消息事件权限，请在 QQ 开放平台检查权限配置";
const MSG_NEED_PAIR =
  "机器人已连接！请在 QQ 私聊该机器人发送任意消息获取 6 位配对码，并填入下方完成本人绑定";
const MSG_PAIR_INVALID = "配对码错误或已过期，请在 QQ 私聊机器人获取新的 6 位配对码后重试";
const MSG_PAIR_RATE_LIMITED =
  "配对码错误次数过多，已清除待配对记录，请在 QQ 重新私聊机器人获取新的 6 位配对码";
const MSG_PAIR_CONFIRMED = "绑定成功！现在可以直接在这里与乾元对话了。";
const MSG_UNSUPPORTED = "暂只支持文字和图片消息。";
const MSG_IMAGE_FAILED = "图片接收失败，请重新发送。";

function emptyState() {
  return { seenIds: [] };
}

/** 合并去重记录：保留磁盘顺序，追加仅存在于内存中的 ID，只保留最近 MAX_SEEN_IDS 条。 */
function mergeSeenIds(diskIds, memIds) {
  const out = [];
  const seen = new Set();
  for (const list of [diskIds, memIds]) {
    if (!Array.isArray(list)) continue;
    for (const id of list) {
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out.slice(-MAX_SEEN_IDS);
}

function removeFileQuiet(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      process.stderr.write(`[qq] 清理临时文件失败：${err?.message || err}\n`);
    }
  }
}

/**
 * Node 原生 fetch / WebSocket 默认不读取 HTTPS_PROXY / HTTP_PROXY。
 * 若宿主未设 NODE_USE_ENV_PROXY=1 且运行时支持 http.setGlobalProxyFromEnv（Node ≥ 24.14），则启用内置代理。
 */
function enableEnvProxy(env = process.env, httpMod = http) {
  const hasProxy = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].some(
    (k) => typeof env[k] === "string" && env[k].trim(),
  );
  if (!hasProxy) return false;
  if (env.NODE_USE_ENV_PROXY === "1") return true;
  if (typeof httpMod?.setGlobalProxyFromEnv !== "function") return false;
  try {
    httpMod.setGlobalProxyFromEnv(env);
    return true;
  } catch (err) {
    process.stderr.write(`[qq] 启用系统代理失败：${err?.message || err}\n`);
    return false;
  }
}

/** 使用 AES-256-GCM 解密 QQ 扫码绑定返回的 bot_encrypt_secret。 */
function decryptQqBindSecret(cipherBase64, keyBase64) {
  if (typeof cipherBase64 !== "string" || !cipherBase64.trim()) {
    throw new Error("缺少加密机器人密钥");
  }
  if (typeof keyBase64 !== "string" || !keyBase64.trim()) {
    throw new Error("缺少绑定解密密钥");
  }
  const key = Buffer.from(keyBase64.trim(), "base64");
  if (key.length !== 32) {
    throw new Error(`绑定密钥长度无效（期望 32 字节，实际 ${key.length} 字节）`);
  }
  const raw = Buffer.from(cipherBase64.trim(), "base64");
  if (raw.length < 29) {
    throw new Error("加密机器人密钥长度无效");
  }
  const nonce = raw.subarray(0, 12);
  const authTag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function nextMsgSeqSeed() {
  const timePart = Date.now() % 100_000_000;
  const random = crypto.randomInt(0, 65536);
  return (timePart ^ random) & 0xffff;
}

function sanitizeQqContent(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(QQ_FACE_TAG_RE, (tag) => {
      const m = tag.match(/ext="([^"]*)"/);
      if (m?.[1]) {
        try {
          const decoded = JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
          if (typeof decoded?.text === "string" && decoded.text.trim()) {
            return `[${decoded.text.trim()}]`;
          }
        } catch {}
      }
      return "[表情]";
    })
    .trim();
}

function sniffImageExt(buf) {
  if (!buf || buf.length < 3) return null;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return ".png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return ".jpg";
  }
  if (buf.length >= 6 && buf.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
    return ".gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return ".webp";
  }
  return null;
}

/** 按上限切分长回复，优先在段落与换行边界切开。 */
function chunkText(text, limit = MAX_TEXT_CHUNK) {
  if (typeof text !== "string" || !text) return [];
  const chars = Array.from(text);
  if (chars.length <= limit) return [text];
  const out = [];
  let start = 0;
  while (start < chars.length) {
    if (chars.length - start <= limit) {
      out.push(chars.slice(start).join(""));
      break;
    }
    const slice = chars.slice(start, start + limit).join("");
    let cut = slice.lastIndexOf("\n\n");
    if (cut < Math.floor(limit / 3)) cut = slice.lastIndexOf("\n");
    if (cut < Math.floor(limit / 3)) cut = slice.lastIndexOf(" ");
    if (cut < 1) {
      out.push(slice);
      start += limit;
    } else {
      const piece = slice.slice(0, cut).trimEnd();
      if (piece) out.push(piece);
      start += Array.from(slice.slice(0, cut)).length;
      while (start < chars.length && (chars[start] === "\n" || chars[start] === " ")) start++;
    }
  }
  return out.filter((s) => s.length > 0);
}

function maskAccount(accountId) {
  if (typeof accountId !== "string" || !accountId.trim()) return undefined;
  const trimmed = accountId.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= 4) return trimmed;
  return `${chars.slice(0, 4).join("")}…${chars.slice(-2).join("")}`;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    removeFileQuiet(tmp);
    throw err;
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function isValidGatewayUrl(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "wss:") return false;
    if (u.username || u.password) return false;
    return ALLOWED_GATEWAY_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

function normalizeMediaUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  return trimmed;
}

function isValidMediaUrl(raw) {
  const normalized = normalizeMediaUrl(raw);
  if (!normalized) return false;
  try {
    const u = new URL(normalized);
    if (u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== "443") return false;
    return ALLOWED_MEDIA_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

function isImageAttachment(att) {
  if (!att || typeof att !== "object") return false;
  const ct = typeof att.content_type === "string" ? att.content_type.toLowerCase() : "";
  if (ct.startsWith("image/")) return true;
  const fn = typeof att.filename === "string" ? att.filename : "";
  return IMAGE_FILENAME_RE.test(fn);
}

function isInsideDir(baseDir, filePath) {
  if (!baseDir || !filePath) return false;
  try {
    const realBase = fs.realpathSync(baseDir);
    const realTarget = fs.realpathSync(filePath);
    const rel = path.relative(realBase, realTarget);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function formatError(err) {
  if (!err) return "未知错误";
  if (typeof err === "string") return err;
  const parts = [];
  let cur = err;
  const seen = new Set();
  while (cur && !seen.has(cur) && parts.length < 4) {
    seen.add(cur);
    const msg = typeof cur.message === "string" && cur.message.trim() ? cur.message.trim() : "";
    const code = typeof cur.code === "string" && cur.code.trim() ? cur.code.trim() : "";
    const biz = typeof cur.bizCode === "number" ? `code=${cur.bizCode}` : "";
    const piece = [msg, code, biz].filter(Boolean).join(" / ");
    if (piece && !parts.includes(piece)) parts.push(piece);
    cur = cur.cause;
  }
  return parts.join(" ← ") || String(err);
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createTimeoutController(timeoutMs, outerSignal) {
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort(outerSignal.reason);
  if (outerSignal) {
    if (outerSignal.aborted) {
      ctrl.abort(outerSignal.reason);
    } else {
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }
  const timer = setTimeout(() => ctrl.abort(new Error(`请求超时（${timeoutMs}ms）`)), timeoutMs);
  return {
    signal: ctrl.signal,
    cleanup() {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    },
  };
}

function parseJsonBody(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function decodeWsMessageData(data) {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  if (data && typeof data.text === "function") {
    return await data.text();
  }
  return "";
}

function isInvalidCredentialsResponse(status, data, rawText = "") {
  if (status === 401 || status === 403) return true;
  const msg = `${data?.message || ""} ${data?.msg || ""} ${rawText || ""}`;
  return INVALID_CRED_MSG_RE.test(msg);
}

function isRetryableHttpError(err) {
  if (!err) return false;
  if (err.isInvalidCredentials) return false;
  if (typeof err.status === "number") {
    return err.status === 429 || err.status >= 500;
  }
  return !err.isBusinessError;
}

function isMarkdownRejection(err) {
  return (
    typeof err?.status === "number" &&
    err.status >= 400 &&
    err.status < 500 &&
    Number(err.bizCode) === MARKDOWN_REJECTION_CODE
  );
}

async function readResponseBytesCapped(res, maxBytes) {
  const cl = Number(res.headers?.get?.("content-length") || 0);
  if (Number.isFinite(cl) && cl > maxBytes) {
    try {
      await res.body?.cancel?.();
    } catch {}
    throw new Error(`图片超过大小限制（${Math.ceil(cl / (1024 * 1024))}MB）`);
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("图片超过大小限制");
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.length > maxBytes) {
    throw new Error("图片超过大小限制");
  }
  return buf;
}

class QqBridge {
  constructor(opts = {}) {
    this.dataDir = opts.dataDir || process.env.PRIMUS_CHANNEL_DATA_DIR || process.cwd();
    this.imagesDir = opts.imagesDir || process.env.PRIMUS_IMAGES_DIR || "";
    this.qrBaseUrl = (opts.qrBaseUrl || DEFAULT_QR_BASE_URL).replace(/\/+$/, "");
    this.tokenBaseUrl = (opts.tokenBaseUrl || DEFAULT_TOKEN_BASE_URL).replace(/\/+$/, "");
    this.apiBaseUrl = (opts.apiBaseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/, "");
    this.qrSource = opts.qrSource || DEFAULT_QR_SOURCE;
    this.fetchImpl = opts.fetchImpl || globalThis.fetch.bind(globalThis);
    this.WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket;
    this.emit = opts.emit || ((obj) => process.stdout.write(`${JSON.stringify(obj)}\n`));
    this.now = opts.now || (() => Date.now());

    this.qrPollIntervalMs = opts.qrPollIntervalMs ?? DEFAULT_QR_POLL_INTERVAL_MS;
    this.qrTimeoutMs = opts.qrTimeoutMs ?? DEFAULT_QR_TIMEOUT_MS;
    this.maxMissedAcks = opts.maxMissedAcks ?? DEFAULT_MAX_MISSED_ACKS;
    this.helloTimeoutMs = opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
    this.rateLimitDelayMs = opts.rateLimitDelayMs ?? DEFAULT_RATE_LIMIT_DELAY_MS;
    this.passiveTtlMs = opts.passiveTtlMs ?? PASSIVE_MSG_TTL_MS;
    this.pairingTtlMs = opts.pairingTtlMs ?? PAIRING_TTL_MS;
    this.reconnectBaseMs = opts.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.reconnectJitterMs = opts.reconnectJitterMs ?? DEFAULT_RECONNECT_JITTER_MS;
    this.mediaTimeoutMs = opts.mediaTimeoutMs ?? MEDIA_TIMEOUT_MS;
    this.uploadTimeoutMs = opts.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS;
    this.maxMediaBytes = opts.maxMediaBytes ?? MAX_MEDIA_BYTES;
    this.sendRetryDelayMs = opts.sendRetryDelayMs ?? DEFAULT_SEND_RETRY_DELAY_MS;
    this.allowAnyGatewayHost = opts.allowAnyGatewayHost === true;
    this.allowAnyMediaHost = opts.allowAnyMediaHost === true;

    this.credsPath = path.join(this.dataDir, "credentials.json");
    this.statePath = path.join(this.dataDir, "state.json");
    this.mediaDir = path.join(this.dataDir, "media");

    this.creds = null;
    this.state = emptyState();
    this.stopping = false;
    this.authAbort = null;
    this.gatewayAbort = null;
    this.socket = null;
    this.heartbeatTimer = null;
    this.sessionId = null;
    this.lastSeq = null;
    this.tokenCache = null; // { token, expiresAt }
    this.tokenPromise = null;
    this.markdownUnsupported = false;

    this.passiveRefs = new Map(); // conversationId -> { msgId, receivedAt, usedCount, seqSeed }
    this.pendingPairings = new Map();
    this.inflightMsgIds = new Set();
    this.pairAttempt = 0;
    this.failedPairAttempts = 0;
    this.outboundTail = Promise.resolve();
  }

  emitStatus(state, extra = {}) {
    this.emit({ type: "status", state, ...extra });
  }

  accountLabel() {
    if (this.creds?.ownerOpenId) return maskAccount(this.creds.ownerOpenId);
    if (this.creds?.appId) return maskAccount(this.creds.appId);
    return undefined;
  }

  loadLocal() {
    const saved = readJsonSafe(this.credsPath);
    if (
      saved &&
      typeof saved.appId === "string" &&
      saved.appId.trim() &&
      typeof saved.appSecret === "string" &&
      saved.appSecret.trim()
    ) {
      this.creds = {
        appId: saved.appId.trim(),
        appSecret: saved.appSecret.trim(),
        ownerOpenId: typeof saved.ownerOpenId === "string" ? saved.ownerOpenId.trim() : "",
        savedAt: typeof saved.savedAt === "string" ? saved.savedAt : "",
      };
    } else {
      this.creds = null;
    }

    const st = readJsonSafe(this.statePath);
    const diskSeen = Array.isArray(st?.seenIds) ? st.seenIds : [];
    this.state = {
      seenIds: mergeSeenIds(diskSeen, this.state.seenIds),
    };
  }

  saveCreds(creds) {
    writeJsonAtomic(this.credsPath, creds);
    this.creds = creds;
  }

  persistState() {
    try {
      writeJsonAtomic(this.statePath, this.state);
    } catch (err) {
      process.stderr.write(`[qq] 保存状态失败：${err?.message || err}\n`);
    }
  }

  markSeen(msgId) {
    if (!msgId || typeof msgId !== "string") return;
    if (!this.state.seenIds.includes(msgId)) {
      this.state.seenIds.push(msgId);
      if (this.state.seenIds.length > MAX_SEEN_IDS) {
        this.state.seenIds = this.state.seenIds.slice(-MAX_SEEN_IDS);
      }
      this.persistState();
    }
  }

  enqueueOutbound(task) {
    const run = this.outboundTail.then(task, task);
    this.outboundTail = run.catch(() => {});
    return run;
  }

  clearLocal() {
    this.creds = null;
    this.state = emptyState();
    this.sessionId = null;
    this.lastSeq = null;
    this.tokenCache = null;
    this.tokenPromise = null;
    this.markdownUnsupported = false;
    this.passiveRefs.clear();
    this.pendingPairings.clear();
    this.inflightMsgIds.clear();
    this.pairAttempt = 0;
    this.failedPairAttempts = 0;

    for (const p of [this.credsPath, this.statePath]) {
      try {
        fs.unlinkSync(p);
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
    }
    try {
      fs.rmSync(this.mediaDir, { recursive: true, force: true });
    } catch (err) {
      process.stderr.write(`[qq] 清理临时图片目录失败：${err?.message || err}\n`);
    }
  }

  expireSession(message = MSG_SESSION_EXPIRED) {
    this.creds = null;
    this.sessionId = null;
    this.lastSeq = null;
    this.tokenCache = null;
    this.tokenPromise = null;
    this.passiveRefs.clear();
    this.pendingPairings.clear();
    this.inflightMsgIds.clear();
    this.pairAttempt = 0;
    this.failedPairAttempts = 0;
    this.closeCurrentSocket("session expired");
    this.emitStatus("expired", { reason: "session", message });
    try {
      for (const p of [this.credsPath, this.statePath]) {
        try {
          fs.unlinkSync(p);
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
      }
      fs.rmSync(this.mediaDir, { recursive: true, force: true });
    } catch (err) {
      process.stderr.write(`[qq] 凭据失效后清理本地文件失败：${err?.message || err}\n`);
    }
  }

  async postJson(url, body, headers = {}, timeoutMs = HTTP_TIMEOUT_MS, outerSignal = null) {
    const ctrl = createTimeoutController(timeoutMs, outerSignal);
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": USER_AGENT,
          Connection: "close",
          ...headers,
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      return { ok: res.ok, status: res.status, data: parseJsonBody(text), text };
    } finally {
      ctrl.cleanup();
    }
  }

  async getJson(url, headers = {}, timeoutMs = HTTP_TIMEOUT_MS, outerSignal = null) {
    const ctrl = createTimeoutController(timeoutMs, outerSignal);
    try {
      const res = await this.fetchImpl(url, {
        method: "GET",
        redirect: "error",
        headers: {
          Accept: "application/json",
          "User-Agent": USER_AGENT,
          Connection: "close",
          ...headers,
        },
        signal: ctrl.signal,
      });
      const text = await res.text();
      return { ok: res.ok, status: res.status, data: parseJsonBody(text), text };
    } finally {
      ctrl.cleanup();
    }
  }

  async startWithSaved() {
    this.stopping = false;
    this.loadLocal();
    if (!this.creds) {
      this.emitStatus("disconnected");
      return;
    }
    this.emitStatus("connecting", {
      ...(this.creds.ownerOpenId ? { account: this.accountLabel() } : {}),
      message: MSG_RECONNECTING,
    });
    void this.runGatewayLoop();
  }

  async startAuth() {
    this.stopping = false;
    this.stopLoops();
    const abort = new AbortController();
    this.authAbort = abort;
    this.emitStatus("connecting", { message: "正在获取 QQ 机器人绑定二维码…" });

    try {
      const bindKey = crypto.randomBytes(32).toString("base64");
      const createRes = await this.postJson(
        `${this.qrBaseUrl}/lite/create_bind_task`,
        { key: bindKey },
        {},
        HTTP_TIMEOUT_MS,
        abort.signal,
      );
      if (abort.signal.aborted || this.stopping) return;
      if (!createRes.ok) {
        throw new Error(`创建 QQ 绑定任务失败（HTTP ${createRes.status}）`);
      }
      if (createRes.data?.retcode !== 0) {
        throw new Error(createRes.data?.msg || "创建 QQ 绑定任务失败");
      }
      const taskId =
        typeof createRes.data?.data?.task_id === "string" ? createRes.data.data.task_id.trim() : "";
      if (!taskId) {
        throw new Error("QQ 开放平台未返回绑定任务 ID");
      }

      const qrUrl = `${this.qrBaseUrl}/qqbot/openclaw/connect.html?task_id=${encodeURIComponent(taskId)}&source=${encodeURIComponent(this.qrSource)}&_wv=2`;
      this.emitStatus("qr", { qrUrl, message: MSG_QR_PROMPT });

      const startedAt = this.now();
      while (!abort.signal.aborted && !this.stopping) {
        if (this.now() - startedAt >= this.qrTimeoutMs) {
          this.emitStatus("expired", { reason: "qr", message: MSG_QR_EXPIRED });
          return;
        }
        await sleep(this.qrPollIntervalMs, abort.signal);
        if (abort.signal.aborted || this.stopping) return;

        let pollRes;
        try {
          pollRes = await this.postJson(
            `${this.qrBaseUrl}/lite/poll_bind_result`,
            { task_id: taskId },
            {},
            HTTP_TIMEOUT_MS,
            abort.signal,
          );
        } catch (err) {
          if (abort.signal.aborted || this.stopping) return;
          process.stderr.write(`[qq] 轮询绑定结果异常：${formatError(err)}\n`);
          continue;
        }

        if (!pollRes.ok) {
          if (pollRes.status === 429 || pollRes.status >= 500) continue;
          throw new Error(`查询扫码状态失败（HTTP ${pollRes.status}）`);
        }
        if (pollRes.data?.retcode !== 0) {
          throw new Error(pollRes.data?.msg || "查询扫码状态失败");
        }

        const status = Number(pollRes.data?.data?.status ?? BIND_STATUS.NONE);
        if (status === BIND_STATUS.COMPLETED) {
          const appId = String(pollRes.data?.data?.bot_appid ?? "").trim();
          const encryptedSecret = String(pollRes.data?.data?.bot_encrypt_secret ?? "").trim();
          const userOpenid = String(pollRes.data?.data?.user_openid ?? "").trim();
          if (!appId || !encryptedSecret) {
            throw new Error("扫码完成但未返回 QQ 机器人凭据");
          }
          const appSecret = decryptQqBindSecret(encryptedSecret, bindKey);
          if (!appSecret.trim()) {
            throw new Error("解密 QQ 机器人密钥为空");
          }
          this.clearLocal();
          this.saveCreds({
            appId,
            appSecret: appSecret.trim(),
            ownerOpenId: userOpenid,
            savedAt: new Date().toISOString(),
          });
          this.emitStatus("connecting", {
            ...(userOpenid ? { account: this.accountLabel() } : {}),
            message: MSG_RECONNECTING,
          });
          void this.runGatewayLoop();
          return;
        }
        if (status === BIND_STATUS.EXPIRED) {
          this.emitStatus("expired", { reason: "qr", message: MSG_QR_EXPIRED });
          return;
        }
      }
    } catch (err) {
      if (!abort.signal.aborted && !this.stopping) {
        this.emitStatus("error", { message: err?.message || "QQ 机器人连接失败" });
      }
    } finally {
      if (this.authAbort === abort) this.authAbort = null;
    }
  }

  async getAccessToken(forceRefresh = false, signal = null) {
    if (!this.creds?.appId || !this.creds?.appSecret) {
      throw new Error("未登录");
    }
    if (!forceRefresh && this.tokenCache) {
      const remaining = this.tokenCache.expiresAt - this.now();
      const margin = Math.min(TOKEN_REFRESH_MARGIN_MS, Math.max(0, remaining / 3));
      if (remaining > margin) {
        return this.tokenCache.token;
      }
    }
    if (forceRefresh) {
      this.tokenCache = null;
    }
    if (this.tokenPromise) {
      return this.tokenPromise;
    }

    const fetchPromise = (async () => {
      const res = await this.postJson(
        `${this.tokenBaseUrl}/app/getAppAccessToken`,
        { appId: this.creds.appId, clientSecret: this.creds.appSecret },
        {},
        HTTP_TIMEOUT_MS,
        signal,
      );
      if (!res.ok || !res.data?.access_token) {
        const err = new Error(
          res.data?.message || res.data?.msg || `获取 QQ AccessToken 失败（HTTP ${res.status}）`,
        );
        err.status = res.status;
        if (isInvalidCredentialsResponse(res.status, res.data, res.text)) {
          err.isInvalidCredentials = true;
        }
        throw err;
      }
      const expiresIn = Math.max(60, Number(res.data.expires_in) || 7200);
      const token = String(res.data.access_token).trim();
      this.tokenCache = { token, expiresAt: this.now() + expiresIn * 1000 };
      return token;
    })().finally(() => {
      if (this.tokenPromise === fetchPromise) {
        this.tokenPromise = null;
      }
    });

    this.tokenPromise = fetchPromise;
    return fetchPromise;
  }

  async apiRequest(method, apiPath, body = null, timeoutMs = HTTP_TIMEOUT_MS, signal = null) {
    const exec = async (forceRefresh) => {
      const token = await this.getAccessToken(forceRefresh, signal);
      const url = `${this.apiBaseUrl}${apiPath}`;
      const headers = { Authorization: `QQBot ${token}` };
      if (method === "GET") {
        return this.getJson(url, headers, timeoutMs, signal);
      }
      return this.postJson(url, body ?? {}, headers, timeoutMs, signal);
    };

    let res = await exec(false);
    if (res.status === 401) {
      this.tokenCache = null;
      res = await exec(true);
    }

    if (!res.ok) {
      const bizCode =
        typeof res.data?.code === "number"
          ? res.data.code
          : typeof res.data?.err_code === "number"
            ? res.data.err_code
            : undefined;
      const err = new Error(
        res.data?.message || `QQ API 请求失败（${apiPath}，HTTP ${res.status}）`,
      );
      err.status = res.status;
      err.bizCode = bizCode;
      if (res.status === 401 || res.status === 403) {
        err.isInvalidCredentials = res.status === 401;
      } else if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        err.isBusinessError = true;
      }
      throw err;
    }

    return res.data;
  }

  async fetchGatewayUrl(signal) {
    const data = await this.apiRequest("GET", "/gateway", null, HTTP_TIMEOUT_MS, signal);
    const url = typeof data?.url === "string" ? data.url.trim() : "";
    const valid = this.allowAnyGatewayHost
      ? url.startsWith("wss://") || url.startsWith("ws://")
      : isValidGatewayUrl(url);
    if (!valid) {
      throw new Error("QQ 开放平台返回了无效的网关地址");
    }
    return url;
  }

  clearHeartbeatTimer() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  closeCurrentSocket(reason = "closed") {
    this.clearHeartbeatTimer();
    const ws = this.socket;
    this.socket = null;
    if (!ws) return;
    try {
      if (ws.readyState === 0 || ws.readyState === 1) {
        ws.close(1000, reason);
      }
    } catch {}
  }

  computeReconnectDelay(attempt) {
    const exp = this.reconnectBaseMs * 2 ** Math.min(Math.max(0, attempt - 1), 6);
    const jitter =
      this.reconnectJitterMs > 0 ? Math.floor(Math.random() * this.reconnectJitterMs) : 0;
    return Math.min(exp + jitter, this.reconnectMaxMs);
  }

  async runGatewayLoop() {
    if (this.gatewayAbort) this.gatewayAbort.abort();
    const abort = new AbortController();
    this.gatewayAbort = abort;

    let consecutiveFailures = 0;
    let consecutive4004 = 0;
    let reportedOnline = false;
    let degraded = false;

    const isActive = () =>
      !abort.signal.aborted &&
      !this.stopping &&
      this.gatewayAbort === abort &&
      Boolean(this.creds?.appId) &&
      Boolean(this.creds?.appSecret);

    const emitOnline = () => {
      if (this.creds?.ownerOpenId) {
        this.emitStatus("connected", { account: this.accountLabel() });
      } else {
        if (this.pairAttempt < 1) this.pairAttempt = 1;
        this.emitStatus("need_pin", {
          attempt: this.pairAttempt,
          message: MSG_NEED_PAIR,
        });
      }
    };

    while (isActive()) {
      let accessToken;
      let gatewayUrl;
      try {
        accessToken = await this.getAccessToken(false, abort.signal);
        gatewayUrl = await this.fetchGatewayUrl(abort.signal);
      } catch (err) {
        if (!isActive()) return;
        if (err?.isInvalidCredentials) {
          this.expireSession();
          return;
        }
        consecutiveFailures++;
        if (consecutiveFailures >= CONNECT_FAILURE_THRESHOLD && !degraded) {
          degraded = true;
          this.emitStatus("error", {
            ...(this.creds?.ownerOpenId ? { account: this.accountLabel() } : {}),
            message: `QQ 连接异常，正在自动重试（${formatError(err)}）`,
          });
        }
        await sleep(this.computeReconnectDelay(consecutiveFailures), abort.signal);
        continue;
      }

      if (!isActive()) return;

      const outcome = await this.runSocketSession(
        gatewayUrl,
        accessToken,
        abort.signal,
        isActive,
        () => {
          consecutiveFailures = 0;
          consecutive4004 = 0;
          if (!reportedOnline || degraded) {
            reportedOnline = true;
            degraded = false;
            emitOnline();
          }
        },
      );

      if (!isActive()) return;

      if (outcome.fatalIntentError) {
        this.emitStatus("error", {
          ...(this.creds?.ownerOpenId ? { account: this.accountLabel() } : {}),
          message: MSG_INTENT_ERROR,
        });
        return;
      }

      if (outcome.authFailed) {
        this.sessionId = null;
        this.lastSeq = null;
        this.tokenCache = null;
        consecutive4004++;
        if (consecutive4004 >= 2) {
          this.expireSession();
          return;
        }
        await sleep(this.reconnectBaseMs, abort.signal);
        continue;
      }

      if (outcome.immediateReconnect) {
        continue;
      }

      if (outcome.rateLimited) {
        await sleep(this.rateLimitDelayMs, abort.signal);
        continue;
      }

      consecutiveFailures++;
      if (consecutiveFailures >= CONNECT_FAILURE_THRESHOLD && !degraded) {
        degraded = true;
        this.emitStatus("error", {
          ...(this.creds?.ownerOpenId ? { account: this.accountLabel() } : {}),
          message: `QQ 连接异常，正在自动重试（${formatError(outcome.error || "连接已断开")}）`,
        });
      }
      await sleep(this.computeReconnectDelay(consecutiveFailures), abort.signal);
    }
  }

  runSocketSession(gatewayUrl, accessToken, signal, isActive, onReady) {
    return new Promise((resolve) => {
      if (!isActive()) {
        resolve({ immediateReconnect: false, authFailed: false });
        return;
      }

      let ws;
      try {
        ws = new this.WebSocketImpl(gatewayUrl);
      } catch (err) {
        resolve({ immediateReconnect: false, authFailed: false, error: err });
        return;
      }

      this.socket = ws;
      let settled = false;
      let immediateReconnect = false;
      let authFailed = false;
      let rateLimited = false;
      let fatalIntentError = false;
      let lastError = null;
      let missedAcks = 0;
      let helloReceived = false;
      let helloTimer = null;

      const clearHelloTimer = () => {
        if (helloTimer) {
          clearTimeout(helloTimer);
          helloTimer = null;
        }
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        clearHelloTimer();
        this.clearHeartbeatTimer();
        signal?.removeEventListener("abort", onAbort);
        if (this.socket === ws) this.socket = null;
        resolve({
          immediateReconnect,
          authFailed,
          rateLimited,
          fatalIntentError,
          error: lastError,
        });
      };

      const onAbort = () => {
        try {
          ws.close(1000, "aborted");
        } catch {}
        finish();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const sendWs = (payload) => {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify(payload));
        }
      };

      const startHeartbeat = (intervalMs) => {
        this.clearHeartbeatTimer();
        const safeInterval = Math.max(50, Number(intervalMs) || 41250);
        missedAcks = 0;
        this.heartbeatTimer = setInterval(() => {
          if (!isActive() || this.socket !== ws) {
            this.clearHeartbeatTimer();
            return;
          }
          if (missedAcks >= this.maxMissedAcks) {
            lastError = new Error("QQ 网关心跳超时");
            try {
              ws.close(4000, "heartbeat timeout");
            } catch {}
            finish();
            return;
          }
          missedAcks++;
          try {
            sendWs({ op: GATEWAY_OP.HEARTBEAT, d: this.lastSeq });
          } catch (err) {
            lastError = err;
            try {
              ws.close(4000, "heartbeat send error");
            } catch {}
            finish();
          }
        }, safeInterval);
        if (typeof this.heartbeatTimer.unref === "function") {
          this.heartbeatTimer.unref();
        }
      };

      ws.addEventListener("open", () => {
        if (!isActive() || this.socket !== ws) {
          try {
            ws.close(1000, "stale");
          } catch {}
          finish();
          return;
        }
        helloTimer = setTimeout(() => {
          if (!helloReceived && !settled) {
            lastError = new Error("等待 QQ 网关 HELLO 超时");
            try {
              ws.close(4000, "hello timeout");
            } catch {}
            finish();
          }
        }, this.helloTimeoutMs);
        if (typeof helloTimer.unref === "function") {
          helloTimer.unref();
        }
      });

      ws.addEventListener("message", (event) => {
        if (!isActive() || this.socket !== ws) return;
        void (async () => {
          const raw = await decodeWsMessageData(event?.data);
          if (!raw.trim()) return;
          let payload;
          try {
            payload = JSON.parse(raw);
          } catch {
            return;
          }
          if (!payload || typeof payload !== "object") return;
          const { op, d, s, t } = payload;

          if (typeof s === "number") {
            this.lastSeq = s;
          }

          switch (op) {
            case GATEWAY_OP.HELLO:
              helloReceived = true;
              clearHelloTimer();
              if (this.sessionId && this.lastSeq !== null) {
                sendWs({
                  op: GATEWAY_OP.RESUME,
                  d: {
                    token: `QQBot ${accessToken}`,
                    session_id: this.sessionId,
                    seq: this.lastSeq,
                  },
                });
              } else {
                sendWs({
                  op: GATEWAY_OP.IDENTIFY,
                  d: {
                    token: `QQBot ${accessToken}`,
                    intents: INTENT_GROUP_AND_C2C,
                    shard: [0, 1],
                  },
                });
              }
              startHeartbeat(d?.heartbeat_interval);
              break;

            case GATEWAY_OP.HEARTBEAT_ACK:
              missedAcks = 0;
              break;

            case GATEWAY_OP.DISPATCH:
              if (t === "READY") {
                if (typeof d?.session_id === "string" && d.session_id.trim()) {
                  this.sessionId = d.session_id.trim();
                }
                onReady();
              } else if (t === "RESUMED") {
                onReady();
              } else if (t === "C2C_MESSAGE_CREATE") {
                await this.handleC2cMessage(d, signal, isActive);
              }
              break;

            case GATEWAY_OP.RECONNECT:
              immediateReconnect = true;
              try {
                ws.close(1000, "server reconnect");
              } catch {}
              finish();
              break;

            case GATEWAY_OP.INVALID_SESSION:
              if (!d) {
                this.sessionId = null;
                this.lastSeq = null;
                this.tokenCache = null;
              }
              immediateReconnect = true;
              try {
                ws.close(1000, "invalid session");
              } catch {}
              finish();
              break;

            default:
              break;
          }
        })().catch((err) => {
          process.stderr.write(`[qq] 处理网关帧失败：${formatError(err)}\n`);
        });
      });

      ws.addEventListener("error", (event) => {
        lastError = event?.error || new Error(event?.message || "WebSocket 连接错误");
      });

      ws.addEventListener("close", (event) => {
        const code = Number(event?.code || 0);
        if (code === GATEWAY_CLOSE.AUTH_FAILED) {
          authFailed = true;
          lastError = new Error("QQ 网关认证失败（4004）");
        } else if (
          code === GATEWAY_CLOSE.INVALID_SESSION ||
          code === GATEWAY_CLOSE.SEQ_OUT_OF_RANGE ||
          code === GATEWAY_CLOSE.SESSION_TIMEOUT
        ) {
          this.sessionId = null;
          this.lastSeq = null;
          immediateReconnect = true;
        } else if (code === GATEWAY_CLOSE.RATE_LIMITED) {
          rateLimited = true;
          lastError = new Error("QQ 网关连接过于频繁（4008）");
        } else if (
          code === GATEWAY_CLOSE.INSUFFICIENT_INTENTS ||
          code === GATEWAY_CLOSE.DISALLOWED_INTENTS
        ) {
          fatalIntentError = true;
          lastError = new Error(MSG_INTENT_ERROR);
        } else if (!immediateReconnect && !lastError && code && code !== 1000) {
          lastError = new Error(`WebSocket 关闭（${code}）`);
        }
        finish();
      });
    });
  }

  pruneExpiredPairings() {
    const now = this.now();
    for (const [code, entry] of this.pendingPairings.entries()) {
      if (!entry || entry.expiresAt <= now) {
        this.pendingPairings.delete(code);
      }
    }
  }

  generatePairingCode() {
    for (let i = 0; i < 10; i++) {
      const code = String(crypto.randomInt(100000, 1000000));
      if (!this.pendingPairings.has(code)) return code;
    }
    return String(crypto.randomInt(100000, 1000000));
  }

  async handleUnboundDm(senderOpenId, msgId) {
    if (msgId && this.state.seenIds.includes(msgId)) return;
    this.pruneExpiredPairings();
    const code = this.generatePairingCode();
    while (this.pendingPairings.size >= MAX_PENDING_PAIRINGS) {
      const oldestKey = this.pendingPairings.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingPairings.delete(oldestKey);
    }
    const entry = {
      senderOpenId,
      msgId: msgId || "",
      expiresAt: this.now() + this.pairingTtlMs,
    };
    this.pendingPairings.set(code, entry);
    this.markSeen(msgId);

    const replyText = `乾元本人绑定配对码：${code}（5 分钟内有效）。请在电脑端乾元窗口输入此配对码完成绑定。`;
    void this.enqueueOutbound(() =>
      this.sendPlainText(senderOpenId, replyText, msgId, nextMsgSeqSeed()),
    ).catch((err) => {
      process.stderr.write(`[qq] 发送配对码回复失败：${formatError(err)}\n`);
    });
  }

  async handleAuthSubmit(rawCode) {
    if (!this.creds?.appId || !this.creds?.appSecret || this.creds.ownerOpenId) {
      return;
    }
    const code = typeof rawCode === "string" ? rawCode.trim() : "";
    this.pruneExpiredPairings();
    const entry = code ? this.pendingPairings.get(code) : null;

    if (entry && entry.expiresAt > this.now()) {
      const nextCreds = {
        ...this.creds,
        ownerOpenId: entry.senderOpenId,
        savedAt: new Date().toISOString(),
      };
      try {
        this.saveCreds(nextCreds);
      } catch (err) {
        process.stderr.write(`[qq] 保存绑定凭据失败：${formatError(err)}\n`);
        this.pairAttempt = Math.max(1, this.pairAttempt) + 1;
        this.emitStatus("need_pin", {
          attempt: this.pairAttempt,
          message: `保存绑定凭据失败（${formatError(err)}），请重试`,
        });
        return;
      }
      this.pendingPairings.clear();
      this.failedPairAttempts = 0;
      this.emitStatus("connected", { account: this.accountLabel() });
      void this.enqueueOutbound(() =>
        this.sendPlainText(entry.senderOpenId, MSG_PAIR_CONFIRMED, entry.msgId, nextMsgSeqSeed()),
      ).catch((err) => {
        process.stderr.write(`[qq] 发送绑定确认失败：${formatError(err)}\n`);
      });
      return;
    }

    this.pairAttempt = Math.max(1, this.pairAttempt) + 1;
    this.failedPairAttempts++;
    if (this.failedPairAttempts >= MAX_FAILED_PAIR_ATTEMPTS) {
      this.pendingPairings.clear();
      this.failedPairAttempts = 0;
      this.emitStatus("need_pin", {
        attempt: this.pairAttempt,
        message: MSG_PAIR_RATE_LIMITED,
      });
      return;
    }
    this.emitStatus("need_pin", {
      attempt: this.pairAttempt,
      message: `${MSG_PAIR_INVALID}（第 ${this.failedPairAttempts} 次）`,
    });
  }

  async downloadInboundImage(rawUrl, signal) {
    const normalized = normalizeMediaUrl(rawUrl);
    const validateUrl = (u) => {
      if (this.allowAnyMediaHost) {
        const parsed = new URL(u);
        return parsed.protocol === "https:" || parsed.protocol === "http:";
      }
      return isValidMediaUrl(u);
    };
    if (!normalized || !validateUrl(normalized)) {
      throw new Error("图片下载地址不在允许的 QQ 媒体域名内");
    }

    let currentUrl = normalized;
    let res;
    const ctrl = createTimeoutController(this.mediaTimeoutMs, signal);
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        res = await this.fetchImpl(currentUrl, {
          method: "GET",
          redirect: "manual",
          headers: { "User-Agent": USER_AGENT, Connection: "close" },
          signal: ctrl.signal,
        });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers?.get?.("location");
          try {
            await res.body?.cancel?.();
          } catch {}
          if (!loc || hop === MAX_REDIRECTS) {
            throw new Error(`图片下载重定向异常（HTTP ${res.status}）`);
          }
          const nextUrl = new URL(loc, currentUrl).href;
          if (!validateUrl(nextUrl)) {
            throw new Error("图片下载重定向到未允许的域名");
          }
          currentUrl = nextUrl;
          continue;
        }
        break;
      }
      if (!res?.ok) {
        try {
          await res?.body?.cancel?.();
        } catch {}
        throw new Error(`下载图片失败（HTTP ${res?.status ?? "unknown"}）`);
      }
      const buf = await readResponseBytesCapped(res, this.maxMediaBytes);
      const ext = sniffImageExt(buf);
      if (!ext) {
        throw new Error("不支持的图片格式");
      }
      fs.mkdirSync(this.mediaDir, { recursive: true });
      const filePath = path.join(
        this.mediaDir,
        `img-${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`,
      );
      fs.writeFileSync(filePath, buf, { mode: 0o600 });
      return filePath;
    } finally {
      ctrl.cleanup();
    }
  }

  async handleC2cMessage(ev, signal, isActive) {
    if (!ev || typeof ev !== "object") return;
    const senderOpenId =
      typeof ev.author?.user_openid === "string" ? ev.author.user_openid.trim() : "";
    if (!senderOpenId) return;
    const msgId = typeof ev.id === "string" ? ev.id.trim() : "";

    if (msgId && (this.state.seenIds.includes(msgId) || this.inflightMsgIds.has(msgId))) {
      return;
    }

    if (!this.creds?.ownerOpenId) {
      await this.handleUnboundDm(senderOpenId, msgId);
      return;
    }
    if (senderOpenId !== this.creds.ownerOpenId) return;

    if (msgId) this.inflightMsgIds.add(msgId);
    const savedImages = [];
    try {
      const text = sanitizeQqContent(ev.content);
      const attachments = Array.isArray(ev.attachments) ? ev.attachments : [];
      const imageAtts = attachments.filter(isImageAttachment).slice(0, MAX_INBOUND_IMAGES);
      const hasNonImageAtts = attachments.length > imageAtts.length;

      let imageFailures = 0;
      for (const att of imageAtts) {
        if (!isActive()) {
          for (const p of savedImages) removeFileQuiet(p);
          return;
        }
        try {
          const saved = await this.downloadInboundImage(att.url, signal);
          savedImages.push(saved);
        } catch (err) {
          imageFailures++;
          process.stderr.write(`[qq] 入站图片下载失败：${formatError(err)}\n`);
        }
      }

      if (!isActive()) {
        for (const p of savedImages) removeFileQuiet(p);
        return;
      }

      if (!text && savedImages.length === 0) {
        this.markSeen(msgId);
        const notice = imageFailures > 0 && !hasNonImageAtts ? MSG_IMAGE_FAILED : MSG_UNSUPPORTED;
        void this.enqueueOutbound(() =>
          this.sendPlainText(senderOpenId, notice, msgId, nextMsgSeqSeed()),
        ).catch((err) => {
          process.stderr.write(`[qq] 发送提示失败：${formatError(err)}\n`);
        });
        return;
      }

      if (msgId) {
        this.passiveRefs.set(senderOpenId, {
          msgId,
          receivedAt: this.now(),
          usedCount: 0,
          seqSeed: nextMsgSeqSeed(),
        });
      }

      this.markSeen(msgId);
      const inbound = {
        type: "inbound",
        conversationId: senderOpenId,
        text,
        images: savedImages,
        source: "QQ",
        untrusted: true,
      };
      if (imageFailures > 0) {
        inbound.imageFailures = imageFailures;
      }
      this.emit(inbound);
    } catch (err) {
      for (const p of savedImages) removeFileQuiet(p);
      throw err;
    } finally {
      if (msgId) this.inflightMsgIds.delete(msgId);
    }
  }

  takePassiveSlot(conversationId) {
    const ref = this.passiveRefs.get(conversationId);
    if (!ref) return { msgId: undefined, msgSeq: nextMsgSeqSeed() };
    if (this.now() - ref.receivedAt > this.passiveTtlMs || ref.usedCount >= PASSIVE_C2C_LIMIT) {
      return { msgId: undefined, msgSeq: nextMsgSeqSeed() };
    }
    const msgSeq = (ref.seqSeed + ref.usedCount) & 0xffff;
    ref.usedCount += 1;
    return { msgId: ref.msgId, msgSeq };
  }

  async withSendRetry(fn) {
    let lastErr;
    for (let attempt = 0; attempt < SEND_RETRY_ATTEMPTS; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (err?.isInvalidCredentials) {
          this.expireSession();
          throw err;
        }
        if (!isRetryableHttpError(err) || attempt === SEND_RETRY_ATTEMPTS - 1 || this.stopping) {
          throw err;
        }
        await sleep(this.sendRetryDelayMs * (attempt + 1));
      }
    }
    throw lastErr;
  }

  async sendPlainText(openid, content, msgId, msgSeq) {
    const body = {
      content,
      msg_type: 0,
      msg_seq: msgSeq,
      ...(msgId ? { msg_id: msgId } : {}),
    };
    return this.withSendRetry(() =>
      this.apiRequest("POST", `/v2/users/${encodeURIComponent(openid)}/messages`, body),
    );
  }

  async sendMarkdownOrPlain(openid, content, msgId, msgSeq) {
    if (!this.markdownUnsupported) {
      try {
        const mdBody = {
          markdown: { content },
          msg_type: 2,
          msg_seq: msgSeq,
          ...(msgId ? { msg_id: msgId } : {}),
        };
        return await this.withSendRetry(() =>
          this.apiRequest("POST", `/v2/users/${encodeURIComponent(openid)}/messages`, mdBody),
        );
      } catch (err) {
        if (!isMarkdownRejection(err)) throw err;
        this.markdownUnsupported = true;
        process.stderr.write("[qq] 当前机器人未开通 Markdown 消息权限，自动降级为纯文本回复\n");
      }
    }
    return this.sendPlainText(openid, content, msgId, msgSeq);
  }

  async setTyping(conversationId, active) {
    if (!active || !conversationId || !this.creds?.appId || !this.creds?.appSecret) return;
    const ref = this.passiveRefs.get(conversationId);
    if (!ref || this.now() - ref.receivedAt > this.passiveTtlMs) return;
    try {
      await this.apiRequest("POST", `/v2/users/${encodeURIComponent(conversationId)}/messages`, {
        msg_type: 6,
        input_notify: { input_type: 1, input_second: 60 },
        msg_id: ref.msgId,
        msg_seq: nextMsgSeqSeed(),
      });
    } catch (err) {
      process.stderr.write(`[qq] 发送输入状态失败：${formatError(err)}\n`);
    }
  }

  async sendImage(openid, imagePath) {
    let raw;
    try {
      const st = fs.lstatSync(imagePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > this.maxMediaBytes) {
        return;
      }
      const inAllowed =
        isInsideDir(this.imagesDir, imagePath) || isInsideDir(this.dataDir, imagePath);
      if (!inAllowed) return;
      raw = fs.readFileSync(imagePath);
      if (!sniffImageExt(raw)) return;
    } catch {
      return;
    }

    const uploadRes = await this.withSendRetry(() =>
      this.apiRequest(
        "POST",
        `/v2/users/${encodeURIComponent(openid)}/files`,
        {
          file_type: 1,
          file_data: raw.toString("base64"),
          srv_send_msg: false,
        },
        this.uploadTimeoutMs,
      ),
    );
    const fileInfo = typeof uploadRes?.file_info === "string" ? uploadRes.file_info.trim() : "";
    if (!fileInfo) {
      throw new Error("QQ 媒体上传未返回 file_info");
    }

    const { msgId, msgSeq } = this.takePassiveSlot(openid);
    await this.withSendRetry(() =>
      this.apiRequest("POST", `/v2/users/${encodeURIComponent(openid)}/messages`, {
        msg_type: 7,
        media: { file_info: fileInfo },
        msg_seq: msgSeq,
        ...(msgId ? { msg_id: msgId } : {}),
      }),
    );
  }

  async sendReply(conversationId, text, images = []) {
    if (!this.creds?.appId || !this.creds?.appSecret) {
      process.stderr.write("[qq] send_reply 跳过：未登录\n");
      return;
    }
    const targetId =
      typeof conversationId === "string" && conversationId.trim()
        ? conversationId.trim()
        : this.creds.ownerOpenId;
    if (!targetId) {
      process.stderr.write("[qq] send_reply 跳过：缺少目标用户 OpenID\n");
      return;
    }

    const normalized = typeof text === "string" ? text.replace(/\r\n/g, "\n").trim() : "";
    const chunks = chunkText(normalized, MAX_TEXT_CHUNK);

    for (const chunk of chunks) {
      const { msgId, msgSeq } = this.takePassiveSlot(targetId);
      await this.sendMarkdownOrPlain(targetId, chunk, msgId, msgSeq);
    }

    for (const imagePath of Array.isArray(images) ? images : []) {
      if (typeof imagePath === "string" && imagePath) {
        await this.sendImage(targetId, imagePath);
      }
    }
  }

  stopLoops() {
    if (this.authAbort) {
      this.authAbort.abort();
      this.authAbort = null;
    }
    if (this.gatewayAbort) {
      this.gatewayAbort.abort();
      this.gatewayAbort = null;
    }
    this.closeCurrentSocket("stopped");
  }

  async logout() {
    this.stopping = true;
    this.closeCurrentSocket("logout");
    try {
      this.clearLocal();
    } catch (err) {
      this.stopping = false;
      this.emitStatus("error", { message: err?.message || "清理本地凭据失败" });
      throw err;
    }
    this.emitStatus("disconnected");
  }

  async handleCommand(cmd) {
    if (!cmd || typeof cmd.type !== "string") return;
    switch (cmd.type) {
      case "start":
        await this.startWithSaved();
        break;
      case "auth_start":
        void this.startAuth();
        break;
      case "auth_submit":
        await this.handleAuthSubmit(cmd.code);
        break;
      case "typing":
        await this.enqueueOutbound(() => this.setTyping(cmd.conversationId, cmd.active === true));
        break;
      case "send_reply":
        try {
          await this.enqueueOutbound(() =>
            this.sendReply(cmd.conversationId, cmd.text, cmd.images),
          );
        } catch (err) {
          process.stderr.write(`[qq] send_reply 失败：${formatError(err)}\n`);
        }
        break;
      case "logout":
        this.stopLoops();
        await this.enqueueOutbound(() => this.logout());
        break;
      case "stop":
        this.stopping = true;
        this.stopLoops();
        break;
      default:
        break;
    }
  }
}

function runCli() {
  enableEnvProxy();
  const bridge = new QqBridge();
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const cmd = JSON.parse(trimmed);
      void bridge.handleCommand(cmd).catch((err) => {
        process.stderr.write(`[qq] 命令处理失败：${formatError(err)}\n`);
      });
    } catch {}
  });
  rl.on("close", () => {
    bridge.stopping = true;
    bridge.stopLoops();
    process.exit(0);
  });
}

if (require.main === module) {
  runCli();
}

module.exports = {
  BIND_STATUS,
  GATEWAY_CLOSE,
  GATEWAY_OP,
  INTENT_GROUP_AND_C2C,
  MARKDOWN_REJECTION_CODE,
  QqBridge,
  chunkText,
  decryptQqBindSecret,
  enableEnvProxy,
  formatError,
  isImageAttachment,
  isMarkdownRejection,
  isValidGatewayUrl,
  isValidMediaUrl,
  maskAccount,
  mergeSeenIds,
  normalizeMediaUrl,
  sanitizeQqContent,
  sniffImageExt,
};
