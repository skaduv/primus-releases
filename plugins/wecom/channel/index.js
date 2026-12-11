// 乾元企业微信智能机器人渠道插件（官方扫码注册 + WebSocket 长连接，仅支持私聊文字与图片，凭据明文保存在 PRIMUS_CHANNEL_DATA_DIR）。
// 零第三方依赖，直接由内置 Node.js 24 运行；通过 stdin/stdout JSONL 与薄壳 ChannelHost 通信。

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const readline = require("node:readline");

const DEFAULT_QR_BASE_URL = "https://work.weixin.qq.com";
const DEFAULT_WS_URL = "wss://openws.work.weixin.qq.com";
const DEFAULT_QR_SOURCE = "primus";

const WS_CMD = Object.freeze({
  SUBSCRIBE: "aibot_subscribe",
  HEARTBEAT: "ping",
  RESPONSE: "aibot_respond_msg",
  SEND_MSG: "aibot_send_msg",
  UPLOAD_MEDIA_INIT: "aibot_upload_media_init",
  UPLOAD_MEDIA_CHUNK: "aibot_upload_media_chunk",
  UPLOAD_MEDIA_FINISH: "aibot_upload_media_finish",
  CALLBACK: "aibot_msg_callback",
  EVENT_CALLBACK: "aibot_event_callback",
});

const MAX_TEXT_CHUNK = 4000;
const MAX_SEEN_IDS = 500;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_INBOUND_IMAGES = 4;
const MAX_UPLOAD_CHUNKS = 100;
const UPLOAD_CHUNK_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;

const HTTP_TIMEOUT_MS = 15000;
const MEDIA_TIMEOUT_MS = 30000;
const DEFAULT_QR_POLL_INTERVAL_MS = 3000;
const DEFAULT_QR_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30000;
const DEFAULT_MAX_MISSED_PONGS = 2;
const DEFAULT_REPLY_ACK_TIMEOUT_MS = 10000;
const DEFAULT_AUTH_TIMEOUT_MS = 15000;
const DEFAULT_PASSIVE_TTL_MS = 4 * 60 * 1000;

const PAIRING_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_PAIRINGS = 20;
const MAX_FAILED_PAIR_ATTEMPTS = 5;

const CONNECT_FAILURE_THRESHOLD = 3;
const DEFAULT_MAX_AUTH_FAILURES = 3;
const DEFAULT_RECONNECT_BASE_MS = 1000;
const DEFAULT_RECONNECT_MAX_MS = 60000;
const DEFAULT_RECONNECT_JITTER_MS = 1000;
const SEND_RETRY_ATTEMPTS = 3;
const DEFAULT_SEND_RETRY_DELAY_MS = 500;

const ALLOWED_WECOM_MEDIA_HOST_RE = /(?:^|\.)(?:qq\.com|qpic\.cn|myqcloud\.com|tencentcos\.com)$/i;
const INVALID_CRED_ERRCODE_SET = new Set([40001, 40013, 40014, 41001, 42001, 48002, 84001, 84002]);
const INVALID_CRED_MSG_RE =
  /invalid.*(?:secret|bot|credential|auth)|secret.*invalid|bot.*not.*exist|auth.*fail|unauthorized/i;

const MSG_RECONNECTING = "正在连接企业微信…";
const MSG_QR_PROMPT = "请使用手机企业微信扫码，一键创建或绑定智能机器人";
const MSG_QR_EXPIRED = "二维码已过期，请刷新二维码";
const MSG_AUTH_FAILED = "授权失败，请重新扫码";
const MSG_SESSION_EXPIRED = "企业微信机器人凭据已失效，请重新扫码连接";
const MSG_KICKED =
  "企业微信机器人已在其他设备建立连接，当前连接已断开，请确认无其他客户端占用后点击重新连接";
const MSG_NEED_PAIR =
  "机器人已连接！请在企业微信私聊该机器人发送任意消息获取 6 位配对码，并填入下方完成本人绑定";
const MSG_PAIR_INVALID = "配对码错误或已过期，请在企业微信私聊机器人获取新的 6 位配对码后重试";
const MSG_PAIR_RATE_LIMITED =
  "配对码错误次数过多，已清除待配对记录，请在企业微信重新私聊机器人获取新的 6 位配对码";
const MSG_PAIR_CONFIRMED = "绑定成功！现在可以直接在这里与乾元对话了。";
const MSG_UNSUPPORTED = "暂只支持文字和图片消息。";
const MSG_IMAGE_FAILED = "图片接收失败，请重新发送。";
const MSG_THINKING = "正在思考中…";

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
      process.stderr.write(`[wecom] 清理临时文件失败：${err?.message || err}\n`);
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
    process.stderr.write(`[wecom] 启用系统代理失败：${err?.message || err}\n`);
    return false;
  }
}

function defaultPlatformCode(platform = process.platform) {
  if (platform === "win32") return 2;
  if (platform === "linux") return 3;
  return 1;
}

function generateReqId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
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

