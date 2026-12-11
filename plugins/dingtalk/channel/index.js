// 乾元钉钉渠道插件（官方应用一键注册 + Stream 长连接，仅支持私聊文字与图片，凭据明文保存在 PRIMUS_CHANNEL_DATA_DIR）。
// 零第三方依赖，直接由内置 Node.js 24 运行；通过 stdin/stdout JSONL 与薄壳 ChannelHost 通信。

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const readline = require("node:readline");

const DEFAULT_API_BASE_URL = "https://api.dingtalk.com";
const DEFAULT_OAPI_BASE_URL = "https://oapi.dingtalk.com";
const REGISTRATION_SOURCE = "DING_DWS_CLAW";
const STREAM_CALLBACK_TOPIC = "/v1.0/im/bot/messages/get";
const STREAM_UA = "primus-dingtalk/1.0.0";

const MAX_TEXT_CHUNK = 4000;
const MAX_SEEN_IDS = 500;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_RICHTEXT_IMAGES = 4;
const MEDIA_TIMEOUT_MS = 30000;
const HTTP_TIMEOUT_MS = 15000;
const TOKEN_REFRESH_MARGIN_SEC = 120;
const WEBHOOK_EXPIRY_MARGIN_MS = 10000;

const PAIRING_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_PAIRINGS = 20;
const MAX_FAILED_PAIR_ATTEMPTS = 5;

const CONNECT_FAILURE_THRESHOLD = 3;
const DEFAULT_RECONNECT_BASE_MS = 1000;
const DEFAULT_RECONNECT_MAX_MS = 60000;
const DEFAULT_RECONNECT_JITTER_MS = 1000;
const DEFAULT_LIVENESS_TIMEOUT_MS = 180000;
const DEFAULT_STABLE_CONNECTION_MS = 15000;
const SEND_RETRY_ATTEMPTS = 3;
const DEFAULT_SEND_RETRY_DELAY_MS = 500;

const ALLOWED_DINGTALK_HOST_RE = /(?:^|\.)dingtalk\.com$/i;
const INVALID_CRED_CODE_RE =
  /invalidclient|invalidappkey|appnotexist|invalidauthentication|appkey\.notfound|appsecret/i;

const MSG_RECONNECTING = "正在连接钉钉…";
const MSG_QR_PROMPT = "请使用手机钉钉扫码，一键创建或绑定机器人";
const MSG_QR_EXPIRED = "二维码已过期，请刷新二维码";
const MSG_AUTH_FAILED = "授权失败，请重新扫码";
const MSG_SESSION_EXPIRED = "钉钉机器人凭据已失效，请重新扫码连接";
const MSG_NEED_PAIR =
  "机器人已连接！请在钉钉私聊该机器人发送任意消息获取 6 位配对码，并填入下方完成本人绑定";
const MSG_PAIR_INVALID = "配对码错误或已过期，请在钉钉私聊机器人获取新的 6 位配对码后重试";
const MSG_PAIR_RATE_LIMITED =
  "配对码错误次数过多，已清除待配对记录，请在钉钉重新私聊机器人获取新的 6 位配对码";
const MSG_PAIR_CONFIRMED = "绑定成功！现在可以直接在这里与乾元对话了。";
const MSG_UNSUPPORTED = "暂只支持文字和图片消息。";
const MSG_IMAGE_FAILED = "图片接收失败，请重新发送。";
const DEFAULT_REPLY_TITLE = "乾元回复";

function emptyState() {
  return { seenIds: [], webhooks: {} };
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

function mergeWebhooks(diskHooks, memHooks) {
  const out = {};
  for (const source of [diskHooks, memHooks]) {
    if (!source || typeof source !== "object") continue;
    for (const [convId, entry] of Object.entries(source)) {
      if (!convId || !entry || typeof entry !== "object") continue;
      const url = typeof entry.url === "string" ? entry.url.trim() : "";
      const expiredTime = Number(entry.expiredTime) || 0;
      if (!isValidDingtalkWebhook(url)) continue;
      const prev = out[convId];
      if (!prev || expiredTime >= prev.expiredTime) {
        out[convId] = { url, expiredTime };
      }
    }
  }
  return out;
}

function removeFileQuiet(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      process.stderr.write(`[dingtalk] 清理临时文件失败：${err?.message || err}\n`);
    }
  }
}

