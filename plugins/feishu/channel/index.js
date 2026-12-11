// 乾元飞书 / Lark 渠道插件（官方 RFC 8628 扫码建机器人 + WebSocket pbbp2 长连接，仅支持文字与图片）。
// 零第三方依赖，直接由内置 Node.js 24 运行；通过 stdin/stdout JSONL 与薄壳 ChannelHost 通信。

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const readline = require("node:readline");

const FEISHU_ACCOUNTS_BASE = "https://accounts.feishu.cn";
const LARK_ACCOUNTS_BASE = "https://accounts.larksuite.com";
const FEISHU_OPEN_BASE = "https://open.feishu.cn";
const LARK_OPEN_BASE = "https://open.larksuite.com";
const REGISTRATION_PATH = "/oauth/v1/app/registration";
const WS_ENDPOINT_PATH = "/callback/ws/endpoint";
const TENANT_TOKEN_PATH = "/open-apis/auth/v3/tenant_access_token/internal";
const IM_MESSAGES_PATH = "/open-apis/im/v1/messages";
const IM_IMAGES_PATH = "/open-apis/im/v1/images";

const ALLOWED_FEISHU_HOST_RE = /(?:^|\.)(?:feishu\.cn|larksuite\.com)$/i;

const FRAME_TYPE_CONTROL = 0;
const FRAME_TYPE_DATA = 1;

const MAX_TEXT_CHUNK = 4000;
const MAX_SEEN_IDS = 500;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_INBOUND_IMAGES = 4;
const MAX_FRAGMENT_COUNT = 64;
const MAX_ASSEMBLED_BYTES = 4 * 1024 * 1024;
const FRAGMENT_TTL_MS = 15000;

const DEFAULT_HTTP_TIMEOUT_MS = 15000;
const DEFAULT_MEDIA_TIMEOUT_MS = 30000;
const DEFAULT_PING_INTERVAL_MS = 120000;
const DEFAULT_LIVENESS_TIMEOUT_MS = 30000;
const DEFAULT_STABLE_CONNECTION_MS = 15000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15000;
const DEFAULT_RECONNECT_BASE_MS = 2000;
const DEFAULT_RECONNECT_MAX_MS = 60000;
const DEFAULT_RECONNECT_JITTER_MS = 1500;
const DEFAULT_QR_POLL_INTERVAL_MS = 5000;
const DEFAULT_QR_SLOW_DOWN_STEP_MS = 5000;
const DEFAULT_QR_EXPIRES_MS = 600000;
const WS_FAILURE_THRESHOLD = 3;
const SEND_RETRY_ATTEMPTS = 3;
const DEFAULT_SEND_RETRY_DELAY_MS = 500;

// 凭据永久失效错误码（认证/长连接握手接口返回时直接清理本地凭据并提示重新扫码）
const CREDENTIAL_ERROR_CODES = new Set([403, 514, 10003, 10014, 20001, 99991663]);
// 业务接口返回 token 失效时可先强制刷新一次 tenant_access_token
const TOKEN_REFRESH_ERROR_CODES = new Set([99991661, 99991663, 99991664, 99991668]);

const MSG_CONNECTING = "正在连接飞书…";
const MSG_QR_PROMPT = "请使用手机飞书扫码，一键创建或绑定个人机器人";
const MSG_QR_EXPIRED = "二维码已过期，请刷新二维码";
const MSG_QR_DENIED = "已取消授权，请重新扫码";
const MSG_SESSION_EXPIRED = "飞书应用凭据已失效，请重新扫码连接";
const MSG_UNSUPPORTED = "暂只支持文字和图片消息。";
const MSG_IMAGE_FAILED = "图片接收失败，请重新发送。";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

// ---------------------------------------------------------------------------
// 通用工具函数
// ---------------------------------------------------------------------------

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
      process.stderr.write(`[feishu] 清理临时文件失败：${err?.message || err}\n`);
    }
  }
}