/** 使用 AES-256-CBC（32 字节块 PKCS#7 填充）解密企业微信智能机器人媒体文件。 */
function decryptWecomFile(encryptedBuffer, aesKey) {
  if (!Buffer.isBuffer(encryptedBuffer) && !(encryptedBuffer instanceof Uint8Array)) {
    throw new Error("加密数据格式无效");
  }
  const cipherBuf = Buffer.isBuffer(encryptedBuffer)
    ? encryptedBuffer
    : Buffer.from(encryptedBuffer);
  if (cipherBuf.length === 0) {
    throw new Error("加密数据为空");
  }
  const trimmedKey = typeof aesKey === "string" ? aesKey.trim() : "";
  if (!trimmedKey) {
    throw new Error("缺少 aeskey");
  }
  const paddedKey = trimmedKey.endsWith("=") ? trimmedKey : `${trimmedKey}=`;
  let key = Buffer.from(trimmedKey, "base64");
  if (key.length !== 32) {
    key = Buffer.from(paddedKey, "base64");
  }
  if (key.length !== 32) {
    throw new Error(`aeskey 长度无效（期望 32 字节，实际 ${key.length} 字节）`);
  }
  const iv = key.subarray(0, 16);
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  if (decrypted.length === 0) {
    throw new Error("解密结果为空");
  }
  const padLen = decrypted[decrypted.length - 1];
  if (padLen < 1 || padLen > 32 || padLen > decrypted.length) {
    throw new Error(`PKCS#7 填充值无效：${padLen}`);
  }
  for (let i = decrypted.length - padLen; i < decrypted.length; i++) {
    if (decrypted[i] !== padLen) {
      throw new Error("PKCS#7 填充字节不一致");
    }
  }
  return decrypted.subarray(0, decrypted.length - padLen);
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
  const at = trimmed.indexOf("@");
  const head = at > 0 ? trimmed.slice(0, at) : trimmed;
  const chars = Array.from(head);
  if (chars.length <= 4) return head;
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

function isValidQrAuthUrl(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    return (
      u.protocol === "https:" &&
      u.hostname.toLowerCase() === "work.weixin.qq.com" &&
      (!u.port || u.port === "443") &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}

function isValidMediaUrl(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== "443") return false;
    return ALLOWED_WECOM_MEDIA_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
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
    const errcode =
      typeof cur.errcode === "number" && cur.errcode !== 0 ? `errcode=${cur.errcode}` : "";
    const piece = [msg, code, errcode].filter(Boolean).join(" / ");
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

function sanitizeWsJson(raw) {
  if (typeof raw !== "string") return "";
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    // 剔除企业微信帧中偶发出现的非法控制字符（保留 \t=9 与 \n=10）
    if ((code >= 0 && code <= 8) || (code >= 11 && code <= 31)) continue;
    out += raw[i];
  }
  return out;
}

function isInvalidCredentialsError(errcode, errmsg) {
  if (typeof errcode === "number" && INVALID_CRED_ERRCODE_SET.has(errcode)) return true;
  if (typeof errmsg === "string" && INVALID_CRED_MSG_RE.test(errmsg)) return true;
  return false;
}

function isRetryableWsError(err) {
  if (!err) return false;
  if (err.isBusinessError) return false;
  return true;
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

/** 从企业微信入站消息体提取文本与图片项。 */
function resolveMessageContent(body) {
  const msgType = typeof body?.msgtype === "string" ? body.msgtype.trim().toLowerCase() : "";
  if (msgType === "text") {
    const text = typeof body?.text?.content === "string" ? body.text.content.trim() : "";
    return { supported: true, text, images: [] };
  }
  if (msgType === "image") {
    const img = body?.image && typeof body.image === "object" ? body.image : null;
    return { supported: true, text: "", images: img ? [img] : [] };
  }
  if (msgType === "voice") {
    const text = typeof body?.voice?.content === "string" ? body.voice.content.trim() : "";
    return text
      ? { supported: true, text, images: [] }
      : { supported: false, text: "", images: [] };
  }
  if (msgType === "mixed" && Array.isArray(body?.mixed?.msg_item)) {
    const textParts = [];
    const images = [];
    for (const item of body.mixed.msg_item) {
      if (!item || typeof item !== "object") continue;
      if (item.msgtype === "text" && typeof item.text?.content === "string") {
        const t = item.text.content.trim();
        if (t) textParts.push(t);
      } else if (item.msgtype === "image" && item.image && typeof item.image === "object") {
        if (images.length < MAX_INBOUND_IMAGES) images.push(item.image);
      }
    }
    if (textParts.length > 0 || images.length > 0) {
      return { supported: true, text: textParts.join("\n").trim(), images };
    }
    return { supported: false, text: "", images: [] };
  }
  return { supported: false, text: "", images: [] };
}

class WecomBridge {
  constructor(opts = {}) {
    this.dataDir = opts.dataDir || process.env.PRIMUS_CHANNEL_DATA_DIR || process.cwd();
    this.imagesDir = opts.imagesDir || process.env.PRIMUS_IMAGES_DIR || "";
    this.qrBaseUrl = (opts.qrBaseUrl || DEFAULT_QR_BASE_URL).replace(/\/+$/, "");
    this.wsUrl = opts.wsUrl || DEFAULT_WS_URL;
    this.qrSource = opts.qrSource || DEFAULT_QR_SOURCE;
    this.platformCode = opts.platformCode ?? defaultPlatformCode();
    this.fetchImpl = opts.fetchImpl || globalThis.fetch.bind(globalThis);
    this.WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket;
    this.emit = opts.emit || ((obj) => process.stdout.write(`${JSON.stringify(obj)}\n`));
    this.now = opts.now || (() => Date.now());

    this.qrPollIntervalMs = opts.qrPollIntervalMs ?? DEFAULT_QR_POLL_INTERVAL_MS;
    this.qrTimeoutMs = opts.qrTimeoutMs ?? DEFAULT_QR_TIMEOUT_MS;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.maxMissedPongs = opts.maxMissedPongs ?? DEFAULT_MAX_MISSED_PONGS;
    this.replyAckTimeoutMs = opts.replyAckTimeoutMs ?? DEFAULT_REPLY_ACK_TIMEOUT_MS;
    this.authTimeoutMs = opts.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.passiveTtlMs = opts.passiveTtlMs ?? DEFAULT_PASSIVE_TTL_MS;
    this.pairingTtlMs = opts.pairingTtlMs ?? PAIRING_TTL_MS;
    this.reconnectBaseMs = opts.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.reconnectJitterMs = opts.reconnectJitterMs ?? DEFAULT_RECONNECT_JITTER_MS;
    this.maxAuthFailures = opts.maxAuthFailures ?? DEFAULT_MAX_AUTH_FAILURES;
    this.mediaTimeoutMs = opts.mediaTimeoutMs ?? MEDIA_TIMEOUT_MS;
    this.maxMediaBytes = opts.maxMediaBytes ?? MAX_MEDIA_BYTES;
    this.sendRetryDelayMs = opts.sendRetryDelayMs ?? DEFAULT_SEND_RETRY_DELAY_MS;
    this.allowAnyMediaHost = opts.allowAnyMediaHost === true;

    this.credsPath = path.join(this.dataDir, "credentials.json");
    this.statePath = path.join(this.dataDir, "state.json");
    this.mediaDir = path.join(this.dataDir, "media");

    this.creds = null;
    this.state = emptyState();
    this.stopping = false;
    this.authAbort = null;
    this.wsAbort = null;
    this.socket = null;
    this.wsAuthenticated = false;
    this.heartbeatTimer = null;
    this.pendingAcks = new Map();
    this.passiveRefs = new Map(); // conversationId -> { reqId, receivedAt, streamId, finished }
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
    if (this.creds?.ownerUserId) return maskAccount(this.creds.ownerUserId);
    if (this.creds?.botId) return maskAccount(this.creds.botId);
    return undefined;
  }

  loadLocal() {
    const saved = readJsonSafe(this.credsPath);
    if (
      saved &&
      typeof saved.botId === "string" &&
      saved.botId.trim() &&
      typeof saved.secret === "string" &&
      saved.secret.trim()
    ) {
      this.creds = {
        botId: saved.botId.trim(),
        secret: saved.secret.trim(),
        ownerUserId: typeof saved.ownerUserId === "string" ? saved.ownerUserId.trim() : "",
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
      process.stderr.write(`[wecom] 保存状态失败：${err?.message || err}\n`);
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
      process.stderr.write(`[wecom] 清理临时图片目录失败：${err?.message || err}\n`);
    }
  }

  expireSession(message = MSG_SESSION_EXPIRED) {
    this.creds = null;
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
      process.stderr.write(`[wecom] 凭据失效后清理本地文件失败：${err?.message || err}\n`);
    }
  }

  async getJson(url, timeoutMs = HTTP_TIMEOUT_MS, outerSignal = null) {
    const ctrl = createTimeoutController(timeoutMs, outerSignal);
    try {
      const res = await this.fetchImpl(url, {
        method: "GET",
        redirect: "error",
        headers: {
          Accept: "application/json",
          Connection: "close",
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
      ...(this.creds.ownerUserId ? { account: this.accountLabel() } : {}),
      message: MSG_RECONNECTING,
    });
    void this.runWsLoop();
  }

  async startAuth() {
    this.stopping = false;
    this.stopLoops();
    const abort = new AbortController();
    this.authAbort = abort;
    this.emitStatus("connecting", { message: "正在获取企业微信注册二维码…" });

    try {
      const genUrl = new URL(`${this.qrBaseUrl}/ai/qc/generate`);
      genUrl.searchParams.set("source", this.qrSource);
      genUrl.searchParams.set("plat", String(this.platformCode));

      const genRes = await this.getJson(genUrl.href, HTTP_TIMEOUT_MS, abort.signal);
      if (abort.signal.aborted || this.stopping) return;
      if (!genRes.ok) {
        throw new Error(`获取企业微信二维码失败（HTTP ${genRes.status}）`);
      }
      const scode =
        typeof genRes.data?.data?.scode === "string" ? genRes.data.data.scode.trim() : "";
      const authUrl =
        typeof genRes.data?.data?.auth_url === "string" ? genRes.data.data.auth_url.trim() : "";
      if (!scode || !isValidQrAuthUrl(authUrl)) {
        throw new Error("企业微信未返回有效的扫码注册链接");
      }

      this.emitStatus("qr", { qrUrl: authUrl, message: MSG_QR_PROMPT });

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
          const pollUrl = new URL(`${this.qrBaseUrl}/ai/qc/query_result`);
          pollUrl.searchParams.set("scode", scode);
          pollRes = await this.getJson(pollUrl.href, HTTP_TIMEOUT_MS, abort.signal);
        } catch (err) {
          if (abort.signal.aborted || this.stopping) return;
          process.stderr.write(`[wecom] 轮询扫码状态异常：${formatError(err)}\n`);
          continue;
        }

        if (!pollRes.ok) {
          if (pollRes.status === 429 || pollRes.status >= 500) continue;
          throw new Error(`查询扫码状态失败（HTTP ${pollRes.status}）`);
        }

        const state = String(pollRes.data?.data?.status || "")
          .trim()
          .toLowerCase();
        if (state === "success") {
          const botId = String(pollRes.data?.data?.bot_info?.botid || "").trim();
          const secret = String(pollRes.data?.data?.bot_info?.secret || "").trim();
          if (!botId || !secret) {
            throw new Error("授权成功但未返回企业微信机器人凭据");
          }
          this.clearLocal();
          this.saveCreds({
            botId,
            secret,
            ownerUserId: "",
            savedAt: new Date().toISOString(),
          });
          this.emitStatus("connecting", { message: MSG_RECONNECTING });
          void this.runWsLoop();
          return;
        }
        if (state === "expired" || state === "timeout") {
          this.emitStatus("expired", { reason: "qr", message: MSG_QR_EXPIRED });
          return;
        }
        if (state === "fail" || state === "failed" || state === "error") {
          this.emitStatus("expired", { reason: "qr", message: MSG_AUTH_FAILED });
          return;
        }
      }
    } catch (err) {
      if (!abort.signal.aborted && !this.stopping) {
        this.emitStatus("error", { message: err?.message || "企业微信连接失败" });
      }
    } finally {
      if (this.authAbort === abort) this.authAbort = null;
    }
  }

  clearHeartbeatTimer() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  rejectAllPendingAcks(reason) {
    for (const [, pending] of this.pendingAcks) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pendingAcks.clear();
  }

  closeCurrentSocket(reason = "closed") {
    this.clearHeartbeatTimer();
    this.wsAuthenticated = false;
    this.rejectAllPendingAcks(`WebSocket 已关闭（${reason}）`);
    const ws = this.socket;
    this.socket = null;
    if (!ws) return;
    try {
      if (ws.readyState === 0 || ws.readyState === 1) {
        ws.close(1000, reason);
      }
    } catch {}
  }

  sendWsRaw(ws, frame) {
    if (ws?.readyState !== 1) {
      throw new Error("企业微信 WebSocket 未连接");
    }
    ws.send(JSON.stringify(frame));
  }

  sendWsRequest(cmd, body, reqId = generateReqId(cmd), timeoutMs = this.replyAckTimeoutMs) {
    return new Promise((resolve, reject) => {
      const ws = this.socket;
      if (ws?.readyState !== 1 || !this.wsAuthenticated) {
        reject(new Error("企业微信长连接尚未就绪"));
        return;
      }
      // 同一 req_id 若已有等待中的回执，先等待完成再发送会由外层 outboundTail 串行保障；
      // 此处若意外冲突，避免覆盖旧 timer 导致泄漏。
      const frame = {
        cmd,
        headers: { req_id: reqId },
        body,
      };
      let timer;
      const entry = {
        resolve: (ack) => {
          clearTimeout(timer);
          resolve(ack);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        timer: null,
      };
      timer = setTimeout(() => {
        if (this.pendingAcks.get(reqId) === entry) {
          this.pendingAcks.delete(reqId);
          reject(new Error(`企业微信命令 ${cmd} 回执超时（${timeoutMs}ms）`));
        }
      }, timeoutMs);
      entry.timer = timer;
      this.pendingAcks.set(reqId, entry);
      try {
        this.sendWsRaw(ws, frame);
      } catch (err) {
        this.pendingAcks.delete(reqId);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  computeReconnectDelay(attempt) {
    const exp = this.reconnectBaseMs * 2 ** Math.min(Math.max(0, attempt - 1), 6);
    const jitter =
      this.reconnectJitterMs > 0 ? Math.floor(Math.random() * this.reconnectJitterMs) : 0;
    return Math.min(exp + jitter, this.reconnectMaxMs);
  }

  async runWsLoop() {
    if (this.wsAbort) this.wsAbort.abort();
    const abort = new AbortController();
    this.wsAbort = abort;

    let consecutiveFailures = 0;
    let consecutiveAuthFailures = 0;
    let reportedOnline = false;
    let degraded = false;

    const isActive = () =>
      !abort.signal.aborted &&
      !this.stopping &&
      this.wsAbort === abort &&
      Boolean(this.creds?.botId) &&
      Boolean(this.creds?.secret);

    const emitOnline = () => {
      if (this.creds?.ownerUserId) {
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
      const outcome = await this.runSocketSession(abort.signal, isActive, () => {
        consecutiveFailures = 0;
        consecutiveAuthFailures = 0;
        if (!reportedOnline || degraded) {
          reportedOnline = true;
          degraded = false;
          emitOnline();
        }
      });

      if (!isActive()) return;

      if (outcome.kicked) {
        // 被同机器人的其他连接顶下线：不清除本地凭据，也不无限互踢，等待用户手动重新连接
        this.emitStatus("error", {
          ...(this.creds?.ownerUserId ? { account: this.accountLabel() } : {}),
          message: MSG_KICKED,
        });
        return;
      }

      if (outcome.authFailed) {
        consecutiveAuthFailures++;
        if (outcome.invalidCredentials || consecutiveAuthFailures >= this.maxAuthFailures) {
          this.expireSession();
          return;
        }
      }

      consecutiveFailures++;
      if (consecutiveFailures >= CONNECT_FAILURE_THRESHOLD && !degraded) {
        degraded = true;
        this.emitStatus("error", {
          ...(this.creds?.ownerUserId ? { account: this.accountLabel() } : {}),
          message: `企业微信连接异常，正在自动重试（${formatError(outcome.error || "连接已断开")}）`,
        });
      }
      const delay = this.computeReconnectDelay(consecutiveFailures);
      await sleep(delay, abort.signal);
    }
  }

  runSocketSession(signal, isActive, onAuthenticated) {
    return new Promise((resolve) => {
      if (!isActive()) {
        resolve({ kicked: false, authFailed: false, invalidCredentials: false });
        return;
      }

      let ws;
      try {
        ws = new this.WebSocketImpl(this.wsUrl);
      } catch (err) {
        resolve({ kicked: false, authFailed: false, invalidCredentials: false, error: err });
        return;
      }

      this.socket = ws;
      this.wsAuthenticated = false;
      let settled = false;
      let kicked = false;
      let authFailed = false;
      let invalidCredentials = false;
      let lastError = null;
      let missedPongs = 0;
      let authTimer = null;

      const clearAuthTimer = () => {
        if (authTimer) {
          clearTimeout(authTimer);
          authTimer = null;
        }
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        clearAuthTimer();
        this.clearHeartbeatTimer();
        signal?.removeEventListener("abort", onAbort);
        if (this.socket === ws) {
          this.wsAuthenticated = false;
          this.socket = null;
          this.rejectAllPendingAcks("企业微信连接已断开");
        }
        resolve({ kicked, authFailed, invalidCredentials, error: lastError });
      };

      const onAbort = () => {
        try {
          ws.close(1000, "aborted");
        } catch {}
        finish();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const startHeartbeat = () => {
        this.clearHeartbeatTimer();
        this.heartbeatTimer = setInterval(() => {
          if (!isActive() || this.socket !== ws || !this.wsAuthenticated) {
            this.clearHeartbeatTimer();
            return;
          }
          if (missedPongs >= this.maxMissedPongs) {
            lastError = new Error("企业微信心跳超时");
            try {
              ws.close(4000, "heartbeat timeout");
            } catch {}
            finish();
            return;
          }
          missedPongs++;
          try {
            this.sendWsRaw(ws, {
              cmd: WS_CMD.HEARTBEAT,
              headers: { req_id: generateReqId(WS_CMD.HEARTBEAT) },
            });
          } catch (err) {
            lastError = err;
            try {
              ws.close(4000, "heartbeat send error");
            } catch {}
            finish();
          }
        }, this.heartbeatIntervalMs);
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
        missedPongs = 0;
        authTimer = setTimeout(() => {
          if (!this.wsAuthenticated && !settled) {
            lastError = new Error("企业微信 WebSocket 认证超时");
            try {
              ws.close(4000, "auth timeout");
            } catch {}
            finish();
          }
        }, this.authTimeoutMs);
        if (typeof authTimer.unref === "function") {
          authTimer.unref();
        }
        try {
          this.sendWsRaw(ws, {
            cmd: WS_CMD.SUBSCRIBE,
            headers: { req_id: generateReqId(WS_CMD.SUBSCRIBE) },
            body: {
              bot_id: this.creds.botId,
              secret: this.creds.secret,
            },
          });
        } catch (err) {
          lastError = err;
          try {
            ws.close(4000, "auth send error");
          } catch {}
          finish();
        }
      });

      ws.addEventListener("message", (event) => {
        if (!isActive() || this.socket !== ws) return;
        void (async () => {
          const rawText = await decodeWsMessageData(event?.data);
          const cleaned = sanitizeWsJson(rawText).trim();
          if (!cleaned) return;
          let frame;
          try {
            frame = JSON.parse(cleaned);
          } catch {
            return;
          }
          if (!frame || typeof frame !== "object") return;
          const cmd = typeof frame.cmd === "string" ? frame.cmd : "";
          const reqId = typeof frame.headers?.req_id === "string" ? frame.headers.req_id : "";

          if (cmd === WS_CMD.CALLBACK) {
            await this.handleInboundCallback(frame, signal, isActive);
            return;
          }

          if (cmd === WS_CMD.EVENT_CALLBACK) {
            if (frame.body?.event?.eventtype === "disconnected_event") {
              kicked = true;
              lastError = new Error(MSG_KICKED);
              try {
                ws.close(1000, "disconnected_event");
              } catch {}
              finish();
            }
            return;
          }

          // 无 cmd 的回执帧：认证 / 心跳 / 回复回执
          if (reqId.startsWith(WS_CMD.SUBSCRIBE)) {
            clearAuthTimer();
            if (frame.errcode !== 0) {
              authFailed = true;
              invalidCredentials = isInvalidCredentialsError(frame.errcode, frame.errmsg);
              const err = new Error(
                `认证失败：${frame.errmsg || "未知错误"}（errcode=${frame.errcode}）`,
              );
              err.errcode = frame.errcode;
              lastError = err;
              try {
                ws.close(4001, "auth failed");
              } catch {}
              finish();
              return;
            }
            this.wsAuthenticated = true;
            missedPongs = 0;
            startHeartbeat();
            onAuthenticated();
            return;
          }

          if (reqId.startsWith(WS_CMD.HEARTBEAT)) {
            if (frame.errcode === 0) {
              missedPongs = 0;
            }
            return;
          }

          const pending = this.pendingAcks.get(reqId);
          if (pending) {
            this.pendingAcks.delete(reqId);
            if (frame.errcode !== undefined && frame.errcode !== 0) {
              const err = new Error(
                frame.errmsg || `企业微信命令返回错误（errcode=${frame.errcode}）`,
              );
              err.errcode = frame.errcode;
              err.isBusinessError = true;
              pending.reject(err);
            } else {
              pending.resolve(frame);
            }
          }
        })().catch((err) => {
          process.stderr.write(`[wecom] 处理 WebSocket 帧失败：${formatError(err)}\n`);
        });
      });

      ws.addEventListener("error", (event) => {
        lastError = event?.error || new Error(event?.message || "WebSocket 连接错误");
      });

      ws.addEventListener("close", (event) => {
        if (!kicked && !authFailed && !lastError && event?.code && event.code !== 1000) {
          lastError = new Error(`WebSocket 关闭（${event.code}）`);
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

  async sendPairingReply(entry, text) {
    if (entry.reqId) {
      try {
        await this.sendWsRequest(
          WS_CMD.RESPONSE,
          {
            msgtype: "stream",
            stream: {
              id: generateReqId("stream"),
              finish: true,
              content: text,
            },
          },
          entry.reqId,
        );
        return;
      } catch (err) {
        process.stderr.write(`[wecom] 配对被动回复失败，回退主动发送：${formatError(err)}\n`);
      }
    }
    if (entry.userId) {
      await this.sendProactiveMarkdown(entry.userId, text);
    }
  }

  async handleUnboundDm(userId, msgId, reqId) {
    if (msgId && this.state.seenIds.includes(msgId)) return;
    this.pruneExpiredPairings();
    const code = this.generatePairingCode();
    while (this.pendingPairings.size >= MAX_PENDING_PAIRINGS) {
      const oldestKey = this.pendingPairings.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingPairings.delete(oldestKey);
    }
    const entry = {
      userId,
      reqId: reqId || "",
      expiresAt: this.now() + this.pairingTtlMs,
    };
    this.pendingPairings.set(code, entry);
    this.markSeen(msgId);

    const replyText = `乾元本人绑定配对码：${code}（5 分钟内有效）。请在电脑端乾元窗口输入此配对码完成绑定。`;
    void this.enqueueOutbound(() => this.sendPairingReply(entry, replyText)).catch((err) => {
      process.stderr.write(`[wecom] 发送配对码回复失败：${formatError(err)}\n`);
    });
  }

  async handleAuthSubmit(rawCode) {
    if (!this.creds?.botId || !this.creds?.secret || this.creds.ownerUserId) {
      return;
    }
    const code = typeof rawCode === "string" ? rawCode.trim() : "";
    this.pruneExpiredPairings();
    const entry = code ? this.pendingPairings.get(code) : null;

    if (entry && entry.expiresAt > this.now()) {
      const nextCreds = {
        ...this.creds,
        ownerUserId: entry.userId,
        savedAt: new Date().toISOString(),
      };
      try {
        this.saveCreds(nextCreds);
      } catch (err) {
        process.stderr.write(`[wecom] 保存绑定凭据失败：${formatError(err)}\n`);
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
      // 配对码那条消息的 reqId 已在回复配对码时消费，确认消息使用主动发送
      void this.enqueueOutbound(() =>
        this.sendProactiveMarkdown(entry.userId, MSG_PAIR_CONFIRMED),
      ).catch((err) => {
        process.stderr.write(`[wecom] 发送绑定确认失败：${formatError(err)}\n`);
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

  async downloadAndDecryptImage(imageObj, signal) {
    const rawUrl = typeof imageObj?.url === "string" ? imageObj.url.trim() : "";
    if (!rawUrl) {
      throw new Error("图片消息缺少下载地址");
    }
    const validateUrl = (u) => {
      if (this.allowAnyMediaHost) {
        const parsed = new URL(u);
        return parsed.protocol === "https:" || parsed.protocol === "http:";
      }
      return isValidMediaUrl(u);
    };
    if (!validateUrl(rawUrl)) {
      throw new Error("图片下载地址不在允许的企业微信媒体域名内");
    }

    let currentUrl = rawUrl;
    let res;
    const ctrl = createTimeoutController(this.mediaTimeoutMs, signal);
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        res = await this.fetchImpl(currentUrl, {
          method: "GET",
          redirect: "manual",
          headers: { Connection: "close" },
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
      const rawBuf = await readResponseBytesCapped(res, this.maxMediaBytes);
      const aesKey = typeof imageObj?.aeskey === "string" ? imageObj.aeskey.trim() : "";
      const plainBuf = aesKey ? decryptWecomFile(rawBuf, aesKey) : rawBuf;
      const ext = sniffImageExt(plainBuf);
      if (!ext) {
        throw new Error("不支持的图片格式");
      }
      fs.mkdirSync(this.mediaDir, { recursive: true });
      const filePath = path.join(
        this.mediaDir,
        `img-${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`,
      );
      fs.writeFileSync(filePath, plainBuf, { mode: 0o600 });
      return filePath;
    } finally {
      ctrl.cleanup();
    }
  }

  async handleInboundCallback(frame, signal, isActive) {
    const body = frame?.body;
    if (!body || typeof body !== "object") return;
    // 严格仅处理单聊消息，忽略群聊
    if (body.chattype === "group") return;
    const userId = typeof body.from?.userid === "string" ? body.from.userid.trim() : "";
    if (!userId) return;

    const msgId = typeof body.msgid === "string" ? body.msgid.trim() : "";
    const reqId = typeof frame.headers?.req_id === "string" ? frame.headers.req_id.trim() : "";

    if (msgId && (this.state.seenIds.includes(msgId) || this.inflightMsgIds.has(msgId))) {
      return;
    }

    if (!this.creds?.ownerUserId) {
      await this.handleUnboundDm(userId, msgId, reqId);
      return;
    }
    if (userId !== this.creds.ownerUserId) return;

    if (msgId) this.inflightMsgIds.add(msgId);
    const savedImages = [];
    try {
      const resolved = resolveMessageContent(body);
      if (!resolved.supported) {
        this.markSeen(msgId);
        void this.enqueueOutbound(() => this.sendSimpleReply(userId, reqId, MSG_UNSUPPORTED)).catch(
          (err) => {
            process.stderr.write(`[wecom] 发送不支持类型提示失败：${formatError(err)}\n`);
          },
        );
        return;
      }

      let imageFailures = 0;
      for (const imgObj of resolved.images.slice(0, MAX_INBOUND_IMAGES)) {
        if (!isActive()) {
          for (const p of savedImages) removeFileQuiet(p);
          return;
        }
        try {
          const saved = await this.downloadAndDecryptImage(imgObj, signal);
          savedImages.push(saved);
        } catch (err) {
          imageFailures++;
          process.stderr.write(`[wecom] 入站图片下载或解密失败：${formatError(err)}\n`);
        }
      }

      if (!isActive()) {
        for (const p of savedImages) removeFileQuiet(p);
        return;
      }

      if (!resolved.text && savedImages.length === 0) {
        this.markSeen(msgId);
        const notice = imageFailures > 0 ? MSG_IMAGE_FAILED : MSG_UNSUPPORTED;
        void this.enqueueOutbound(() => this.sendSimpleReply(userId, reqId, notice)).catch(
          (err) => {
            process.stderr.write(`[wecom] 发送提示失败：${formatError(err)}\n`);
          },
        );
        return;
      }

      if (reqId) {
        this.passiveRefs.set(userId, {
          reqId,
          receivedAt: this.now(),
          streamId: null,
          finished: false,
        });
      }

      this.markSeen(msgId);
      const inbound = {
        type: "inbound",
        conversationId: userId,
        text: resolved.text,
        images: savedImages,
        source: "企业微信",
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

  getActivePassiveRef(conversationId) {
    const ref = this.passiveRefs.get(conversationId);
    if (!ref || ref.finished) return null;
    if (this.now() - ref.receivedAt > this.passiveTtlMs) {
      this.passiveRefs.delete(conversationId);
      return null;
    }
    return ref;
  }

  async withSendRetry(fn) {
    let lastErr;
    for (let attempt = 0; attempt < SEND_RETRY_ATTEMPTS; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (!isRetryableWsError(err) || attempt === SEND_RETRY_ATTEMPTS - 1 || this.stopping) {
          throw err;
        }
        await sleep(this.sendRetryDelayMs * (attempt + 1));
      }
    }
    throw lastErr;
  }

  async sendProactiveMarkdown(chatId, content) {
    return this.withSendRetry(() =>
      this.sendWsRequest(WS_CMD.SEND_MSG, {
        chatid: chatId,
        msgtype: "markdown",
        markdown: { content },
      }),
    );
  }

  async sendSimpleReply(userId, reqId, text) {
    if (reqId) {
      try {
        await this.sendWsRequest(
          WS_CMD.RESPONSE,
          {
            msgtype: "stream",
            stream: {
              id: generateReqId("stream"),
              finish: true,
              content: text,
            },
          },
          reqId,
        );
        return;
      } catch {}
    }
    await this.sendProactiveMarkdown(userId, text);
  }

  async setTyping(conversationId, active) {
    if (!active || !conversationId || !this.wsAuthenticated) return;
    const ref = this.getActivePassiveRef(conversationId);
    if (!ref || ref.streamId) return;
    const streamId = generateReqId("stream");
    ref.streamId = streamId;
    try {
      await this.sendWsRequest(
        WS_CMD.RESPONSE,
        {
          msgtype: "stream",
          stream: {
            id: streamId,
            finish: false,
            content: MSG_THINKING,
          },
        },
        ref.reqId,
      );
    } catch (err) {
      ref.streamId = null;
      process.stderr.write(`[wecom] 发送思考状态失败：${formatError(err)}\n`);
    }
  }

  async uploadImageMedia(rawBuf, ext) {
    const totalSize = rawBuf.length;
    const totalChunks = Math.ceil(totalSize / UPLOAD_CHUNK_BYTES);
    if (totalChunks < 1 || totalChunks > MAX_UPLOAD_CHUNKS) {
      throw new Error(`图片分片数量超出限制（${totalChunks}）`);
    }
    const md5 = crypto.createHash("md5").update(rawBuf).digest("hex");
    const filename = `primus-${Date.now()}${ext}`;

    const initAck = await this.withSendRetry(() =>
      this.sendWsRequest(WS_CMD.UPLOAD_MEDIA_INIT, {
        type: "image",
        filename,
        total_size: totalSize,
        total_chunks: totalChunks,
        md5,
      }),
    );
    const uploadId =
      typeof initAck?.body?.upload_id === "string" ? initAck.body.upload_id.trim() : "";
    if (!uploadId) {
      throw new Error("企业微信上传初始化未返回 upload_id");
    }

    for (let idx = 0; idx < totalChunks; idx++) {
      const start = idx * UPLOAD_CHUNK_BYTES;
      const end = Math.min(start + UPLOAD_CHUNK_BYTES, totalSize);
      const base64Data = rawBuf.subarray(start, end).toString("base64");
      await this.withSendRetry(() =>
        this.sendWsRequest(WS_CMD.UPLOAD_MEDIA_CHUNK, {
          upload_id: uploadId,
          chunk_index: idx,
          base64_data: base64Data,
        }),
      );
    }

    const finishAck = await this.withSendRetry(() =>
      this.sendWsRequest(WS_CMD.UPLOAD_MEDIA_FINISH, { upload_id: uploadId }),
    );
    const mediaId =
      typeof finishAck?.body?.media_id === "string" ? finishAck.body.media_id.trim() : "";
    if (!mediaId) {
      throw new Error("企业微信上传完成未返回 media_id");
    }
    return mediaId;
  }

  async sendImage(conversationId, imagePath) {
    let raw;
    let ext;
    try {
      const st = fs.lstatSync(imagePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > this.maxMediaBytes) {
        return;
      }
      const inAllowed =
        isInsideDir(this.imagesDir, imagePath) || isInsideDir(this.dataDir, imagePath);
      if (!inAllowed) return;
      raw = fs.readFileSync(imagePath);
      ext = sniffImageExt(raw);
      if (!ext) return;
    } catch {
      return;
    }

    const mediaId = await this.uploadImageMedia(raw, ext);
    await this.withSendRetry(() =>
      this.sendWsRequest(WS_CMD.SEND_MSG, {
        chatid: conversationId,
        msgtype: "image",
        image: { media_id: mediaId },
      }),
    );
  }

  async sendReply(conversationId, text, images = []) {
    if (!this.creds?.botId || !this.creds?.secret) {
      process.stderr.write("[wecom] send_reply 跳过：未登录\n");
      return;
    }
    const targetId =
      typeof conversationId === "string" && conversationId.trim()
        ? conversationId.trim()
        : this.creds.ownerUserId;
    if (!targetId) {
      process.stderr.write("[wecom] send_reply 跳过：缺少目标用户 ID\n");
      return;
    }

    const normalized = typeof text === "string" ? text.replace(/\r\n/g, "\n").trim() : "";
    const chunks = chunkText(normalized, MAX_TEXT_CHUNK);

    let startIndex = 0;
    const ref = this.getActivePassiveRef(targetId);
    if (ref && chunks.length > 0) {
      ref.finished = true;
      this.passiveRefs.delete(targetId);
      const streamId = ref.streamId || generateReqId("stream");
      try {
        await this.sendWsRequest(
          WS_CMD.RESPONSE,
          {
            msgtype: "stream",
            stream: {
              id: streamId,
              finish: true,
              content: chunks[0],
            },
          },
          ref.reqId,
        );
        startIndex = 1;
      } catch (err) {
        process.stderr.write(`[wecom] 被动流式回复失败，回退主动发送：${formatError(err)}\n`);
      }
    } else if (ref?.streamId && chunks.length === 0) {
      // 若此前发过思考气泡但本轮只有图片，先结束思考流避免气泡常驻
      ref.finished = true;
      this.passiveRefs.delete(targetId);
      try {
        await this.sendWsRequest(
          WS_CMD.RESPONSE,
          {
            msgtype: "stream",
            stream: {
              id: ref.streamId,
              finish: true,
              content: "已生成图片，请查收。",
            },
          },
          ref.reqId,
        );
      } catch {}
    }

    for (let i = startIndex; i < chunks.length; i++) {
      await this.sendProactiveMarkdown(targetId, chunks[i]);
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
    if (this.wsAbort) {
      this.wsAbort.abort();
      this.wsAbort = null;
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
          process.stderr.write(`[wecom] send_reply 失败：${formatError(err)}\n`);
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
  const bridge = new WecomBridge();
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
        process.stderr.write(`[wecom] 命令处理失败：${formatError(err)}\n`);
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
  WecomBridge,
  WS_CMD,
  chunkText,
  decryptWecomFile,
  defaultPlatformCode,
  enableEnvProxy,
  formatError,
  isInvalidCredentialsError,
  isValidMediaUrl,
  isValidQrAuthUrl,
  maskAccount,
  mergeSeenIds,
  resolveMessageContent,
  sanitizeWsJson,
  sniffImageExt,
};