/**
 * Node 原生 fetch 默认不读取 HTTPS_PROXY / HTTP_PROXY。宿主未设置 NODE_USE_ENV_PROXY 时，
 * 若运行时提供 http.setGlobalProxyFromEnv（Node ≥ 24.14），在启动时按环境变量启用内置代理。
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
    process.stderr.write(`[dingtalk] 启用系统代理失败：${err?.message || err}\n`);
    return false;
  }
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

function mimeForExt(ext) {
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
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

function isValidDingtalkWebhook(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (!parsed.hostname || parsed.username || parsed.password) return false;
  return ALLOWED_DINGTALK_HOST_RE.test(parsed.hostname);
}

function isValidHttpsUrl(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" && Boolean(parsed.hostname) && !parsed.username && !parsed.password
  );
}

function isValidStreamEndpoint(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "wss:" && Boolean(parsed.hostname) && !parsed.username && !parsed.password
  );
}

function isInvalidCredentialsError(status, payload) {
  if (status === 401 || status === 403) return true;
  if (!payload || typeof payload !== "object") return false;
  const code = typeof payload.code === "string" ? payload.code.trim() : "";
  if (code && INVALID_CRED_CODE_RE.test(code)) return true;
  const errcode = Number(payload.errcode);
  if (errcode === 40089 || errcode === 40096) return true;
  return false;
}

function isTokenExpiredResponse(status, payload) {
  if (status === 401) return true;
  if (!payload || typeof payload !== "object") return false;
  const errcode = Number(payload.errcode);
  if (errcode === 40014 || errcode === 42001) return true;
  const code = typeof payload.code === "string" ? payload.code : "";
  return /invalidauthentication|expired/i.test(code);
}

function formatError(err) {
  if (!err) return "未知错误";
  if (typeof err === "string") return err;
  const parts = [];
  let cur = err;
  for (let depth = 0; cur && depth < 4; depth++) {
    const code = typeof cur.code === "string" && cur.code ? cur.code : "";
    const msg = typeof cur.message === "string" && cur.message ? cur.message : "";
    const label = code && msg && !msg.includes(code) ? `${code}: ${msg}` : msg || code;
    if (label && !parts.includes(label)) parts.push(label);
    cur = cur.cause;
  }
  return parts.length > 0 ? parts.join(" ← ") : String(err);
}

function isRetryableSendError(err) {
  if (!err || err.isBusinessError || err.isInvalidCredentials || err instanceof SyntaxError) {
    return false;
  }
  if (err.message === "未登录") return false;
  if (typeof err.status === "number") {
    return err.status === 429 || err.status >= 500;
  }
  return true;
}

function createTimeoutController(timeoutMs, parentSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("请求超时")), timeoutMs);
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

function isInsideDir(rootDir, targetPath) {
  try {
    const realRoot = fs.realpathSync(rootDir);
    const realTarget = fs.realpathSync(targetPath);
    const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
    const rel = path.relative(norm(realRoot), norm(realTarget));
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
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

function buildMultipartFormData(fieldName, filename, contentType, dataBuffer) {
  const boundary = `----PrimusDingtalk${crypto.randomBytes(12).toString("hex")}`;
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    "utf8",
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([header, dataBuffer, footer]),
  };
}

function resolveMessageContent(msg) {
  const raw = msg?.content;
  if (raw == null) return null;
  if (typeof raw === "object") return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function extractSenderId(msg) {
  if (typeof msg?.senderStaffId === "string" && msg.senderStaffId.trim()) {
    return msg.senderStaffId.trim();
  }
  if (typeof msg?.senderId === "string" && msg.senderId.trim()) {
    return msg.senderId.trim();
  }
  return "";
}

function parseJsonBody(text) {
  if (!text?.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text };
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
  return String(data ?? "");
}

class DingtalkBridge {
  constructor(options = {}) {
    this.dataDir = options.dataDir || process.env.PRIMUS_CHANNEL_DATA_DIR || process.cwd();
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.WebSocketImpl = options.WebSocket || globalThis.WebSocket;
    this.emit = options.emit || ((obj) => process.stdout.write(`${JSON.stringify(obj)}\n`));
    this.apiBaseUrl = (options.apiBaseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/, "");
    this.oapiBaseUrl = (options.oapiBaseUrl || DEFAULT_OAPI_BASE_URL).replace(/\/+$/, "");

    this.credsPath = path.join(this.dataDir, "credentials.json");
    this.statePath = path.join(this.dataDir, "state.json");
    this.mediaDir = path.join(this.dataDir, "media");
    this.imagesDir = options.imagesDir || path.resolve(this.dataDir, "..", "..", "..", "images");

    this.qrPollIntervalMs = options.qrPollIntervalMs ?? null;
    this.qrTimeoutMs = options.qrTimeoutMs ?? null;
    this.mediaTimeoutMs = options.mediaTimeoutMs ?? MEDIA_TIMEOUT_MS;
    this.maxMediaBytes = options.maxMediaBytes ?? MAX_MEDIA_BYTES;
    this.pairingTtlMs = options.pairingTtlMs ?? PAIRING_TTL_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.reconnectJitterMs = options.reconnectJitterMs ?? DEFAULT_RECONNECT_JITTER_MS;
    this.livenessTimeoutMs = options.livenessTimeoutMs ?? DEFAULT_LIVENESS_TIMEOUT_MS;
    this.stableConnectionMs = options.stableConnectionMs ?? DEFAULT_STABLE_CONNECTION_MS;
    this.sendRetryAttempts = options.sendRetryAttempts ?? SEND_RETRY_ATTEMPTS;
    this.sendRetryDelayMs = options.sendRetryDelayMs ?? DEFAULT_SEND_RETRY_DELAY_MS;
    this.now = options.now || (() => Date.now());

    this.creds = null;
    this.state = emptyState();
    this.tokenCache = null;
    this.tokenPromise = null;
    this.pendingPairings = new Map();
    this.inflightIds = new Set();
    this.pairAttempt = 0;
    this.failedPairAttempts = 0;

    this.outboundChain = Promise.resolve();
    this.authAbort = null;
    this.streamAbort = null;
    this.socket = null;
    this.livenessTimer = null;
    this.stopping = false;
  }

  loadLocal() {
    const rawCreds = readJsonSafe(this.credsPath);
    const clientId = typeof rawCreds?.clientId === "string" ? rawCreds.clientId.trim() : "";
    const clientSecret =
      typeof rawCreds?.clientSecret === "string" ? rawCreds.clientSecret.trim() : "";
    if (clientId && clientSecret) {
      this.creds = {
        clientId,
        clientSecret,
        ownerId: typeof rawCreds.ownerId === "string" ? rawCreds.ownerId.trim() : "",
        ownerNick: typeof rawCreds.ownerNick === "string" ? rawCreds.ownerNick.trim() : "",
        robotCode: typeof rawCreds.robotCode === "string" ? rawCreds.robotCode.trim() : "",
        savedAt: typeof rawCreds.savedAt === "string" ? rawCreds.savedAt : "",
      };
    } else {
      this.creds = null;
    }

    const mem = this.state || emptyState();
    const saved = readJsonSafe(this.statePath);
    const disk = saved && typeof saved === "object" ? saved : {};
    this.state = {
      seenIds: mergeSeenIds(disk.seenIds, mem.seenIds),
      webhooks: mergeWebhooks(disk.webhooks, mem.webhooks),
    };
  }

  saveCreds(creds) {
    writeJsonAtomic(this.credsPath, creds);
    this.creds = creds;
  }

  saveState() {
    writeJsonAtomic(this.statePath, {
      seenIds: this.state.seenIds.slice(-MAX_SEEN_IDS),
      webhooks: this.state.webhooks,
    });
  }

  persistState() {
    try {
      this.saveState();
      return true;
    } catch (err) {
      process.stderr.write(`[dingtalk] 保存状态失败：${err?.message || err}\n`);
      return false;
    }
  }

  markSeen(msgId) {
    if (msgId && !this.state.seenIds.includes(msgId)) {
      this.state.seenIds.push(msgId);
      if (this.state.seenIds.length > MAX_SEEN_IDS) {
        this.state.seenIds = this.state.seenIds.slice(-MAX_SEEN_IDS);
      }
    }
    this.persistState();
  }

  enqueueOutbound(task) {
    const run = this.outboundChain.then(() => task());
    this.outboundChain = run.catch(() => {});
    return run;
  }

  queueNotice(conversationId, text) {
    void this.enqueueOutbound(() => this.sendReply(conversationId, text, [])).catch((err) => {
      process.stderr.write(`[dingtalk] 发送提示失败：${formatError(err)}\n`);
    });
  }

  clearLocal() {
    let deleteErr = null;
    for (const file of [this.credsPath, this.statePath]) {
      try {
        fs.unlinkSync(file);
      } catch (err) {
        if (err?.code !== "ENOENT" && !deleteErr) {
          deleteErr = err;
        }
      }
    }
    try {
      fs.rmSync(this.mediaDir, { recursive: true, force: true });
    } catch (err) {
      process.stderr.write(`[dingtalk] 清理临时图片目录失败：${err?.message || err}\n`);
    }
    if (deleteErr) throw deleteErr;
    this.creds = null;
    this.state = emptyState();
    this.tokenCache = null;
    this.tokenPromise = null;
    this.pendingPairings.clear();
    this.pairAttempt = 0;
    this.failedPairAttempts = 0;
  }

  expireSession() {
    this.creds = null;
    this.state = emptyState();
    this.tokenCache = null;
    this.tokenPromise = null;
    this.pendingPairings.clear();
    this.pairAttempt = 0;
    this.failedPairAttempts = 0;
    this.emitStatus("expired", { reason: "session", message: MSG_SESSION_EXPIRED });
    try {
      this.clearLocal();
    } catch (err) {
      process.stderr.write(`[dingtalk] 凭据失效后清理本地文件失败：${err?.message || err}\n`);
    }
  }

  emitStatus(state, extra = {}) {
    this.emit({ type: "status", state, ...extra });
  }

  accountLabel() {
    return maskAccount(this.creds?.ownerNick || this.creds?.ownerId);
  }

  async postJson(url, body, headers = {}, timeoutMs = HTTP_TIMEOUT_MS, signal) {
    const ctrl = createTimeoutController(timeoutMs, signal);
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Connection: "close",
          ...headers,
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      const data = parseJsonBody(text);
      return { ok: res.ok, status: res.status, data };
    } finally {
      ctrl.cleanup();
    }
  }

  async withRetry(fn, signal) {
    const attempts = Math.max(1, this.sendRetryAttempts);
    let lastErr = null;
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (this.stopping || signal?.aborted || !isRetryableSendError(err)) {
          throw err;
        }
        if (i + 1 < attempts) {
          const delay = this.sendRetryDelayMs * 2 ** i;
          if (delay > 0) await sleep(delay, signal);
          if (this.stopping || signal?.aborted) throw err;
        }
      }
    }
    throw lastErr;
  }

  async getAccessToken(signal, { forceRefresh = false } = {}) {
    if (!this.creds?.clientId || !this.creds?.clientSecret) {
      throw new Error("未登录");
    }
    const now = this.now();
    if (!forceRefresh && this.tokenCache && this.tokenCache.expiresAt > now) {
      return this.tokenCache.token;
    }
    if (!forceRefresh && this.tokenPromise) {
      return await this.tokenPromise;
    }

    const clientId = this.creds.clientId;
    const clientSecret = this.creds.clientSecret;
    const fetchToken = async () => {
      const res = await this.postJson(
        `${this.apiBaseUrl}/v1.0/oauth2/accessToken`,
        { appKey: clientId, appSecret: clientSecret },
        {},
        HTTP_TIMEOUT_MS,
        signal,
      );
      if (!res.ok || !res.data?.accessToken) {
        if (isInvalidCredentialsError(res.status, res.data)) {
          const err = new Error(res.data?.message || `凭据无效（HTTP ${res.status}）`);
          err.isInvalidCredentials = true;
          err.status = res.status;
          this.expireSession();
          throw err;
        }
        const err = new Error(
          res.data?.message || res.data?.errmsg || `获取令牌失败（HTTP ${res.status}）`,
        );
        err.status = res.status;
        throw err;
      }
      const token = String(res.data.accessToken).trim();
      const expireIn = Number(res.data.expireIn) || 7200;
      const ttlMs = Math.max(0, expireIn - TOKEN_REFRESH_MARGIN_SEC) * 1000;
      this.tokenCache = { token, expiresAt: this.now() + ttlMs };
      return token;
    };

    const promise = fetchToken().finally(() => {
      if (this.tokenPromise === promise) this.tokenPromise = null;
    });
    this.tokenPromise = promise;
    return await promise;
  }

  async startWithSaved() {
    this.stopping = false;
    this.loadLocal();
    if (!this.creds?.clientId || !this.creds?.clientSecret) {
      this.emitStatus("disconnected");
      return;
    }
    this.emitStatus("connecting", {
      ...(this.creds.ownerId ? { account: this.accountLabel() } : {}),
      message: MSG_RECONNECTING,
    });
    void this.runStreamLoop();
  }

  async startAuth() {
    this.stopping = false;
    this.stopLoops();
    const abort = new AbortController();
    this.authAbort = abort;
    this.emitStatus("connecting", { message: "正在获取钉钉二维码…" });

    try {
      const initRes = await this.postJson(
        `${this.oapiBaseUrl}/app/registration/init`,
        { source: REGISTRATION_SOURCE },
        {},
        HTTP_TIMEOUT_MS,
        abort.signal,
      );
      if (!initRes.ok) {
        throw new Error(`初始化注册失败（HTTP ${initRes.status}）`);
      }
      if (initRes.data?.errcode !== 0 || !String(initRes.data?.nonce || "").trim()) {
        throw new Error(initRes.data?.errmsg || "初始化注册失败");
      }
      const nonce = String(initRes.data.nonce).trim();

      const beginRes = await this.postJson(
        `${this.oapiBaseUrl}/app/registration/begin`,
        { nonce },
        {},
        HTTP_TIMEOUT_MS,
        abort.signal,
      );
      if (!beginRes.ok) {
        throw new Error(`获取二维码失败（HTTP ${beginRes.status}）`);
      }
      if (beginRes.data?.errcode !== 0) {
        throw new Error(beginRes.data?.errmsg || "获取二维码失败");
      }
      const deviceCode = String(beginRes.data.device_code || "").trim();
      const qrUrl = String(beginRes.data.verification_uri_complete || "").trim();
      if (!deviceCode || !qrUrl) {
        throw new Error("钉钉未返回有效二维码");
      }
      const expiresInSec = Number(beginRes.data.expires_in);
      const intervalSec = Number(beginRes.data.interval);
      const timeoutMs =
        this.qrTimeoutMs != null
          ? this.qrTimeoutMs
          : (Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec : 7200) * 1000;
      const pollIntervalMs =
        this.qrPollIntervalMs != null
          ? this.qrPollIntervalMs
          : Math.max(
              1000,
              (Number.isFinite(intervalSec) && intervalSec > 0 ? intervalSec : 3) * 1000,
            );

      this.emitStatus("qr", { qrUrl, message: MSG_QR_PROMPT });

      const startedAt = this.now();
      while (!abort.signal.aborted && !this.stopping) {
        if (this.now() - startedAt >= timeoutMs) {
          this.emitStatus("expired", { reason: "qr", message: MSG_QR_EXPIRED });
          return;
        }
        await sleep(pollIntervalMs, abort.signal);
        if (abort.signal.aborted || this.stopping) return;

        let pollRes;
        try {
          pollRes = await this.postJson(
            `${this.oapiBaseUrl}/app/registration/poll`,
            { device_code: deviceCode },
            {},
            HTTP_TIMEOUT_MS,
            abort.signal,
          );
        } catch (err) {
          if (abort.signal.aborted || this.stopping) return;
          process.stderr.write(`[dingtalk] 轮询注册状态异常：${formatError(err)}\n`);
          continue;
        }

        if (!pollRes.ok) {
          if (pollRes.status === 429 || pollRes.status >= 500) continue;
          throw new Error(`查询扫码状态失败（HTTP ${pollRes.status}）`);
        }
        if (pollRes.data?.errcode !== undefined && pollRes.data.errcode !== 0) {
          throw new Error(pollRes.data.errmsg || `注册状态错误（${pollRes.data.errcode}）`);
        }

        const status = String(pollRes.data?.status || "")
          .trim()
          .toUpperCase();
        if (status === "WAITING" || !status) {
          continue;
        }
        if (status === "SUCCESS") {
          const clientId = String(pollRes.data.client_id || "").trim();
          const clientSecret = String(pollRes.data.client_secret || "").trim();
          if (!clientId || !clientSecret) {
            throw new Error("授权成功但未返回机器人凭据");
          }
          this.clearLocal();
          this.saveCreds({
            clientId,
            clientSecret,
            ownerId: "",
            ownerNick: "",
            robotCode: "",
            savedAt: new Date().toISOString(),
          });
          this.emitStatus("connecting", { message: MSG_RECONNECTING });
          void this.runStreamLoop();
          return;
        }
        if (status === "EXPIRED") {
          this.emitStatus("expired", { reason: "qr", message: MSG_QR_EXPIRED });
          return;
        }
        if (status === "FAIL") {
          const reason = String(pollRes.data?.fail_reason || "").trim();
          this.emitStatus("expired", { reason: "qr", message: reason || MSG_AUTH_FAILED });
          return;
        }
      }
    } catch (err) {
      if (!abort.signal.aborted && !this.stopping) {
        this.emitStatus("error", { message: err?.message || "钉钉连接失败" });
      }
    } finally {
      if (this.authAbort === abort) this.authAbort = null;
    }
  }

  async openGatewayConnection(signal) {
    if (!this.creds?.clientId || !this.creds?.clientSecret) {
      throw new Error("未登录");
    }
    const res = await this.postJson(
      `${this.apiBaseUrl}/v1.0/gateway/connections/open`,
      {
        clientId: this.creds.clientId,
        clientSecret: this.creds.clientSecret,
        subscriptions: [{ type: "CALLBACK", topic: STREAM_CALLBACK_TOPIC }],
        ua: STREAM_UA,
      },
      {},
      HTTP_TIMEOUT_MS,
      signal,
    );

    if (!res.ok || !res.data?.endpoint || !res.data?.ticket) {
      if (isInvalidCredentialsError(res.status, res.data)) {
        const err = new Error(res.data?.message || `机器人凭据无效（HTTP ${res.status}）`);
        err.isInvalidCredentials = true;
        err.status = res.status;
        throw err;
      }
      const err = new Error(
        res.data?.message || res.data?.errmsg || `打开网关失败（HTTP ${res.status}）`,
      );
      err.status = res.status;
      throw err;
    }

    const endpoint = String(res.data.endpoint).trim();
    const ticket = String(res.data.ticket).trim();
    if (!isValidStreamEndpoint(endpoint)) {
      throw new Error("钉钉网关返回了无效的 Stream 地址");
    }
    return { endpoint, ticket };
  }

  sendWsFrame(ws, payload) {
    if (ws?.readyState !== 1) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch (err) {
      process.stderr.write(`[dingtalk] 发送 Stream ACK 失败：${formatError(err)}\n`);
    }
  }

  clearLivenessTimer() {
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
  }

  closeCurrentSocket() {
    this.clearLivenessTimer();
    const ws = this.socket;
    this.socket = null;
    if (!ws) return;
    try {
      if (ws.readyState === 0 || ws.readyState === 1) {
        ws.close(1000, "closed");
      }
    } catch {}
  }

  async runStreamLoop() {
    if (this.streamAbort) this.streamAbort.abort();
    const abort = new AbortController();
    this.streamAbort = abort;

    let consecutiveFailures = 0;
    let reportedOnline = false;
    let degraded = false;

    const isActive = () =>
      !abort.signal.aborted &&
      !this.stopping &&
      this.streamAbort === abort &&
      Boolean(this.creds?.clientId) &&
      Boolean(this.creds?.clientSecret);

    while (isActive()) {
      let gateway;
      try {
        gateway = await this.openGatewayConnection(abort.signal);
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
            ...(this.creds?.ownerId ? { account: this.accountLabel() } : {}),
            message: `钉钉连接异常，正在自动重试（${formatError(err)}）`,
          });
        }
        const delay = this.computeReconnectDelay(consecutiveFailures);
        await sleep(delay, abort.signal);
        continue;
      }

      if (!isActive()) return;
      const wsUrl = `${gateway.endpoint}?ticket=${encodeURIComponent(gateway.ticket)}`;
      const emitOnline = () => {
        if (this.creds?.ownerId) {
          this.emitStatus("connected", { account: this.accountLabel() });
        } else {
          if (this.pairAttempt < 1) this.pairAttempt = 1;
          this.emitStatus("need_pin", {
            attempt: this.pairAttempt,
            message: MSG_NEED_PAIR,
          });
        }
      };

      const outcome = await this.runSocketSession(
        wsUrl,
        abort.signal,
        isActive,
        () => {
          if (!reportedOnline && !degraded) {
            reportedOnline = true;
            emitOnline();
          }
        },
        () => {
          consecutiveFailures = 0;
          if (!reportedOnline || degraded) {
            reportedOnline = true;
            degraded = false;
            emitOnline();
          }
        },
      );

      if (!isActive()) return;
      if (outcome.serverDisconnect) {
        // 服务端主动下发 SYSTEM/disconnect，立刻无故障计数重连
        continue;
      }

      consecutiveFailures++;
      if (consecutiveFailures >= CONNECT_FAILURE_THRESHOLD && !degraded) {
        degraded = true;
        this.emitStatus("error", {
          ...(this.creds?.ownerId ? { account: this.accountLabel() } : {}),
          message: `钉钉连接异常，正在自动重试（${formatError(outcome.error || "连接已断开")}）`,
        });
      }
      const delay = this.computeReconnectDelay(consecutiveFailures);
      await sleep(delay, abort.signal);
    }
  }

  computeReconnectDelay(attempt) {
    const exp = this.reconnectBaseMs * 2 ** Math.min(Math.max(0, attempt - 1), 6);
    const jitter =
      this.reconnectJitterMs > 0 ? Math.floor(Math.random() * this.reconnectJitterMs) : 0;
    return Math.min(exp + jitter, this.reconnectMaxMs);
  }

  runSocketSession(wsUrl, signal, isActive, onOpen, onHealthy) {
    return new Promise((resolve) => {
      if (!isActive()) {
        resolve({ serverDisconnect: false, healthy: false });
        return;
      }
      let ws;
      try {
        ws = new this.WebSocketImpl(wsUrl);
      } catch (err) {
        resolve({ serverDisconnect: false, healthy: false, error: err });
        return;
      }

      this.socket = ws;
      let settled = false;
      let serverDisconnect = false;
      let healthy = false;
      let stableTimer = null;
      let lastError = null;
      let lastActivityAt = this.now();

      const clearStableTimer = () => {
        if (stableTimer) {
          clearTimeout(stableTimer);
          stableTimer = null;
        }
      };

      const markHealthy = () => {
        if (settled || healthy || !isActive() || this.socket !== ws) return;
        healthy = true;
        clearStableTimer();
        onHealthy?.();
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        clearStableTimer();
        this.clearLivenessTimer();
        signal?.removeEventListener("abort", onAbort);
        if (this.socket === ws) this.socket = null;
        resolve({ serverDisconnect, healthy, error: lastError });
      };

      const onAbort = () => {
        try {
          ws.close(1000, "aborted");
        } catch {}
        finish();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const checkInterval = Math.max(1000, Math.min(30000, Math.floor(this.livenessTimeoutMs / 3)));
      this.clearLivenessTimer();
      this.livenessTimer = setInterval(() => {
        if (!isActive() || this.socket !== ws) {
          this.clearLivenessTimer();
          return;
        }
        if (this.now() - lastActivityAt > this.livenessTimeoutMs) {
          lastError = new Error("Stream 心跳超时");
          try {
            ws.close(4000, "liveness timeout");
          } catch {}
          finish();
        }
      }, checkInterval);
      if (typeof this.livenessTimer.unref === "function") {
        this.livenessTimer.unref();
      }

      ws.addEventListener("open", () => {
        if (!isActive() || this.socket !== ws) {
          try {
            ws.close(1000, "stale");
          } catch {}
          finish();
          return;
        }
        lastActivityAt = this.now();
        onOpen();
        if (this.stableConnectionMs > 0) {
          stableTimer = setTimeout(markHealthy, this.stableConnectionMs);
          if (typeof stableTimer.unref === "function") {
            stableTimer.unref();
          }
        }
      });

      ws.addEventListener("message", (event) => {
        if (!isActive() || this.socket !== ws) return;
        lastActivityAt = this.now();
        void this.handleWsMessage(
          ws,
          event?.data,
          signal,
          isActive,
          () => {
            serverDisconnect = true;
          },
          markHealthy,
        ).catch((err) => {
          process.stderr.write(`[dingtalk] 处理 Stream 帧失败：${formatError(err)}\n`);
        });
      });

      ws.addEventListener("error", (event) => {
        lastError = event?.error || new Error(event?.message || "WebSocket 连接错误");
      });

      ws.addEventListener("close", (event) => {
        if (!serverDisconnect && !lastError && event?.code && event.code !== 1000) {
          lastError = new Error(`WebSocket 关闭（${event.code}）`);
        }
        finish();
      });
    });
  }

  async handleWsMessage(ws, rawData, signal, isActive, markServerDisconnect, markHealthy) {
    const text = await decodeWsMessageData(rawData);
    if (!text?.trim()) return;
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    const type = frame?.type;
    const headers = frame?.headers && typeof frame.headers === "object" ? frame.headers : {};
    const topic = typeof headers.topic === "string" ? headers.topic : "";
    const messageId = typeof headers.messageId === "string" ? headers.messageId : "";

    if (type === "SYSTEM") {
      if (topic === "ping") {
        markHealthy?.();
        this.sendWsFrame(ws, {
          code: 200,
          headers: {
            contentType: "application/json",
            messageId,
          },
          message: "OK",
          data: frame.data,
        });
        return;
      }
      if (topic === "disconnect") {
        markServerDisconnect();
        this.sendWsFrame(ws, {
          code: 200,
          headers: {
            contentType: "application/json",
            messageId,
          },
          message: "OK",
          data: frame.data,
        });
        try {
          ws.close(1000, "server disconnect");
        } catch {}
        return;
      }
      return;
    }

    if (type === "CALLBACK" && topic === STREAM_CALLBACK_TOPIC) {
      markHealthy?.();
      // 立即 ACK，避免钉钉网关 60s 内重复推消息
      this.sendWsFrame(ws, {
        code: 200,
        headers: {
          contentType: "application/json",
          messageId,
        },
        message: "OK",
        data: JSON.stringify({ response: null }),
      });

      let payload;
      try {
        payload = typeof frame.data === "string" ? JSON.parse(frame.data) : frame.data;
      } catch {
        return;
      }
      if (!payload || typeof payload !== "object") return;
      await this.processInbound(payload, messageId, signal, isActive);
    }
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
    const webhookUrl = isValidDingtalkWebhook(entry.sessionWebhook) ? entry.sessionWebhook : null;
    if (
      webhookUrl &&
      (!entry.sessionWebhookExpiredTime ||
        entry.sessionWebhookExpiredTime > this.now() + WEBHOOK_EXPIRY_MARGIN_MS)
    ) {
      try {
        await this.postWebhookMarkdown(webhookUrl, DEFAULT_REPLY_TITLE, text);
        return;
      } catch (err) {
        if (
          entry.senderId &&
          (err?.isBusinessError || err?.status === 404 || err?.status === 410)
        ) {
          process.stderr.write(
            `[dingtalk] 配对 webhook 不可用，回退主动发送：${formatError(err)}\n`,
          );
        } else {
          throw err;
        }
      }
    }
    if (entry.senderId) {
      await this.batchSendToUser(
        entry.senderId,
        entry.robotCode || this.creds?.robotCode || this.creds?.clientId,
        "sampleMarkdown",
        { title: DEFAULT_REPLY_TITLE, text },
      );
    }
  }

  async handleUnboundDm(msg, msgId) {
    if (msgId && this.state.seenIds.includes(msgId)) return false;
    const senderId = extractSenderId(msg);
    if (!senderId) return false;

    const senderNick = typeof msg.senderNick === "string" ? msg.senderNick.trim() : "";
    const conversationId =
      typeof msg.conversationId === "string" && msg.conversationId.trim()
        ? msg.conversationId.trim()
        : senderId;
    const sessionWebhook = typeof msg.sessionWebhook === "string" ? msg.sessionWebhook.trim() : "";
    const sessionWebhookExpiredTime = Number(msg.sessionWebhookExpiredTime) || 0;
    const robotCode =
      typeof msg.robotCode === "string" && msg.robotCode.trim()
        ? msg.robotCode.trim()
        : this.creds?.clientId || "";

    this.pruneExpiredPairings();
    const code = this.generatePairingCode();
    while (this.pendingPairings.size >= MAX_PENDING_PAIRINGS) {
      const oldestKey = this.pendingPairings.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingPairings.delete(oldestKey);
    }

    const entry = {
      senderId,
      senderNick,
      conversationId,
      sessionWebhook,
      sessionWebhookExpiredTime,
      robotCode,
      expiresAt: this.now() + this.pairingTtlMs,
    };
    this.pendingPairings.set(code, entry);
    this.markSeen(msgId);

    const replyText = `乾元本人绑定配对码：${code}（5 分钟内有效）。请在电脑端乾元窗口输入此配对码完成绑定。`;
    void this.enqueueOutbound(() => this.sendPairingReply(entry, replyText)).catch((err) => {
      process.stderr.write(`[dingtalk] 发送配对码回复失败：${formatError(err)}\n`);
    });
    return true;
  }

  async handleAuthSubmit(rawCode) {
    if (!this.creds?.clientId || !this.creds?.clientSecret || this.creds.ownerId) {
      return;
    }
    const code = typeof rawCode === "string" ? rawCode.trim() : "";
    this.pruneExpiredPairings();
    const entry = code ? this.pendingPairings.get(code) : null;

    if (entry && entry.expiresAt > this.now()) {
      const nextCreds = {
        ...this.creds,
        ownerId: entry.senderId,
        ownerNick: entry.senderNick,
        robotCode: entry.robotCode || this.creds.clientId,
        savedAt: new Date().toISOString(),
      };
      try {
        this.saveCreds(nextCreds);
      } catch (err) {
        process.stderr.write(`[dingtalk] 保存绑定凭据失败：${formatError(err)}\n`);
        this.pairAttempt = Math.max(1, this.pairAttempt) + 1;
        this.emitStatus("need_pin", {
          attempt: this.pairAttempt,
          message: `保存绑定凭据失败（${formatError(err)}），请重试`,
        });
        return;
      }
      if (entry.conversationId && isValidDingtalkWebhook(entry.sessionWebhook)) {
        this.state.webhooks[entry.conversationId] = {
          url: entry.sessionWebhook,
          expiredTime: entry.sessionWebhookExpiredTime || 0,
        };
        this.persistState();
      }
      this.pendingPairings.clear();
      this.failedPairAttempts = 0;
      this.emitStatus("connected", { account: this.accountLabel() });
      void this.enqueueOutbound(() => this.sendPairingReply(entry, MSG_PAIR_CONFIRMED)).catch(
        (err) => {
          process.stderr.write(`[dingtalk] 发送绑定确认失败：${formatError(err)}\n`);
        },
      );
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
      message: MSG_PAIR_INVALID,
    });
  }

  async processInbound(msg, frameMessageId, signal, isActive) {
    if (!msg || typeof msg !== "object") return false;
    if (!this.creds?.clientId || !this.creds?.clientSecret) return false;
    // 严格仅处理私聊（conversationType === "1"），群聊一律静默忽略
    if (String(msg.conversationType) !== "1") return false;

    const msgId =
      (typeof msg.msgId === "string" && msg.msgId.trim()) ||
      (typeof frameMessageId === "string" && frameMessageId.trim()) ||
      "";

    // 未完成本人配对前绝不转发任何入站消息给 Core，仅下发 6 位配对码
    if (!this.creds.ownerId) {
      return await this.handleUnboundDm(msg, msgId);
    }

    const senderId = extractSenderId(msg);
    if (!senderId || senderId !== this.creds.ownerId) return false;
    if (msgId && (this.state.seenIds.includes(msgId) || this.inflightIds.has(msgId))) {
      return false;
    }

    const stillValid = () =>
      !signal?.aborted &&
      !this.stopping &&
      Boolean(this.creds?.ownerId) &&
      senderId === this.creds.ownerId &&
      (!isActive || isActive());

    const conversationId =
      typeof msg.conversationId === "string" && msg.conversationId.trim()
        ? msg.conversationId.trim()
        : senderId;
    const robotCode =
      (typeof msg.robotCode === "string" && msg.robotCode.trim()) ||
      this.creds.robotCode ||
      this.creds.clientId;
    if (typeof msg.robotCode === "string" && msg.robotCode.trim() && !this.creds.robotCode) {
      try {
        this.saveCreds({ ...this.creds, robotCode: msg.robotCode.trim() });
      } catch {}
    }

    if (isValidDingtalkWebhook(msg.sessionWebhook)) {
      this.state.webhooks[conversationId] = {
        url: msg.sessionWebhook.trim(),
        expiredTime: Number(msg.sessionWebhookExpiredTime) || 0,
      };
    }

    if (msgId) this.inflightIds.add(msgId);
    const texts = [];
    const images = [];
    let hasUnsupported = false;
    let imageFailures = 0;

    const abandon = () => {
      for (const p of images) removeFileQuiet(p);
      return false;
    };

    try {
      const msgtype = typeof msg.msgtype === "string" ? msg.msgtype.trim() : "";
      if (msgtype === "text") {
        const content = typeof msg.text?.content === "string" ? msg.text.content.trim() : "";
        if (content) texts.push(content);
      } else if (msgtype === "picture") {
        const content = resolveMessageContent(msg);
        const downloadCode =
          (typeof content?.downloadCode === "string" && content.downloadCode.trim()) ||
          (typeof msg.picture?.downloadCode === "string" && msg.picture.downloadCode.trim()) ||
          "";
        if (downloadCode) {
          const saved = await this.downloadImage(downloadCode, robotCode, signal);
          if (saved) images.push(saved);
          else imageFailures++;
          if (!stillValid()) return abandon();
        } else {
          imageFailures++;
        }
      } else if (msgtype === "richText") {
        const content = resolveMessageContent(msg);
        const list = Array.isArray(content?.richText)
          ? content.richText
          : Array.isArray(msg.richText?.richTextList)
            ? msg.richText.richTextList
            : [];
        let downloadAttempts = 0;
        for (const item of list) {
          if (!stillValid()) return abandon();
          if (!item || typeof item !== "object") continue;
          if (typeof item.text === "string" && item.text.trim()) {
            texts.push(item.text.trim());
          } else if (typeof item.downloadCode === "string" && item.downloadCode.trim()) {
            const itemType = typeof item.type === "string" ? item.type.trim() : "";
            if (itemType === "picture" || !itemType) {
              if (downloadAttempts < MAX_RICHTEXT_IMAGES) {
                downloadAttempts++;
                const saved = await this.downloadImage(item.downloadCode.trim(), robotCode, signal);
                if (saved) images.push(saved);
                else imageFailures++;
                if (!stillValid()) return abandon();
              }
            } else {
              hasUnsupported = true;
            }
          } else if (item.type && item.type !== "text") {
            hasUnsupported = true;
          }
        }
      } else {
        hasUnsupported = true;
      }

      if (!stillValid()) return abandon();

      if (texts.length === 0 && images.length === 0) {
        this.markSeen(msgId);
        if (imageFailures > 0) {
          this.queueNotice(conversationId, MSG_IMAGE_FAILED);
        } else if (hasUnsupported) {
          this.queueNotice(conversationId, MSG_UNSUPPORTED);
        }
        return true;
      }

      this.emit({
        type: "inbound",
        conversationId,
        text: texts.join("\n"),
        images,
        source: "dingtalk",
        untrusted: true,
        ...(imageFailures > 0 ? { imageFailures } : {}),
      });
      this.markSeen(msgId);
      if (imageFailures > 0) {
        this.queueNotice(conversationId, `有 ${imageFailures} 张图片接收失败，请重新发送。`);
      }
      return true;
    } finally {
      if (msgId) this.inflightIds.delete(msgId);
    }
  }

  async readLimitedBody(res, maxBytes, signal) {
    const contentLength = Number(res.headers?.get?.("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      return null;
    }
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const onAbort = () => {
        void reader.cancel().catch(() => {});
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            return null;
          }
          const { done, value } = await reader.read();
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            return null;
          }
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return null;
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        reader.releaseLock();
      }
      if (total === 0) return null;
      return Buffer.concat(chunks, total);
    }
    const arr = await res.arrayBuffer();
    if (signal?.aborted || arr.byteLength === 0 || arr.byteLength > maxBytes) return null;
    return Buffer.from(arr);
  }

  async callApiWithToken(endpoint, body, timeoutMs = HTTP_TIMEOUT_MS, signal) {
    const exec = async (forceRefresh) => {
      const token = await this.getAccessToken(signal, { forceRefresh });
      return await this.postJson(
        `${this.apiBaseUrl}${endpoint}`,
        body,
        { "x-acs-dingtalk-access-token": token },
        timeoutMs,
        signal,
      );
    };

    let res = await exec(false);
    if (!res.ok && isTokenExpiredResponse(res.status, res.data)) {
      this.tokenCache = null;
      res = await exec(true);
    }
    return res;
  }

  async downloadImage(downloadCode, robotCode, signal) {
    if (!downloadCode) return null;
    const dlTimeout = createTimeoutController(this.mediaTimeoutMs, signal);
    try {
      const res = await this.callApiWithToken(
        "/v1.0/robot/messageFiles/download",
        {
          downloadCode,
          robotCode: robotCode || this.creds?.robotCode || this.creds?.clientId,
        },
        this.mediaTimeoutMs,
        dlTimeout.signal,
      );
      if (!res.ok) return null;
      const downloadUrl =
        typeof res.data?.downloadUrl === "string" ? res.data.downloadUrl.trim() : "";
      if (!isValidHttpsUrl(downloadUrl)) return null;

      const fileRes = await this.fetchImpl(downloadUrl, {
        method: "GET",
        signal: dlTimeout.signal,
      });
      if (!fileRes.ok) {
        await fileRes.body?.cancel?.().catch(() => {});
        return null;
      }
      const buf = await this.readLimitedBody(fileRes, this.maxMediaBytes, dlTimeout.signal);
      if (!buf) return null;
      const ext = sniffImageExt(buf);
      if (!ext) return null;

      fs.mkdirSync(this.mediaDir, { recursive: true });
      const outPath = path.join(this.mediaDir, `${crypto.randomUUID()}${ext}`);
      fs.writeFileSync(outPath, buf);
      return outPath;
    } catch {
      return null;
    } finally {
      dlTimeout.cleanup();
    }
  }

  getActiveWebhook(conversationId) {
    if (!conversationId) return null;
    const entry = this.state.webhooks[conversationId];
    if (!entry || !isValidDingtalkWebhook(entry.url)) return null;
    if (entry.expiredTime > 0 && entry.expiredTime <= this.now() + WEBHOOK_EXPIRY_MARGIN_MS) {
      return null;
    }
    return entry.url;
  }

  async postWebhookMarkdown(webhookUrl, title, text) {
    return await this.withRetry(async () => {
      const res = await this.postJson(
        webhookUrl,
        {
          msgtype: "markdown",
          markdown: { title, text },
        },
        {},
        HTTP_TIMEOUT_MS,
      );
      if (!res.ok) {
        const err = new Error(res.data?.errmsg || res.data?.message || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      if (res.data?.errcode !== undefined && res.data.errcode !== 0) {
        const err = new Error(res.data.errmsg || `Webhook 发送失败（错误码 ${res.data.errcode}）`);
        err.isBusinessError = true;
        err.errcode = res.data.errcode;
        throw err;
      }
      return res.data;
    });
  }

  async batchSendToUser(userId, robotCode, msgKey, msgParamObj) {
    if (!userId) throw new Error("缺少目标用户 ID");
    return await this.withRetry(async () => {
      const res = await this.callApiWithToken("/v1.0/robot/oToMessages/batchSend", {
        robotCode: robotCode || this.creds?.robotCode || this.creds?.clientId,
        userIds: [userId],
        msgKey,
        msgParam: JSON.stringify(msgParamObj),
      });
      if (!res.ok) {
        const err = new Error(res.data?.message || res.data?.errmsg || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      if (res.data?.errcode !== undefined && res.data.errcode !== 0) {
        const err = new Error(res.data.errmsg || `发送消息失败（错误码 ${res.data.errcode}）`);
        err.isBusinessError = true;
        err.errcode = res.data.errcode;
        throw err;
      }
      return res.data;
    });
  }

  async uploadImageMedia(raw, ext) {
    return await this.withRetry(async () => {
      const exec = async (forceRefresh) => {
        const token = await this.getAccessToken(undefined, { forceRefresh });
        const { contentType, body } = buildMultipartFormData(
          "media",
          `image${ext}`,
          mimeForExt(ext),
          raw,
        );
        const ctrl = createTimeoutController(this.mediaTimeoutMs);
        try {
          const res = await this.fetchImpl(
            `${this.oapiBaseUrl}/media/upload?access_token=${encodeURIComponent(token)}&type=image`,
            {
              method: "POST",
              headers: {
                "Content-Type": contentType,
                Connection: "close",
              },
              body,
              signal: ctrl.signal,
            },
          );
          const text = await res.text();
          return { ok: res.ok, status: res.status, data: parseJsonBody(text) };
        } finally {
          ctrl.cleanup();
        }
      };

      let res = await exec(false);
      if (isTokenExpiredResponse(res.status, res.data)) {
        this.tokenCache = null;
        res = await exec(true);
      }
      if (!res.ok) {
        const err = new Error(res.data?.errmsg || `上传图片失败（HTTP ${res.status}）`);
        err.status = res.status;
        throw err;
      }
      if (res.data?.errcode !== undefined && res.data.errcode !== 0) {
        const err = new Error(res.data.errmsg || `上传图片失败（错误码 ${res.data.errcode}）`);
        err.isBusinessError = true;
        err.errcode = res.data.errcode;
        throw err;
      }
      const mediaId = typeof res.data?.media_id === "string" ? res.data.media_id.trim() : "";
      if (!mediaId) {
        const err = new Error("上传图片未返回 media_id");
        err.isBusinessError = true;
        throw err;
      }
      return mediaId;
    });
  }

  async sendImage(imagePath) {
    if (!this.creds?.ownerId) return;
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
    await this.batchSendToUser(
      this.creds.ownerId,
      this.creds.robotCode || this.creds.clientId,
      "sampleImageMsg",
      { photoURL: mediaId },
    );
  }

  async sendReply(conversationId, text, images = []) {
    if (!this.creds?.clientId || !this.creds?.clientSecret) {
      process.stderr.write("[dingtalk] send_reply 跳过：未登录\n");
      return;
    }
    const normalized = typeof text === "string" ? text.replace(/\r\n/g, "\n").trim() : "";
    const chunks = chunkText(normalized, MAX_TEXT_CHUNK);

    for (const chunk of chunks) {
      const webhookUrl = this.getActiveWebhook(conversationId);
      if (webhookUrl) {
        try {
          await this.postWebhookMarkdown(webhookUrl, DEFAULT_REPLY_TITLE, chunk);
          continue;
        } catch (err) {
          // sessionWebhook 失效或过期时回退至主动单聊 API
          if (
            this.creds.ownerId &&
            (err?.isBusinessError || err?.status === 404 || err?.status === 410)
          ) {
            delete this.state.webhooks[conversationId];
            this.persistState();
          } else {
            throw err;
          }
        }
      }
      if (!this.creds.ownerId) {
        process.stderr.write(
          "[dingtalk] send_reply 跳过：缺少可用 sessionWebhook 且尚未绑定 ownerId\n",
        );
        return;
      }
      await this.batchSendToUser(
        this.creds.ownerId,
        this.creds.robotCode || this.creds.clientId,
        "sampleMarkdown",
        { title: DEFAULT_REPLY_TITLE, text: chunk },
      );
    }

    for (const imagePath of Array.isArray(images) ? images : []) {
      if (typeof imagePath === "string" && imagePath) {
        await this.sendImage(imagePath);
      }
    }
  }

  // 钉钉机器人无“正在输入”状态接口，尽力空操作
  async setTyping() {}

  stopLoops() {
    if (this.authAbort) {
      this.authAbort.abort();
      this.authAbort = null;
    }
    if (this.streamAbort) {
      this.streamAbort.abort();
      this.streamAbort = null;
    }
    this.closeCurrentSocket();
  }

  async logout() {
    this.stopping = true;
    this.closeCurrentSocket();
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
          process.stderr.write(`[dingtalk] send_reply 失败：${formatError(err)}\n`);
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
  const bridge = new DingtalkBridge();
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
        process.stderr.write(`[dingtalk] 命令处理失败：${formatError(err)}\n`);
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
  DingtalkBridge,
  buildMultipartFormData,
  chunkText,
  enableEnvProxy,
  formatError,
  isInvalidCredentialsError,
  isRetryableSendError,
  isValidDingtalkWebhook,
  isValidStreamEndpoint,
  maskAccount,
  mergeSeenIds,
  resolveMessageContent,
  sniffImageExt,
};