/**
 * Node 原生 fetch / WebSocket 默认不读取 HTTPS_PROXY / HTTP_PROXY。宿主未设置 NODE_USE_ENV_PROXY 时，
 * 若运行时提供 http.setGlobalProxyFromEnv（Node >= 24.14），在启动时按环境变量启用内置代理。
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
    process.stderr.write(`[feishu] 启用系统代理失败：${err?.message || err}\n`);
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

/** 轻量清理 Markdown，保留清晰可读的飞书纯文本。 */
function stripMarkdown(input) {
  if (typeof input !== "string") return "";
  return input
    .replace(/\r\n/g, "\n")
    .replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_, code) => code.trimEnd())
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt) => (alt ? `[图片: ${alt}]` : ""))
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, "$1$2")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 按上限切分回复，优先在段落、换行与空格边界切开。 */
function chunkText(text, limit = MAX_TEXT_CHUNK) {
  const chars = Array.from(text);
  if (chars.length <= limit) return text ? [text] : [];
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

function maskAccount(id) {
  if (typeof id !== "string" || !id) return undefined;
  const trimmed = id.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 8) return trimmed;
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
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
  if (!err || err.isBusinessError || err.isAuthExpired || err instanceof SyntaxError) return false;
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
    if (signal?.aborted || ms <= 0) {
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

function buildQrUrl(rawUri) {
  if (typeof rawUri !== "string" || !rawUri.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUri.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (!parsed.hostname || !ALLOWED_FEISHU_HOST_RE.test(parsed.hostname)) return null;
  if (!parsed.searchParams.has("from")) {
    parsed.searchParams.set("from", "primus");
  }
  return parsed.toString();
}

// ---------------------------------------------------------------------------
// 零依赖 Protobuf 编解码器（严格对应 larksuite/node-sdk pbbp2.Frame / Header）
//
// message Header {
//   required string key = 1;
//   required string value = 2;
// }
// message Frame {
//   required uint64 SeqID = 1;
//   required uint64 LogID = 2;
//   required int32 service = 3;
//   required int32 method = 4;
//   repeated Header headers = 5;
//   optional string payloadEncoding = 6;
//   optional string payloadType = 7;
//   optional bytes payload = 8;
//   optional string LogIDNew = 9;
// }
// ---------------------------------------------------------------------------

function pushVarint64(out, value) {
  let v = BigInt.asUintN(64, BigInt(value));
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

function pushTag(out, fieldNumber, wireType) {
  pushVarint64(out, (fieldNumber << 3) | wireType);
}

function pushBytesField(out, fieldNumber, bytes) {
  pushTag(out, fieldNumber, 2);
  pushVarint64(out, bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out.push(bytes[i]);
  }
}

function pushStringField(out, fieldNumber, str) {
  pushBytesField(out, fieldNumber, textEncoder.encode(String(str)));
}

function encodeHeaderBytes(header) {
  const out = [];
  pushStringField(out, 1, header?.key ?? "");
  pushStringField(out, 2, header?.value ?? "");
  return Uint8Array.from(out);
}

function encodeFrame(frame) {
  const out = [];
  // proto2 required 字段 1..4 始终写出
  pushTag(out, 1, 0);
  pushVarint64(out, frame?.SeqID ?? 0n);

  pushTag(out, 2, 0);
  pushVarint64(out, frame?.LogID ?? 0n);

  pushTag(out, 3, 0);
  pushVarint64(out, (frame?.service ?? 0) | 0);

  pushTag(out, 4, 0);
  pushVarint64(out, (frame?.method ?? 0) | 0);

  if (Array.isArray(frame?.headers)) {
    for (const h of frame.headers) {
      pushBytesField(out, 5, encodeHeaderBytes(h));
    }
  }
  if (frame?.payloadEncoding != null) {
    pushStringField(out, 6, frame.payloadEncoding);
  }
  if (frame?.payloadType != null) {
    pushStringField(out, 7, frame.payloadType);
  }
  if (frame?.payload != null) {
    const payloadBytes =
      frame.payload instanceof Uint8Array
        ? frame.payload
        : frame.payload instanceof ArrayBuffer
          ? new Uint8Array(frame.payload)
          : textEncoder.encode(String(frame.payload));
    pushBytesField(out, 8, payloadBytes);
  }
  if (frame?.LogIDNew != null) {
    pushStringField(out, 9, frame.LogIDNew);
  }
  return Uint8Array.from(out);
}

function readVarint64(buf, state, end) {
  let result = 0n;
  let shift = 0n;
  let count = 0;
  while (state.pos < end) {
    const b = buf[state.pos++];
    count++;
    if (count > 10) throw new Error("protobuf varint 溢出");
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return BigInt.asUintN(64, result);
    shift += 7n;
  }
  throw new Error("protobuf varint 意外截断");
}

function readUint32(buf, state, end) {
  return Number(BigInt.asUintN(32, readVarint64(buf, state, end)));
}

function readInt32(buf, state, end) {
  return Number(BigInt.asIntN(32, readVarint64(buf, state, end)));
}

function readBytes(buf, state, end) {
  const len = readUint32(buf, state, end);
  if (state.pos + len > end) {
    throw new Error("protobuf 长度前缀字段超出边界");
  }
  const slice = buf.subarray(state.pos, state.pos + len);
  state.pos += len;
  return slice;
}

function skipField(buf, state, end, wireType) {
  switch (wireType) {
    case 0:
      readVarint64(buf, state, end);
      return;
    case 1:
      if (state.pos + 8 > end) throw new Error("protobuf 64 位字段超出边界");
      state.pos += 8;
      return;
    case 2:
      readBytes(buf, state, end);
      return;
    case 5:
      if (state.pos + 4 > end) throw new Error("protobuf 32 位字段超出边界");
      state.pos += 4;
      return;
    default:
      throw new Error(`不支持的 protobuf wireType: ${wireType}`);
  }
}

function decodeHeader(buf, start, end) {
  const state = { pos: start };
  let key = "";
  let value = "";
  while (state.pos < end) {
    const tag = readUint32(buf, state, end);
    const fieldNumber = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNumber === 1 && wireType === 2) {
      key = textDecoder.decode(readBytes(buf, state, end));
    } else if (fieldNumber === 2 && wireType === 2) {
      value = textDecoder.decode(readBytes(buf, state, end));
    } else {
      skipField(buf, state, end, wireType);
    }
  }
  return { key, value };
}

function decodeFrame(raw) {
  const buf =
    raw instanceof Uint8Array
      ? raw
      : raw instanceof ArrayBuffer
        ? new Uint8Array(raw)
        : ArrayBuffer.isView(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : null;
  if (!buf) throw new Error("无效的二进制帧数据");

  const state = { pos: 0 };
  const end = buf.length;
  const frame = {
    SeqID: 0n,
    LogID: 0n,
    service: 0,
    method: 0,
    headers: [],
  };
  let hasSeqID = false;
  let hasLogID = false;
  let hasService = false;
  let hasMethod = false;

  while (state.pos < end) {
    const tag = readUint32(buf, state, end);
    const fieldNumber = tag >>> 3;
    const wireType = tag & 7;
    switch (fieldNumber) {
      case 1:
        if (wireType !== 0) throw new Error("SeqID wireType 错误");
        frame.SeqID = readVarint64(buf, state, end);
        hasSeqID = true;
        break;
      case 2:
        if (wireType !== 0) throw new Error("LogID wireType 错误");
        frame.LogID = readVarint64(buf, state, end);
        hasLogID = true;
        break;
      case 3:
        if (wireType !== 0) throw new Error("service wireType 错误");
        frame.service = readInt32(buf, state, end);
        hasService = true;
        break;
      case 4:
        if (wireType !== 0) throw new Error("method wireType 错误");
        frame.method = readInt32(buf, state, end);
        hasMethod = true;
        break;
      case 5: {
        if (wireType !== 2) throw new Error("headers wireType 错误");
        const slice = readBytes(buf, state, end);
        frame.headers.push(decodeHeader(slice, 0, slice.length));
        break;
      }
      case 6:
        if (wireType !== 2) throw new Error("payloadEncoding wireType 错误");
        frame.payloadEncoding = textDecoder.decode(readBytes(buf, state, end));
        break;
      case 7:
        if (wireType !== 2) throw new Error("payloadType wireType 错误");
        frame.payloadType = textDecoder.decode(readBytes(buf, state, end));
        break;
      case 8:
        if (wireType !== 2) throw new Error("payload wireType 错误");
        frame.payload = Uint8Array.from(readBytes(buf, state, end));
        break;
      case 9:
        if (wireType !== 2) throw new Error("LogIDNew wireType 错误");
        frame.LogIDNew = textDecoder.decode(readBytes(buf, state, end));
        break;
      default:
        skipField(buf, state, end, wireType);
        break;
    }
  }
  if (!hasSeqID || !hasLogID || !hasService || !hasMethod) {
    throw new Error("pbbp2.Frame 缺少必填字段");
  }
  return frame;
}

function headersToMap(headers) {
  const map = Object.create(null);
  if (!Array.isArray(headers)) return map;
  for (const h of headers) {
    if (h && typeof h.key === "string") {
      map[h.key] = typeof h.value === "string" ? h.value : "";
    }
  }
  return map;
}

/** 分片重组器：处理飞书 WebSocket 大事件多帧传输（headers: message_id / sum / seq）。 */
class FrameAssembler {
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? FRAGMENT_TTL_MS;
    this.maxBytes = options.maxBytes ?? MAX_ASSEMBLED_BYTES;
    this.cache = new Map();
  }

  prune(now = Date.now()) {
    for (const [key, entry] of this.cache.entries()) {
      if (now - entry.createdAt > this.ttlMs) {
        this.cache.delete(key);
      }
    }
  }

  clear() {
    this.cache.clear();
  }

  merge({ messageId, sum, seq, data }) {
    const payload = data instanceof Uint8Array ? data : new Uint8Array(0);
    const total = Number(sum ?? 1);
    const index = Number(seq ?? 0);
    if (
      !Number.isInteger(total) ||
      total <= 0 ||
      total > MAX_FRAGMENT_COUNT ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= total
    ) {
      throw new Error(`无效的分片元数据（sum=${sum}, seq=${seq}）`);
    }
    if (total === 1) {
      if (payload.byteLength > this.maxBytes) {
        throw new Error("事件帧超出大小上限");
      }
      return payload;
    }
    if (typeof messageId !== "string" || !messageId) {
      throw new Error("多帧事件缺少 message_id");
    }

    const now = Date.now();
    this.prune(now);

    let entry = this.cache.get(messageId);
    if (!entry) {
      entry = {
        parts: new Array(total).fill(undefined),
        received: 0,
        totalBytes: 0,
        createdAt: now,
      };
      this.cache.set(messageId, entry);
    } else if (entry.parts.length !== total) {
      this.cache.delete(messageId);
      throw new Error(`分片总数不一致（sum=${total} != ${entry.parts.length}）`);
    }

    if (entry.parts[index] === undefined) {
      entry.received++;
      entry.totalBytes += payload.byteLength;
    } else {
      entry.totalBytes += payload.byteLength - entry.parts[index].byteLength;
    }
    if (entry.totalBytes > this.maxBytes) {
      this.cache.delete(messageId);
      throw new Error("分片重组数据超出大小上限");
    }
    entry.parts[index] = payload;

    if (entry.received < total) return null;

    this.cache.delete(messageId);
    const merged = new Uint8Array(entry.totalBytes);
    let offset = 0;
    for (const part of entry.parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return merged;
  }
}

// ---------------------------------------------------------------------------
// 富文本 post 内容解析
// ---------------------------------------------------------------------------

/** 解析飞书 post（富文本）消息内容，返回纯文本与去重后的内嵌图片 image_key 列表（上限 MAX_INBOUND_IMAGES）。 */
function parsePostContent(parsed) {
  if (!parsed || typeof parsed !== "object") {
    return { text: "", imageKeys: [] };
  }
  let doc = parsed;
  if (!Array.isArray(doc.content)) {
    const localeKey = ["zh_cn", "en_us", "ja_jp"].find(
      (k) => doc[k] && typeof doc[k] === "object" && Array.isArray(doc[k].content),
    );
    if (localeKey) {
      doc = doc[localeKey];
    } else {
      const anyLocale = Object.values(doc).find(
        (v) => v && typeof v === "object" && Array.isArray(v.content),
      );
      if (anyLocale) doc = anyLocale;
    }
  }

  const lines = [];
  if (typeof doc.title === "string" && doc.title.trim()) {
    lines.push(doc.title.trim());
  }
  const imageKeys = [];
  const seenKeys = new Set();

  if (Array.isArray(doc.content)) {
    for (const para of doc.content) {
      if (!Array.isArray(para)) continue;
      let line = "";
      for (const el of para) {
        if (!el || typeof el !== "object") continue;
        switch (el.tag) {
          case "text":
          case "md":
          case "code_block":
            if (typeof el.text === "string") line += el.text;
            break;
          case "a": {
            const label = typeof el.text === "string" ? el.text.trim() : "";
            const href = typeof el.href === "string" ? el.href.trim() : "";
            if (label && href && label !== href) line += `${label} (${href})`;
            else if (label || href) line += label || href;
            break;
          }
          case "at":
            if (typeof el.user_name === "string" && el.user_name.trim()) {
              line += `@${el.user_name.trim()}`;
            }
            break;
          case "img": {
            const key = typeof el.image_key === "string" ? el.image_key.trim() : "";
            if (key && !seenKeys.has(key) && imageKeys.length < MAX_INBOUND_IMAGES) {
              seenKeys.add(key);
              imageKeys.push(key);
            }
            break;
          }
          default:
            break;
        }
      }
      const trimmed = line.trim();
      if (trimmed) lines.push(trimmed);
    }
  }

  return { text: lines.join("\n"), imageKeys };
}

// ---------------------------------------------------------------------------
// 飞书渠道主桥接类
// ---------------------------------------------------------------------------

class FeishuBridge {
  constructor(options = {}) {
    this.dataDir = options.dataDir || process.env.PRIMUS_CHANNEL_DATA_DIR || process.cwd();
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.WebSocketImpl = options.WebSocket || globalThis.WebSocket;
    this.emit = options.emit || ((obj) => process.stdout.write(`${JSON.stringify(obj)}\n`));
    this.credsPath = path.join(this.dataDir, "credentials.json");
    this.statePath = path.join(this.dataDir, "state.json");
    this.mediaDir = path.join(this.dataDir, "media");
    this.imagesDir = options.imagesDir || path.resolve(this.dataDir, "..", "..", "..", "images");

    this.feishuAccountsBase = (options.feishuAccountsBase || FEISHU_ACCOUNTS_BASE).replace(
      /\/+$/,
      "",
    );
    this.larkAccountsBase = (options.larkAccountsBase || LARK_ACCOUNTS_BASE).replace(/\/+$/, "");
    this.feishuOpenBase = (options.feishuOpenBase || FEISHU_OPEN_BASE).replace(/\/+$/, "");
    this.larkOpenBase = (options.larkOpenBase || LARK_OPEN_BASE).replace(/\/+$/, "");

    this.qrPollIntervalMs = options.qrPollIntervalMs;
    this.qrSlowDownStepMs = options.qrSlowDownStepMs ?? DEFAULT_QR_SLOW_DOWN_STEP_MS;
    this.qrExpiresMs = options.qrExpiresMs;
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.mediaTimeoutMs = options.mediaTimeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS;
    this.maxMediaBytes = options.maxMediaBytes ?? MAX_MEDIA_BYTES;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.livenessTimeoutMs = options.livenessTimeoutMs ?? DEFAULT_LIVENESS_TIMEOUT_MS;
    this.stableConnectionMs = options.stableConnectionMs ?? DEFAULT_STABLE_CONNECTION_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.reconnectJitterMs = options.reconnectJitterMs ?? DEFAULT_RECONNECT_JITTER_MS;
    this.sendRetryAttempts = options.sendRetryAttempts ?? SEND_RETRY_ATTEMPTS;
    this.sendRetryDelayMs = options.sendRetryDelayMs ?? DEFAULT_SEND_RETRY_DELAY_MS;

    this.creds = null;
    this.state = emptyState();
    this.tokenCache = null;
    this.tokenInflight = null;
    this.outboundChain = Promise.resolve();
    this.inflightIds = new Set();
    this.convResetGen = new Map();
    this.assembler = new FrameAssembler();

    this.authAbort = null;
    this.wsAbort = null;
    this.wsGen = 0;
    this.activeWs = null;
    this.pingTimer = null;
    this.livenessTimer = null;
    this.stopping = false;
  }

  getOpenBase(brand = this.creds?.brand) {
    return brand === "lark" ? this.larkOpenBase : this.feishuOpenBase;
  }

  accountLabel() {
    if (this.creds?.botName) return this.creds.botName;
    return maskAccount(this.creds?.appId);
  }

  loadLocal() {
    const creds = readJsonSafe(this.credsPath);
    const appId = typeof creds?.appId === "string" ? creds.appId.trim() : "";
    const appSecret = typeof creds?.appSecret === "string" ? creds.appSecret.trim() : "";
    const ownerOpenId = typeof creds?.ownerOpenId === "string" ? creds.ownerOpenId.trim() : "";
    if (appId && appSecret && ownerOpenId) {
      this.creds = {
        appId,
        appSecret,
        ownerOpenId,
        brand: creds.brand === "lark" ? "lark" : "feishu",
        ...(typeof creds.botName === "string" && creds.botName.trim()
          ? { botName: creds.botName.trim() }
          : {}),
        savedAt: typeof creds.savedAt === "string" ? creds.savedAt : "",
      };
    } else {
      this.creds = null;
    }

    const mem = this.state || emptyState();
    const saved = readJsonSafe(this.statePath);
    const disk = saved && typeof saved === "object" ? saved : {};
    this.state = {
      seenIds: mergeSeenIds(disk.seenIds, mem.seenIds),
    };
  }

  saveCreds(creds) {
    this.creds = creds;
    this.tokenCache = null;
    this.tokenInflight = null;
    writeJsonAtomic(this.credsPath, creds);
  }

  saveState() {
    const saved = readJsonSafe(this.statePath);
    const merged = mergeSeenIds(saved?.seenIds, this.state.seenIds);
    this.state.seenIds = merged;
    writeJsonAtomic(this.statePath, { seenIds: merged });
  }

  persistState() {
    try {
      this.saveState();
      return true;
    } catch (err) {
      process.stderr.write(`[feishu] 保存状态失败：${err?.message || err}\n`);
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

  queueNotice(chatId, text) {
    void this.enqueueOutbound(() => this.sendReply(chatId, text, [])).catch((err) => {
      process.stderr.write(`[feishu] 发送提示失败：${formatError(err)}\n`);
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
      process.stderr.write(`[feishu] 清理临时图片目录失败：${err?.message || err}\n`);
    }
    if (deleteErr) throw deleteErr;
    this.creds = null;
    this.state = emptyState();
    this.tokenCache = null;
    this.tokenInflight = null;
    this.inflightIds.clear();
  }

  /** 应用凭据失效：先置空内存凭据并停止长连接、上报 expired，再清理本地文件（避免重复循环）。 */
  expireSession() {
    const hadCreds = Boolean(this.creds);
    this.creds = null;
    this.tokenCache = null;
    this.tokenInflight = null;
    this.state = emptyState();
    this.inflightIds.clear();
    this.stopWsOnly();
    if (hadCreds) {
      this.emitStatus("expired", { reason: "session", message: MSG_SESSION_EXPIRED });
    }
    try {
      this.clearLocal();
    } catch (err) {
      process.stderr.write(`[feishu] 凭据失效后清理本地文件失败：${err?.message || err}\n`);
    }
  }

  emitStatus(state, extra = {}) {
    this.emit({ type: "status", state, ...extra });
  }

  // -------------------------------------------------------------------------
  // RFC 8628 官方扫码注册流程（支持飞书国内版与 Lark 国际版自动切换）
  // -------------------------------------------------------------------------

  async postRegistration(baseUrl, params, signal) {
    const timeout = createTimeoutController(this.httpTimeoutMs, signal);
    try {
      const res = await this.fetchImpl(`${baseUrl}${REGISTRATION_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params).toString(),
        signal: timeout.signal,
      });
      const text = await res.text();
      let data = null;
      if (text.trim()) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      // RFC 8628：authorization_pending / slow_down / access_denied / expired_token 以 HTTP 400 + JSON 返回
      if (data && typeof data === "object") {
        return data;
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return {};
    } finally {
      timeout.cleanup();
    }
  }

  async startAuth() {
    this.stopping = false;
    this.stopLoops();
    const abort = new AbortController();
    this.authAbort = abort;
    let pollBase = this.feishuAccountsBase;
    let domainSwitched = false;
    this.emitStatus("connecting");

    try {
      const beginRes = await this.postRegistration(
        pollBase,
        {
          action: "begin",
          archetype: "PersonalAgent",
          auth_method: "client_secret",
          request_user_info: "open_id",
        },
        abort.signal,
      );
      if (abort.signal.aborted || this.stopping) return;

      if (beginRes?.error) {
        throw new Error(beginRes.error_description || `注册初始化失败（${beginRes.error}）`);
      }
      const deviceCode =
        typeof beginRes?.device_code === "string" ? beginRes.device_code.trim() : "";
      const qrUrl = buildQrUrl(beginRes?.verification_uri_complete);
      if (!deviceCode || !qrUrl) {
        throw new Error("飞书未返回有效的扫码注册链接");
      }

      this.emitStatus("qr", { qrUrl, message: MSG_QR_PROMPT });

      const serverIntervalMs =
        typeof beginRes.interval === "number" && beginRes.interval > 0
          ? beginRes.interval * 1000
          : DEFAULT_QR_POLL_INTERVAL_MS;
      let intervalMs = this.qrPollIntervalMs ?? serverIntervalMs;
      const serverExpiresMs =
        typeof beginRes.expires_in === "number" && beginRes.expires_in > 0
          ? beginRes.expires_in * 1000
          : DEFAULT_QR_EXPIRES_MS;
      const expiresAt = Date.now() + (this.qrExpiresMs ?? serverExpiresMs);

      while (!abort.signal.aborted && !this.stopping) {
        if (Date.now() >= expiresAt) {
          this.emitStatus("expired", { reason: "qr", message: MSG_QR_EXPIRED });
          return;
        }

        let pollRes;
        try {
          pollRes = await this.postRegistration(
            pollBase,
            { action: "poll", device_code: deviceCode },
            abort.signal,
          );
        } catch {
          if (abort.signal.aborted || this.stopping) return;
          const remaining = expiresAt - Date.now();
          if (remaining <= 0) {
            this.emitStatus("expired", { reason: "qr", message: MSG_QR_EXPIRED });
            return;
          }
          await sleep(Math.min(intervalMs, remaining), abort.signal);
          continue;
        }

        if (abort.signal.aborted || this.stopping) return;

        const hasCreds = Boolean(
          typeof pollRes?.client_id === "string" &&
            pollRes.client_id.trim() &&
            typeof pollRes?.client_secret === "string" &&
            pollRes.client_secret.trim(),
        );

        // 检测到 Lark 国际版租户时仅切换一次轮询域名并立即重查
        if (pollRes?.user_info?.tenant_brand === "lark" && !domainSwitched && !hasCreds) {
          pollBase = this.larkAccountsBase;
          domainSwitched = true;
          continue;
        }

        if (hasCreds) {
          const appId = pollRes.client_id.trim();
          const appSecret = pollRes.client_secret.trim();
          const ownerOpenId =
            typeof pollRes.user_info?.open_id === "string" ? pollRes.user_info.open_id.trim() : "";
          if (!ownerOpenId) {
            this.emitStatus("error", {
              message: "授权成功但未返回用户 open_id，无法绑定本人账号，请重新扫码",
            });
            return;
          }
          const tenantBrand = pollRes.user_info?.tenant_brand;
          const brand =
            tenantBrand === "lark"
              ? "lark"
              : tenantBrand === "feishu"
                ? "feishu"
                : domainSwitched
                  ? "lark"
                  : "feishu";
          const botName =
            typeof pollRes.user_info?.bot_name === "string"
              ? pollRes.user_info.bot_name.trim()
              : "";

          this.clearLocal();
          this.saveCreds({
            appId,
            appSecret,
            ownerOpenId,
            brand,
            ...(botName ? { botName } : {}),
            savedAt: new Date().toISOString(),
          });
          this.emitStatus("connecting", {
            account: this.accountLabel(),
            message: MSG_CONNECTING,
          });
          void this.runWsLoop();
          return;
        }

        const errCode = typeof pollRes?.error === "string" ? pollRes.error : "";
        if (errCode === "expired_token") {
          this.emitStatus("expired", { reason: "qr", message: MSG_QR_EXPIRED });
          return;
        }
        if (errCode === "access_denied") {
          this.emitStatus("expired", { reason: "qr", message: MSG_QR_DENIED });
          return;
        }
        if (errCode === "slow_down") {
          intervalMs += this.qrSlowDownStepMs;
        } else if (errCode && errCode !== "authorization_pending") {
          throw new Error(pollRes?.error_description || `授权失败（${errCode}）`);
        }

        const remaining = expiresAt - Date.now();
        if (remaining <= 0) {
          this.emitStatus("expired", { reason: "qr", message: MSG_QR_EXPIRED });
          return;
        }
        await sleep(Math.min(intervalMs, remaining), abort.signal);
      }
    } catch (err) {
      if (!abort.signal.aborted && !this.stopping) {
        this.emitStatus("error", { message: err?.message || "飞书连接失败" });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Tenant Access Token 获取与缓存
  // -------------------------------------------------------------------------

  async getTenantAccessToken({ forceRefresh = false, signal } = {}) {
    if (!this.creds?.appId || !this.creds?.appSecret) {
      throw new Error("未登录");
    }
    const appId = this.creds.appId;
    if (
      !forceRefresh &&
      this.tokenCache &&
      this.tokenCache.appId === appId &&
      this.tokenCache.expiresAt > Date.now()
    ) {
      return this.tokenCache.token;
    }
    if (!forceRefresh && this.tokenInflight) {
      return this.tokenInflight;
    }

    const fetchPromise = (async () => {
      const timeout = createTimeoutController(this.httpTimeoutMs, signal);
      try {
        const res = await this.fetchImpl(`${this.getOpenBase()}${TENANT_TOKEN_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Connection: "close" },
          body: JSON.stringify({
            app_id: this.creds.appId,
            app_secret: this.creds.appSecret,
          }),
          signal: timeout.signal,
        });
        const text = await res.text();
        let data = {};
        if (text.trim()) {
          try {
            data = JSON.parse(text);
          } catch {
            data = {};
          }
        }
        if (res.status === 401 || res.status === 403 || CREDENTIAL_ERROR_CODES.has(data?.code)) {
          this.expireSession();
          const err = new Error(data?.msg || `获取飞书凭据失败（${data?.code ?? res.status}）`);
          err.isAuthExpired = true;
          err.status = res.status;
          throw err;
        }
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status}`);
          err.status = res.status;
          throw err;
        }
        if (data?.code !== 0 || typeof data?.tenant_access_token !== "string") {
          const err = new Error(data?.msg || `获取 tenant_access_token 失败（${data?.code}）`);
          err.isBusinessError = true;
          err.code = data?.code;
          throw err;
        }
        const expireSec = typeof data.expire === "number" && data.expire > 0 ? data.expire : 7200;
        const ttlMs = Math.max(60, expireSec - 120) * 1000;
        this.tokenCache = {
          token: data.tenant_access_token,
          expiresAt: Date.now() + ttlMs,
          appId,
        };
        return data.tenant_access_token;
      } finally {
        timeout.cleanup();
      }
    })();

    this.tokenInflight = fetchPromise;
    try {
      return await fetchPromise;
    } finally {
      if (this.tokenInflight === fetchPromise) {
        this.tokenInflight = null;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 官方 WebSocket 长连接
  // -------------------------------------------------------------------------

  async fetchWsEndpoint(signal) {
    if (!this.creds?.appId || !this.creds?.appSecret) {
      throw new Error("未登录");
    }
    const timeout = createTimeoutController(this.httpTimeoutMs, signal);
    try {
      const res = await this.fetchImpl(`${this.getOpenBase()}${WS_ENDPOINT_PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          locale: "zh",
          Connection: "close",
        },
        body: JSON.stringify({
          AppID: this.creds.appId,
          AppSecret: this.creds.appSecret,
        }),
        signal: timeout.signal,
      });
      const text = await res.text();
      let data = {};
      if (text.trim()) {
        try {
          data = JSON.parse(text);
        } catch {
          data = {};
        }
      }
      if (res.status === 401 || res.status === 403 || CREDENTIAL_ERROR_CODES.has(data?.code)) {
        const err = new Error(data?.msg || `长连接鉴权失败（${data?.code ?? res.status}）`);
        err.isAuthExpired = true;
        err.status = res.status;
        throw err;
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      if (data?.code !== 0 || typeof data?.data?.URL !== "string" || !data.data.URL) {
        const err = new Error(data?.msg || `获取长连接地址失败（错误码 ${data?.code}）`);
        err.code = data?.code;
        throw err;
      }

      const wsUrl = data.data.URL;
      let parsedUrl;
      try {
        parsedUrl = new URL(wsUrl);
      } catch {
        throw new Error("飞书返回了无效的 WebSocket 地址");
      }
      if (parsedUrl.protocol !== "wss:" && parsedUrl.protocol !== "ws:") {
        throw new Error("飞书返回了不支持的 WebSocket 协议");
      }
      const serviceId = Number(parsedUrl.searchParams.get("service_id") || "0") | 0;
      const cfg = data.data.ClientConfig || {};
      return {
        url: wsUrl,
        serviceId,
        pingIntervalMs:
          typeof cfg.PingInterval === "number" && cfg.PingInterval > 0
            ? cfg.PingInterval * 1000
            : this.pingIntervalMs,
        reconnectIntervalMs:
          typeof cfg.ReconnectInterval === "number" && cfg.ReconnectInterval > 0
            ? cfg.ReconnectInterval * 1000
            : null,
        reconnectNonceMs:
          typeof cfg.ReconnectNonce === "number" && cfg.ReconnectNonce >= 0
            ? cfg.ReconnectNonce * 1000
            : null,
      };
    } finally {
      timeout.cleanup();
    }
  }

  clearWsTimers() {
    if (this.pingTimer) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.livenessTimer) {
      clearTimeout(this.livenessTimer);
      this.livenessTimer = null;
    }
  }

  closeActiveWs() {
    this.clearWsTimers();
    this.assembler.clear();
    const ws = this.activeWs;
    this.activeWs = null;
    if (ws) {
      try {
        ws.close();
      } catch {}
    }
  }

  stopWsOnly() {
    this.wsGen++;
    if (this.wsAbort) {
      this.wsAbort.abort();
      this.wsAbort = null;
    }
    this.closeActiveWs();
  }

  async startWithSaved() {
    this.stopping = false;
    this.loadLocal();
    if (!this.creds?.appId || !this.creds?.appSecret || !this.creds?.ownerOpenId) {
      this.emitStatus("disconnected");
      return;
    }
    this.emitStatus("connecting", {
      account: this.accountLabel(),
      message: MSG_CONNECTING,
    });
    void this.runWsLoop();
  }

  async runWsLoop() {
    this.stopWsOnly();
    const gen = ++this.wsGen;
    const abort = new AbortController();
    this.wsAbort = abort;

    let consecutiveFailures = 0;
    let degraded = false;
    let reportedConnected = false;

    const isLoopActive = () =>
      !abort.signal.aborted &&
      !this.stopping &&
      this.wsGen === gen &&
      Boolean(this.creds?.appId) &&
      Boolean(this.creds?.appSecret) &&
      Boolean(this.creds?.ownerOpenId);

    while (isLoopActive()) {
      let endpoint;
      try {
        endpoint = await this.fetchWsEndpoint(abort.signal);
      } catch (err) {
        if (!isLoopActive()) return;
        if (err?.isAuthExpired) {
          this.expireSession();
          return;
        }
        consecutiveFailures++;
        if (consecutiveFailures >= WS_FAILURE_THRESHOLD && !degraded) {
          degraded = true;
          this.emitStatus("error", {
            account: this.accountLabel(),
            message: `飞书连接异常，正在自动重试（${formatError(err)}）`,
          });
        }
        await sleep(this.computeReconnectDelay(consecutiveFailures), abort.signal);
        continue;
      }

      if (!isLoopActive()) return;

      const result = await this.connectWsOnce(
        endpoint,
        abort.signal,
        isLoopActive,
        () => {
          if (!reportedConnected && !degraded) {
            reportedConnected = true;
            this.emitStatus("connected", { account: this.accountLabel() });
          }
        },
        () => {
          consecutiveFailures = 0;
          if (!reportedConnected || degraded) {
            reportedConnected = true;
            degraded = false;
            this.emitStatus("connected", { account: this.accountLabel() });
          }
        },
      );

      if (!isLoopActive()) return;

      if (!result.opened || !result.verified) {
        consecutiveFailures++;
        if (consecutiveFailures >= WS_FAILURE_THRESHOLD && !degraded) {
          degraded = true;
          this.emitStatus("error", {
            account: this.accountLabel(),
            message: `飞书连接异常，正在自动重试（${formatError(result.error || "WebSocket 连接失败")}）`,
          });
        }
        await sleep(this.computeReconnectDelay(consecutiveFailures), abort.signal);
      } else {
        // 已验证健康的连接偶发断开，迅速重连
        const delay = this.computeReconnectDelay(1);
        await sleep(delay, abort.signal);
      }
    }
  }

  computeReconnectDelay(failures) {
    const exp = Math.min(
      this.reconnectBaseMs * 2 ** Math.min(Math.max(0, failures - 1), 5),
      this.reconnectMaxMs,
    );
    const jitter =
      this.reconnectJitterMs > 0 ? Math.floor(Math.random() * this.reconnectJitterMs) : 0;
    return exp + jitter;
  }

  connectWsOnce(endpoint, signal, isLoopActive, onOpenCallback, onHealthyCallback) {
    return new Promise((resolve) => {
      if (signal.aborted || !isLoopActive()) {
        resolve({ opened: false, verified: false, error: new Error("连接已取消") });
        return;
      }

      let ws;
      try {
        ws = new this.WebSocketImpl(endpoint.url);
      } catch (err) {
        resolve({ opened: false, verified: false, error: err });
        return;
      }
      try {
        ws.binaryType = "arraybuffer";
      } catch {}

      this.activeWs = ws;
      this.assembler.clear();

      let opened = false;
      let verified = false;
      let stableTimer = null;
      let settled = false;
      let lastError = null;
      let currentPingMs = endpoint.pingIntervalMs || this.pingIntervalMs;

      const clearStableTimer = () => {
        if (stableTimer) {
          clearTimeout(stableTimer);
          stableTimer = null;
        }
      };

      const markHealthy = () => {
        if (settled || verified || !isLoopActive() || this.activeWs !== ws) return;
        verified = true;
        clearStableTimer();
        onHealthyCallback?.();
      };

      const sendFrame = (frameObj) => {
        if (this.activeWs !== ws || ws.readyState !== 1) return;
        try {
          ws.send(encodeFrame(frameObj));
        } catch (err) {
          process.stderr.write(`[feishu] 发送 WS 帧失败：${formatError(err)}\n`);
        }
      };

      const clearLiveness = () => {
        if (this.livenessTimer) {
          clearTimeout(this.livenessTimer);
          this.livenessTimer = null;
        }
      };

      // 等待心跳响应期间不得被后续 ping 延后截止时间
      const armLiveness = () => {
        if (!this.livenessTimeoutMs || this.livenessTimeoutMs <= 0) return;
        if (this.livenessTimer) return;
        this.livenessTimer = setTimeout(() => {
          this.livenessTimer = null;
          lastError = new Error("WebSocket 心跳超时");
          finish();
        }, this.livenessTimeoutMs);
        if (typeof this.livenessTimer.unref === "function") {
          this.livenessTimer.unref();
        }
      };

      const sendPingNow = () => {
        if (settled || !isLoopActive() || this.activeWs !== ws) return;
        if (ws.readyState === 1) {
          sendFrame({
            SeqID: 0n,
            LogID: 0n,
            service: endpoint.serviceId,
            method: FRAME_TYPE_CONTROL,
            headers: [{ key: "type", value: "ping" }],
          });
          armLiveness();
        }
      };

      const schedulePing = () => {
        if (this.pingTimer) clearTimeout(this.pingTimer);
        if (settled || !isLoopActive() || this.activeWs !== ws) return;
        this.pingTimer = setTimeout(() => {
          this.pingTimer = null;
          sendPingNow();
          schedulePing();
        }, currentPingMs);
        if (typeof this.pingTimer.unref === "function") {
          this.pingTimer.unref();
        }
      };

      const handshakeTimer = setTimeout(() => {
        if (!opened && !settled) {
          lastError = new Error("WebSocket 握手超时");
          finish();
        }
      }, this.handshakeTimeoutMs);

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        clearStableTimer();
        this.clearWsTimers();
        this.assembler.clear();
        signal.removeEventListener("abort", onAbort);
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("error", onError);
        ws.removeEventListener("close", onClose);
        if (this.activeWs === ws) {
          this.activeWs = null;
        }
        try {
          if (ws.readyState === 0 || ws.readyState === 1) ws.close();
        } catch {}
        resolve({ opened, verified, error: lastError });
      };

      const onAbort = () => finish();

      const onOpen = () => {
        if (settled || !isLoopActive()) {
          finish();
          return;
        }
        opened = true;
        clearTimeout(handshakeTimer);
        onOpenCallback();
        if (this.stableConnectionMs > 0) {
          stableTimer = setTimeout(markHealthy, this.stableConnectionMs);
          if (typeof stableTimer.unref === "function") {
            stableTimer.unref();
          }
        }
        sendPingNow();
        schedulePing();
      };

      const onError = (ev) => {
        lastError = ev?.error || new Error(ev?.message || "WebSocket 错误");
      };

      const onClose = () => {
        finish();
      };

      const onMessage = async (ev) => {
        if (settled || !isLoopActive()) return;
        try {
          const raw = ev?.data;
          let bytes = null;
          if (raw instanceof Uint8Array) {
            bytes = raw;
          } else if (raw instanceof ArrayBuffer) {
            bytes = new Uint8Array(raw);
          } else if (ArrayBuffer.isView(raw)) {
            bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
          } else if (raw && typeof raw.arrayBuffer === "function") {
            bytes = new Uint8Array(await raw.arrayBuffer());
          }
          if (!bytes || bytes.byteLength === 0) return;

          const frame = decodeFrame(bytes);
          const headers = headersToMap(frame.headers);

          if (frame.method === FRAME_TYPE_CONTROL) {
            if (headers.type === "pong") {
              clearLiveness();
              markHealthy();
              if (frame.payload && frame.payload.byteLength > 0) {
                try {
                  const pong = JSON.parse(textDecoder.decode(frame.payload));
                  if (typeof pong?.PingInterval === "number" && pong.PingInterval > 0) {
                    currentPingMs = pong.PingInterval * 1000;
                    schedulePing();
                  }
                } catch (err) {
                  process.stderr.write(`[feishu] 解析 pong 配置失败：${formatError(err)}\n`);
                }
              }
            }
            return;
          }

          if (frame.method === FRAME_TYPE_DATA && headers.type === "event") {
            clearLiveness();
            markHealthy();
            const merged = this.assembler.merge({
              messageId: headers.message_id || "",
              sum: headers.sum || "1",
              seq: headers.seq || "0",
              data: frame.payload,
            });
            if (!merged) return;

            let eventPayload;
            try {
              eventPayload = JSON.parse(textDecoder.decode(merged));
            } catch (err) {
              process.stderr.write(`[feishu] 解析事件 JSON 失败：${formatError(err)}\n`);
              return;
            }

            // 立即回复 ACK，避免图片下载耗时超过飞书 3 秒事件超时触发重投
            sendFrame({
              SeqID: frame.SeqID,
              LogID: frame.LogID,
              service: frame.service,
              method: frame.method,
              headers: [...frame.headers, { key: "biz_rt", value: "0" }],
              ...(frame.payloadEncoding != null ? { payloadEncoding: frame.payloadEncoding } : {}),
              ...(frame.payloadType != null ? { payloadType: frame.payloadType } : {}),
              payload: textEncoder.encode(JSON.stringify({ code: 200 })),
              ...(frame.LogIDNew != null ? { LogIDNew: frame.LogIDNew } : {}),
            });

            void this.processEvent(eventPayload, signal, isLoopActive).catch((err) => {
              process.stderr.write(`[feishu] 处理入站事件失败：${formatError(err)}\n`);
            });
          }
        } catch (err) {
          process.stderr.write(`[feishu] 处理 WS 帧失败：${formatError(err)}\n`);
        }
      };

      signal.addEventListener("abort", onAbort, { once: true });
      ws.addEventListener("open", onOpen);
      ws.addEventListener("message", onMessage);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
    });
  }

  // -------------------------------------------------------------------------
  // 入站事件处理（严格本人 p2p 单聊 + 去重 + 文字/富文本/图片）
  // -------------------------------------------------------------------------

  getConvGen(chatId) {
    return this.convResetGen.get(chatId) || 0;
  }

  bumpConvGen(chatId) {
    const next = this.getConvGen(chatId) + 1;
    this.convResetGen.set(chatId, next);
    return next;
  }

  async processEvent(envelope, signal, isActive) {
    if (!envelope || typeof envelope !== "object") return false;
    if (envelope.header?.event_type !== "im.message.receive_v1") return false;

    const msg = envelope.event?.message;
    const sender = envelope.event?.sender;
    if (!msg || !sender) return false;

    // 严格安全边界：仅接受已绑定 ownerOpenId 的本人单聊（p2p）非机器人消息
    const ownerOpenId = this.creds?.ownerOpenId;
    if (!ownerOpenId) return false;
    if (msg.chat_type !== "p2p") return false;
    if (sender.sender_type === "app") return false;
    const senderOpenId =
      typeof sender.sender_id?.open_id === "string" ? sender.sender_id.open_id : "";
    if (!senderOpenId || senderOpenId !== ownerOpenId) return false;

    const chatId = typeof msg.chat_id === "string" ? msg.chat_id.trim() : "";
    if (!chatId) return false;

    const messageId = typeof msg.message_id === "string" ? msg.message_id.trim() : "";
    const eventId =
      typeof envelope.header?.event_id === "string" ? envelope.header.event_id.trim() : "";
    const dedupId = messageId || eventId;
    if (dedupId && (this.state.seenIds.includes(dedupId) || this.inflightIds.has(dedupId))) {
      return false;
    }

    const msgType = typeof msg.message_type === "string" ? msg.message_type : "";
    let parsedContent = null;
    if (typeof msg.content === "string" && msg.content.trim()) {
      try {
        parsedContent = JSON.parse(msg.content);
      } catch {
        parsedContent = null;
      }
    }

    // 收到 /new 时立即递增会话代数（不等待其他在途图片下载），让旧图片下载完后自动丢弃并清理文件
    const isResetCmd =
      msgType === "text" &&
      typeof parsedContent?.text === "string" &&
      parsedContent.text.trim() === "/new";
    const convGen = isResetCmd ? this.bumpConvGen(chatId) : this.getConvGen(chatId);

    const stillValid = () =>
      !signal?.aborted &&
      !this.stopping &&
      Boolean(this.creds?.ownerOpenId) &&
      this.creds.ownerOpenId === ownerOpenId &&
      this.getConvGen(chatId) === convGen &&
      (!isActive || isActive());

    if (dedupId) this.inflightIds.add(dedupId);
    const images = [];
    const abandon = () => {
      for (const p of images) removeFileQuiet(p);
      return false;
    };

    try {
      if (msgType !== "text" && msgType !== "image" && msgType !== "post") {
        if (!stillValid()) return abandon();
        this.markSeen(dedupId);
        this.queueNotice(chatId, MSG_UNSUPPORTED);
        return true;
      }

      let text = "";
      const imageKeys = [];

      if (msgType === "text") {
        text = typeof parsedContent?.text === "string" ? parsedContent.text.trim() : "";
      } else if (msgType === "image") {
        const key =
          typeof parsedContent?.image_key === "string" ? parsedContent.image_key.trim() : "";
        if (key) imageKeys.push(key);
      } else if (msgType === "post") {
        const post = parsePostContent(parsedContent);
        text = post.text;
        imageKeys.push(...post.imageKeys);
      }

      let imageFailures = 0;
      for (const imageKey of imageKeys.slice(0, MAX_INBOUND_IMAGES)) {
        if (!stillValid()) return abandon();
        const saved = await this.downloadMessageImage(messageId, imageKey, signal);
        if (saved) images.push(saved);
        else imageFailures++;
        if (!stillValid()) return abandon();
      }

      if (!stillValid()) return abandon();

      if (!text && images.length === 0) {
        this.markSeen(dedupId);
        if (imageFailures > 0) {
          this.queueNotice(chatId, MSG_IMAGE_FAILED);
        }
        return true;
      }

      this.emit({
        type: "inbound",
        conversationId: chatId,
        text,
        images,
        source: "feishu",
        untrusted: true,
        ...(imageFailures > 0 ? { imageFailures } : {}),
      });
      this.markSeen(dedupId);

      if (imageFailures > 0) {
        this.queueNotice(chatId, `有 ${imageFailures} 张图片接收失败，请重新发送。`);
      }
      return true;
    } finally {
      if (dedupId) this.inflightIds.delete(dedupId);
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

  async downloadMessageImage(messageId, imageKey, signal) {
    if (!messageId || !imageKey || !this.creds?.appId) return null;
    const url = `${this.getOpenBase()}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(imageKey)}?type=image`;
    const dlTimeout = createTimeoutController(this.mediaTimeoutMs, signal);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = await this.getTenantAccessToken({
          forceRefresh: attempt > 0,
          signal: dlTimeout.signal,
        });
        const res = await this.fetchImpl(url, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          signal: dlTimeout.signal,
        });
        if (res.status === 401 && attempt === 0) {
          await res.body?.cancel?.().catch(() => {});
          this.tokenCache = null;
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          return null;
        }
        const buf = await this.readLimitedBody(res, this.maxMediaBytes, dlTimeout.signal);
        if (!buf) return null;
        const ext = sniffImageExt(buf);
        if (!ext) return null;
        fs.mkdirSync(this.mediaDir, { recursive: true });
        const outPath = path.join(this.mediaDir, `${crypto.randomUUID()}${ext}`);
        fs.writeFileSync(outPath, buf);
        return outPath;
      }
      return null;
    } catch {
      return null;
    } finally {
      dlTimeout.cleanup();
    }
  }

  // -------------------------------------------------------------------------
  // 出站消息（文本分段 + 图片上传发送 + 重试 + Token 自动刷新）
  // -------------------------------------------------------------------------

  async callOpenApi(url, buildRequestInit, timeoutMs = this.httpTimeoutMs, signal) {
    const attempts = Math.max(1, this.sendRetryAttempts);
    let lastErr = null;
    let hasRefreshed = false;
    let forceRefresh = false;

    for (let i = 0; i < attempts; i++) {
      const timeout = createTimeoutController(timeoutMs, signal);
      try {
        const token = await this.getTenantAccessToken({
          forceRefresh,
          signal: timeout.signal,
        });
        forceRefresh = false;

        const init = buildRequestInit(token, timeout.signal);
        const res = await this.fetchImpl(url, init);
        const text = await res.text();
        let data = {};
        if (text.trim()) {
          try {
            data = JSON.parse(text);
          } catch (parseErr) {
            if (res.ok) throw parseErr;
          }
        }

        if ((res.status === 401 || TOKEN_REFRESH_ERROR_CODES.has(data?.code)) && !hasRefreshed) {
          this.tokenCache = null;
          hasRefreshed = true;
          forceRefresh = true;
          i--;
          continue;
        }

        if (!res.ok) {
          const err = new Error(data?.msg || `HTTP ${res.status}`);
          err.status = res.status;
          err.code = data?.code;
          throw err;
        }

        if (data?.code !== undefined && data.code !== 0) {
          const err = new Error(data?.msg || `飞书接口返回错误码 ${data.code}`);
          err.isBusinessError = true;
          err.code = data.code;
          throw err;
        }

        return data;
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
      } finally {
        timeout.cleanup();
      }
    }
    throw lastErr;
  }

  async sendMessagePayload(chatId, msgType, contentObj) {
    const uuid = crypto.randomUUID();
    const url = `${this.getOpenBase()}${IM_MESSAGES_PATH}?receive_id_type=chat_id`;
    const bodyText = JSON.stringify({
      receive_id: chatId,
      msg_type: msgType,
      content: JSON.stringify(contentObj),
      uuid,
    });
    return this.callOpenApi(url, (token, signal) => ({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Connection: "close",
      },
      body: bodyText,
      signal,
    }));
  }

  async uploadImage(raw, ext) {
    const url = `${this.getOpenBase()}${IM_IMAGES_PATH}`;
    const mime = mimeForExt(ext);
    const data = await this.callOpenApi(
      url,
      (token, signal) => {
        const form = new FormData();
        form.append("image_type", "message");
        form.append("image", new Blob([raw], { type: mime }), `image${ext}`);
        return {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Connection: "close",
          },
          body: form,
          signal,
        };
      },
      this.mediaTimeoutMs,
    );
    const imageKey = data?.data?.image_key;
    return typeof imageKey === "string" && imageKey ? imageKey : null;
  }

  async sendImage(chatId, imagePath) {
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

    const imageKey = await this.uploadImage(raw, ext);
    if (!imageKey) return;
    await this.sendMessagePayload(chatId, "image", { image_key: imageKey });
  }

  async sendReply(chatId, text, images = []) {
    if (!this.creds?.appId || !this.creds?.appSecret || !chatId) {
      process.stderr.write("[feishu] send_reply 跳过：未登录或缺少目标会话\n");
      return;
    }

    const clean = stripMarkdown(text || "");
    for (const chunk of chunkText(clean, MAX_TEXT_CHUNK)) {
      await this.sendMessagePayload(chatId, "text", { text: chunk });
    }

    for (const imagePath of Array.isArray(images) ? images : []) {
      if (typeof imagePath === "string" && imagePath) {
        await this.sendImage(chatId, imagePath);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 生命周期与命令分发
  // -------------------------------------------------------------------------

  stopLoops() {
    if (this.authAbort) {
      this.authAbort.abort();
      this.authAbort = null;
    }
    this.stopWsOnly();
  }

  async logout() {
    this.stopping = true;
    this.stopLoops();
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
        // 飞书扫码注册无需验证码二次提交
        break;
      case "typing":
        // 飞书个人机器人无独立输入中状态接口，保持无阻塞空操作
        break;
      case "send_reply":
        try {
          await this.enqueueOutbound(() =>
            this.sendReply(cmd.conversationId, cmd.text, cmd.images),
          );
        } catch (err) {
          process.stderr.write(`[feishu] send_reply 失败：${formatError(err)}\n`);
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
  const bridge = new FeishuBridge();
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
        process.stderr.write(`[feishu] 命令处理失败：${formatError(err)}\n`);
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
  FeishuBridge,
  FrameAssembler,
  FRAME_TYPE_CONTROL,
  FRAME_TYPE_DATA,
  buildQrUrl,
  chunkText,
  decodeFrame,
  enableEnvProxy,
  encodeFrame,
  formatError,
  headersToMap,
  isRetryableSendError,
  maskAccount,
  mergeSeenIds,
  parsePostContent,
  sniffImageExt,
  stripMarkdown,
};
