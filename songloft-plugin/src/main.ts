/// <reference types="@songloft/plugin-sdk" />
import { CookieJar, createRouter, jsonResponse, parseQuery } from '@songloft/plugin-sdk';
import type { HTTPRequest } from '@songloft/plugin-sdk';

// 汽水音乐下载插件（自用）：转发到自建汽水服务下载（下载完不扫描，整理完才扫描入库）；
// 还可整理 fetch 目录：改 mp3 的 ID3 标签（标题/唱片集/发行商，删除歌手）后移到音乐根目录。
// 权限：storage（存设置、待下载队列、原分享链接映射）+ fs:music（music:// 路径访问音乐目录）；
// fetch 与 songloft.plugin.* 无需权限声明。

const DEFAULT_BASE = 'http://192.168.2.3:8107';
// Tagr 服务地址（超 10MB 的歌跳过去处理），页面上的超链接用
const DEFAULT_TAGR = 'http://192.168.2.3:8307';
// 相对音乐根目录（music_path）的路径。容器把 qishui 目录本身挂载为 /app/music 时：
// 下载在 fetch，整理后移到音乐根目录（空字符串表示根目录本身）。
const DEFAULT_FETCH_DIR = 'fetch';
const DEFAULT_TARGET_DIR = '';
// 旧版默认值（曾假设挂载为 /app/music/qishui），存量设置恰好等于旧值时自动迁移
const OLD_DEFAULT_FETCH_DIR = 'qishui/fetch';
const OLD_DEFAULT_TARGET_DIR = 'qishui';
const CONFIG_KEY = 'config';
// 原分享链接映射：文件名 -> 原链接，整理行「复制链接」用；
// 下载任务 job_id -> 原链接先暂存，任务完成拿到文件名后再落映射。
const SOURCE_LINKS_KEY = 'sourceLinks';
const SOURCE_LINKS_MAX = 500;
const PENDING_JOBS_MAX = 100;
// 待下载队列：分享链接文本数组，存 storage，刷新页面后恢复
const QUEUE_KEY = 'downloadQueue';
const QUEUE_MAX = 200;

interface Config {
  baseUrl: string;
  username: string;
  password: string;
  fetchDir: string;
  targetDir: string;
  tagrUrl: string;
}

// 目录设置只接受音乐根目录下的相对路径，拒绝 .. 逃逸；
// 空字符串或 '.' 表示音乐根目录本身（fallback 为空时生效，整理目标目录用）
function normalizeDir(v: unknown, fallback: string): string {
  let s = String(v ?? '').trim().replace(/\\/g, '/');
  s = s.replace(/^music:\/\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  const parts = s.split('/').filter((p) => p !== '.');
  if (!parts.length || parts.some((p) => p === '..' || p === '')) return fallback;
  return parts.join('/');
}

// 存量设置迁移：恰好等于旧默认值才换成新默认值，手动改过的其他值不动
function migrateDir(v: unknown, oldDefault: string, fallback: string): string {
  const s = normalizeDir(v, fallback);
  return s === oldDefault ? fallback : s;
}

async function loadConfig(): Promise<Config> {
  const raw = (await songloft.storage.get(CONFIG_KEY)) as Partial<Config> | null;
  return {
    baseUrl: (raw?.baseUrl || DEFAULT_BASE).replace(/\/+$/, ''),
    username: typeof raw?.username === 'string' ? raw.username.trim() : '',
    password: typeof raw?.password === 'string' ? raw.password : '',
    fetchDir: migrateDir(raw?.fetchDir, OLD_DEFAULT_FETCH_DIR, DEFAULT_FETCH_DIR),
    targetDir: migrateDir(raw?.targetDir, OLD_DEFAULT_TARGET_DIR, DEFAULT_TARGET_DIR),
    tagrUrl: (raw?.tagrUrl || DEFAULT_TAGR).replace(/\/+$/, ''),
  };
}

interface SourceLinkEntry { url: string; ts: number }
interface SourceLinkStore {
  links: Record<string, SourceLinkEntry>;
  jobs: Record<string, SourceLinkEntry>;
}

async function loadSourceLinks(): Promise<SourceLinkStore> {
  const raw = (await songloft.storage.get(SOURCE_LINKS_KEY)) as Partial<SourceLinkStore> | null;
  const clean = (v: unknown): Record<string, SourceLinkEntry> => {
    const out: Record<string, SourceLinkEntry> = {};
    if (v && typeof v === 'object') {
      for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
        const entry = e as Partial<SourceLinkEntry> | null;
        if (entry && typeof entry.url === 'string' && entry.url) {
          out[k] = { url: entry.url, ts: Number(entry.ts) || 0 };
        }
      }
    }
    return out;
  };
  return { links: clean(raw?.links), jobs: clean(raw?.jobs) };
}

// 超上限删最旧的，避免映射无限增长
function pruneEntries(map: Record<string, SourceLinkEntry>, max: number): void {
  const keys = Object.keys(map);
  if (keys.length <= max) return;
  keys.sort((a, b) => map[a].ts - map[b].ts);
  for (const k of keys.slice(0, keys.length - max)) delete map[k];
}

async function saveSourceLinks(store: SourceLinkStore): Promise<void> {
  pruneEntries(store.links, SOURCE_LINKS_MAX);
  pruneEntries(store.jobs, PENDING_JOBS_MAX);
  await songloft.storage.set(SOURCE_LINKS_KEY, store);
}

// 下载提交时暂存 job_id -> 原链接
async function rememberPendingJob(jobId: string, url: string): Promise<void> {
  try {
    const store = await loadSourceLinks();
    store.jobs[jobId] = { url, ts: Date.now() };
    await saveSourceLinks(store);
  } catch { /* 存不上不影响下载，只是整理行没有复制按钮 */ }
}

// 任务结束（done/error 都可能已有文件）时把文件名 -> 原链接落映射，清掉暂存
async function recordJobSourceLinks(jobId: string, files: unknown): Promise<void> {
  try {
    const store = await loadSourceLinks();
    const pending = store.jobs[jobId];
    if (!pending) return;
    delete store.jobs[jobId];
    if (Array.isArray(files)) {
      for (const f of files as Array<Record<string, unknown>>) {
        // 后端 files: [{file, name}]，name 为文件名，file 可能是路径，取 basename 兜底
        const rawName = String(f?.name || f?.file || '');
        const name = rawName.split(/[\\/]/).pop() || '';
        if (name && /\.mp3$/i.test(name)) {
          store.links[name] = { url: pending.url, ts: Date.now() };
        }
      }
    }
    await saveSourceLinks(store);
  } catch { /* 同上，不影响下载结果返回 */ }
}

// 文件整理移动/删除后清理对应映射
async function removeSourceLinks(names: string[]): Promise<void> {
  if (!names.length) return;
  try {
    const store = await loadSourceLinks();
    let changed = false;
    for (const name of names) {
      if (store.links[name]) { delete store.links[name]; changed = true; }
    }
    if (changed) await saveSourceLinks(store);
  } catch { /* 清理失败靠上限兜底 */ }
}

function decodeBody(req: HTTPRequest): string {
  const b: unknown = req.body;
  if (!b) return '';
  if (typeof b === 'string') return b;
  const bytes = b as Uint8Array;
  let out = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  }
  try {
    return decodeURIComponent(escape(out));
  } catch {
    return out;
  }
}

function parseJsonBody(req: HTTPRequest): Record<string, unknown> {
  try {
    const v = JSON.parse(decodeBody(req) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

class ServiceError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

// 后端登录：AUTH_USER/AUTH_PASSWORD 都设时，POST /login 表单
// （username/password）成功后下发 Flask session cookie；/api/health 免登录。
// 宿主 fetch 不自动带 Cookie，用 SDK CookieJar 收集 Set-Cookie 并手工回带。
// session 只缓存在插件进程内，设置变更或 401 时重新登录；账号密码存插件 storage。
interface ServiceSession {
  baseUrl: string;
  username: string;
  password: string;
  cookie: string;
}

let serviceSession: ServiceSession | null = null;
let serviceLoginPromise: Promise<string> | null = null;
let serviceLoginKey = '';

function hasServiceCredentials(cfg: Config): boolean {
  return Boolean(cfg.username && cfg.password);
}

function sessionMatches(cfg: Config, session: ServiceSession | null): boolean {
  return Boolean(
    session &&
      session.baseUrl === cfg.baseUrl &&
      session.username === cfg.username &&
      session.password === cfg.password,
  );
}

async function loginService(cfg: Config): Promise<string> {
  const loginUrl = cfg.baseUrl + '/login';
  let resp: Response;
  try {
    resp = await fetch(loginUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Fetch-Timeout-Ms': '10000',
        // 宿主 fetch 不认 redirect:'manual'，必须用控制头禁止跟随重定向，
        // 否则 Go net/http 跟随 302 时吞掉中间跳的 Set-Cookie，拿不到 session。
        'X-Fetch-No-Redirect': '1',
      },
      body:
        'username=' + encodeURIComponent(cfg.username) +
        '&password=' + encodeURIComponent(cfg.password),
      redirect: 'manual',
    });
  } catch (e) {
    throw new ServiceError('连不上汽水服务（' + cfg.baseUrl + '），检查服务是否运行、地址是否正确');
  }
  if (resp.status === 401) {
    throw new ServiceError('汽水服务登录失败（401），请检查设置里的账号密码', 401);
  }
  if (resp.status < 200 || resp.status >= 400) {
    throw new ServiceError('汽水服务登录失败（HTTP ' + resp.status + '），请检查服务地址和账号密码', resp.status);
  }
  const jar = new CookieJar();
  jar.addFromResponse(resp, loginUrl);
  const cookie = jar.getCookieHeader(cfg.baseUrl + '/api/fetch');
  if (!cookie) {
    throw new ServiceError('汽水服务登录未拿到 session（HTTP ' + resp.status + '），请检查服务地址和账号密码', 401);
  }
  serviceSession = {
    baseUrl: cfg.baseUrl,
    username: cfg.username,
    password: cfg.password,
    cookie,
  };
  return cookie;
}

async function ensureServiceSession(cfg: Config, force = false): Promise<string> {
  if (!hasServiceCredentials(cfg)) return '';
  if (!force && sessionMatches(cfg, serviceSession)) return serviceSession?.cookie || '';
  const key = cfg.baseUrl + '\n' + cfg.username + '\n' + cfg.password;
  if (!force && serviceLoginPromise && serviceLoginKey === key) return serviceLoginPromise;
  serviceLoginKey = key;
  serviceLoginPromise = loginService(cfg);
  try {
    return await serviceLoginPromise;
  } finally {
    if (serviceLoginKey === key) {
      serviceLoginPromise = null;
      serviceLoginKey = '';
    }
  }
}

async function callServiceOnce(
  cfg: Config,
  path: string,
  init: { method?: string; body?: string },
  cookie: string,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'X-Fetch-Timeout-Ms': '10000' };
  if (init.body) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  let resp: Response;
  try {
    resp = await fetch(cfg.baseUrl + path, {
      method: init.method || 'GET',
      headers,
      body: init.body,
    });
  } catch (e) {
    throw new ServiceError('连不上汽水服务（' + cfg.baseUrl + '），检查服务是否运行、地址是否正确');
  }
  let data: Record<string, unknown> = {};
  try {
    data = (await resp.json()) as Record<string, unknown>;
  } catch {
    data = {};
  }
  return { status: resp.status, data };
}

// 调汽水服务 API：填了账号密码就先登录拿 session 再调；没填保持原行为。
// 已缓存 session 过期导致 401 时，强制重新登录并重试一次。
async function callService(
  cfg: Config,
  path: string,
  init: { method?: string; body?: string } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const cookie = await ensureServiceSession(cfg);
  let result = await callServiceOnce(cfg, path, init, cookie);
  if (result.status === 401 && hasServiceCredentials(cfg)) {
    const freshCookie = await ensureServiceSession(cfg, true);
    if (freshCookie && freshCookie !== cookie) {
      result = await callServiceOnce(cfg, path, init, freshCookie);
    }
  }
  if (result.status === 401) {
    throw new ServiceError(
      hasServiceCredentials(cfg)
        ? '汽水服务返回 401，请检查设置里的账号密码'
        : '汽水服务返回 401，服务可能开了登录，请在设置里填写账号密码',
      401,
    );
  }
  return result;
}

// ===== base64（QuickJS 不保证有 btoa/atob，自己实现）=====

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_REV: Record<string, number> = {};
for (let i = 0; i < B64.length; i++) B64_REV[B64[i]] = i;

// 整文件 base64 编解码是整理的主要 CPU 开销（QuickJS 里逐字节拼接字符串
// 可能退化成平方级），所以解码预分配定长数组按下标写，编码分块拼数组再 join。
function base64ToBytes(s: string): Uint8Array {
  const clean = s.replace(/[^A-Za-z0-9+/=]/g, '');
  const out = new Uint8Array((clean.length / 4) * 3);
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64_REV[clean[i]] ?? 0;
    const b = B64_REV[clean[i + 1]] ?? 0;
    const c = clean[i + 2] === '=' ? -1 : (B64_REV[clean[i + 2]] ?? 0);
    const d = clean[i + 3] === '=' ? -1 : (B64_REV[clean[i + 3]] ?? 0);
    out[o++] = ((a << 2) | (b >> 4)) & 0xff;
    if (c >= 0) out[o++] = (((b & 0xf) << 4) | (c >> 2)) & 0xff;
    if (d >= 0) out[o++] = (((c & 0x3) << 6) | d) & 0xff;
  }
  return o === out.length ? out : out.subarray(0, o);
}

// 只解码 base64 的前 maxBytes 字节（码率解析只需文件头，不必整文件解码）
function base64PrefixToBytes(s: string, maxBytes: number): Uint8Array {
  const chars = Math.min(s.length, Math.ceil(maxBytes / 3) * 4);
  return base64ToBytes(s.slice(0, chars));
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const CHUNK = 3 * 16384; // 3 的倍数，块内不产生填充符
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, bytes.length);
    let part = '';
    for (let i = start; i < end; i += 3) {
      const a = bytes[i];
      const b = i + 1 < bytes.length ? bytes[i + 1] : -1;
      const c = i + 2 < bytes.length ? bytes[i + 2] : -1;
      part += B64[a >> 2];
      part += B64[(((a & 0x3) << 4) | (b < 0 ? 0 : b >> 4)) & 0x3f];
      part += b < 0 ? '=' : B64[((((b & 0xf) << 2) | (c < 0 ? 0 : c >> 6)) & 0x3f)];
      part += c < 0 ? '=' : B64[c & 0x3f];
    }
    chunks.push(part);
  }
  return chunks.join('');
}

// ===== ID3v2 读写：改 TIT2/TPE1/TALB/TPUB 与用户添加的自定义标签，
// 其余帧（含 APIC 封面）原样保留 =====

interface Id3Tags {
  title: string;
  artist: string;
  album: string;
  publisher: string;
}

// 自定义标签：常用名映射到标准帧（年按版本用 TYER/TDRC，备注用 COMM），
// 其他名称写入 TXXX 帧（description=自定义名）。空值不写。
interface CustomTag {
  name: string;
  value: string;
}

const CUSTOM_TAG_FRAMES: Record<string, string> = {
  '流派': 'TCON',
  '作曲': 'TCOM',
  '作词': 'TEXT',
  '音轨号': 'TRCK',
  '副标题': 'TIT3',
  '唱片集艺术家': 'TPE2',
  '版权': 'TCOP',
  '语言': 'TLAN',
  'BPM': 'TBPM',
  '碟号': 'TPOS',
};

function decodeUtf8(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  let i = start;
  while (i < end) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < end) {
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < end) {
      out += String.fromCharCode(
        ((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f),
      );
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < end) {
      const cp =
        ((b0 & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      const v = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
      i += 4;
    } else {
      i += 1; // 跳过非法字节
    }
  }
  return out;
}

function encodeUtf8(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i += 1;
      }
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000)
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
  }
  return out;
}

// 解码 ID3 文本帧 payload（首字节为编码：0=latin1 1=UTF-16 2=UTF-16BE 3=UTF-8）
function decodeId3Text(payload: Uint8Array): string {
  if (!payload.length) return '';
  const enc = payload[0];
  let s = '';
  if (enc === 3) {
    s = decodeUtf8(payload, 1, payload.length);
  } else if (enc === 1 || enc === 2) {
    let i = 1;
    let littleEndian = enc === 2 ? false : true;
    if (enc === 1 && payload.length >= 3) {
      if (payload[1] === 0xff && payload[2] === 0xfe) {
        littleEndian = true;
        i = 3;
      } else if (payload[1] === 0xfe && payload[2] === 0xff) {
        littleEndian = false;
        i = 3;
      }
    }
    for (; i + 1 < payload.length; i += 2) {
      const code = littleEndian
        ? payload[i] | (payload[i + 1] << 8)
        : (payload[i] << 8) | payload[i + 1];
      if (code === 0) break;
      s += String.fromCharCode(code);
    }
    return s.trim();
  } else {
    for (let i = 1; i < payload.length && payload[i] !== 0; i++) {
      s += String.fromCharCode(payload[i]);
    }
  }
  return s.replace(/\0.*$/s, '').trim();
}

interface Id3Frame {
  id: string;
  raw: Uint8Array; // 帧头 + payload 原始字节
  payload: Uint8Array;
}

interface ParsedId3 {
  version: number; // 3 或 4；无标签时为 0
  frames: Id3Frame[];
  audioStart: number; // 音频数据起始偏移（跳过标签与 footer）
}

function synchsafe(b: Uint8Array, off: number): number {
  return ((b[off] & 0x7f) << 21) | ((b[off + 1] & 0x7f) << 14) | ((b[off + 2] & 0x7f) << 7) | (b[off + 3] & 0x7f);
}

function parseId3(bytes: Uint8Array): ParsedId3 {
  if (
    bytes.length < 10 ||
    bytes[0] !== 0x49 || // I
    bytes[1] !== 0x44 || // D
    bytes[2] !== 0x33 // 3
  ) {
    return { version: 0, frames: [], audioStart: 0 };
  }
  const version = bytes[3];
  if (version !== 3 && version !== 4) {
    throw new Error('不支持的 ID3 版本 v2.' + version + '，未做修改');
  }
  const flags = bytes[5];
  const tagSize = synchsafe(bytes, 6);
  let tagEnd = Math.min(10 + tagSize, bytes.length);
  let audioStart = tagEnd;
  if (version === 4 && flags & 0x10) audioStart = Math.min(tagEnd + 10, bytes.length); // footer

  // 标签体（必要时去 unsynchronisation：FF 00 -> FF）
  let body = bytes.subarray(10, tagEnd);
  if (flags & 0x80) {
    const out: number[] = [];
    for (let i = 0; i < body.length; i++) {
      out.push(body[i]);
      if (body[i] === 0xff && body[i + 1] === 0x00) i += 1;
    }
    body = new Uint8Array(out);
    tagEnd = 10 + body.length;
  }

  let pos = 0;
  if (flags & 0x40) {
    // 扩展头：v2.3 为 4 字节大小(不含自身)+内容；v2.4 为 synchsafe 大小(含自身)
    if (version === 3 && body.length >= 4) {
      pos = 4 + (((body[0] << 24) | (body[1] << 16) | (body[2] << 8) | body[3]) >>> 0);
    } else if (version === 4 && body.length >= 4) {
      pos = synchsafe(body, 0);
    }
  }

  const frames: Id3Frame[] = [];
  while (pos + 10 <= body.length) {
    const id = String.fromCharCode(body[pos], body[pos + 1], body[pos + 2], body[pos + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break; // 进入 padding
    const size =
      version === 4
        ? synchsafe(body, pos + 4)
        : ((body[pos + 4] << 24) | (body[pos + 5] << 16) | (body[pos + 6] << 8) | body[pos + 7]) >>> 0;
    if (pos + 10 + size > body.length) break;
    frames.push({
      id,
      // 用 subarray 视图不复制（封面帧可能几百 KB），写出时 out.set 会拷贝
      raw: body.subarray(pos, pos + 10 + size),
      payload: body.subarray(pos + 10, pos + 10 + size),
    });
    pos += 10 + size;
  }
  return { version, frames, audioStart };
}

function readId3Tags(bytes: Uint8Array): Id3Tags {
  const { frames } = parseId3(bytes);
  const get = (id: string): string => {
    const f = frames.find((x) => x.id === id);
    return f ? decodeId3Text(f.payload) : '';
  };
  return { title: get('TIT2'), artist: get('TPE1'), album: get('TALB'), publisher: get('TPUB') };
}

// 提取 APIC 封面为 data URL（整理行文件名悬停气泡用）：
// payload = 编码字节 + MIME(latin1, 0 结尾) + 图片类型字节 + 描述(按编码结尾) + 图片字节。
// 无封面/解析不了返回 null，前端只显示文件名。
function extractCoverDataUrl(bytes: Uint8Array): string | null {
  let frames: Id3Frame[];
  try {
    frames = parseId3(bytes).frames;
  } catch {
    return null;
  }
  const apic = frames.find((f) => f.id === 'APIC');
  if (!apic || apic.payload.length < 4) return null;
  const p = apic.payload;
  const enc = p[0];
  let i = 1;
  let mime = '';
  while (i < p.length && p[i] !== 0) {
    mime += String.fromCharCode(p[i]);
    i += 1;
  }
  i += 1; // 跳过 MIME 结尾 0
  if (i >= p.length) return null;
  i += 1; // 跳过图片类型字节
  // 描述结尾：latin1/UTF-8 单 0，UTF-16 双 0（按 2 字节对齐找）
  if (enc === 1 || enc === 2) {
    let found = false;
    for (; i + 1 < p.length; i += 2) {
      if (p[i] === 0 && p[i + 1] === 0) {
        i += 2;
        found = true;
        break;
      }
    }
    if (!found) return null;
  } else {
    while (i < p.length && p[i] !== 0) i += 1;
    i += 1;
  }
  if (i >= p.length) return null;
  const img = p.subarray(i);
  if (!/^image\//i.test(mime)) {
    // MIME 缺失/异常时按文件头嗅探，只认常见图片
    if (img.length >= 3 && img[0] === 0xff && img[1] === 0xd8 && img[2] === 0xff) mime = 'image/jpeg';
    else if (img.length >= 4 && img[0] === 0x89 && img[1] === 0x50 && img[2] === 0x4e && img[3] === 0x47) mime = 'image/png';
    else return null;
  }
  return 'data:' + mime.toLowerCase() + ';base64,' + bytesToBase64(img);
}

// ===== MP3 码率解析：跳过 ID3 后找首个帧头；有 Xing/Info 头时按总帧数/总字节算平均码率（VBR 更准）=====

const MP3_BITRATES: Record<string, number[]> = {
  // MPEG1 Layer I / II / III
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  // MPEG2/2.5 Layer I
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  // MPEG2/2.5 Layer II / III
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG1
  2: [22050, 24000, 16000], // MPEG2
  0: [11025, 12000, 8000], // MPEG2.5
};

interface Mp3Info { bitrate: number; durationSec: number | null }
function parseMp3Info(bytes: Uint8Array, fileSize: number): Mp3Info | null {
  let start = 0;
  try {
    start = parseId3(bytes).audioStart;
  } catch {
    start = 0;
  }
  // 在音频起始附近找帧同步（容忍少量填充/垃圾字节）
  const limit = Math.min(bytes.length - 4, start + 65536);
  for (let i = start; i <= limit; i++) {
    if (bytes[i] !== 0xff || (bytes[i + 1] & 0xe0) !== 0xe0) continue;
    const versionBits = (bytes[i + 1] >> 3) & 0x3;
    const layerBits = (bytes[i + 1] >> 1) & 0x3;
    if (versionBits === 1 || layerBits === 0) continue;
    const bitrateIdx = (bytes[i + 2] >> 4) & 0xf;
    const sampleIdx = (bytes[i + 2] >> 2) & 0x3;
    if (bitrateIdx === 0 || bitrateIdx === 15 || sampleIdx === 3) continue;
    const layer = 4 - layerBits; // 3->I, 2->II, 1->III
    const versionKey = versionBits === 3 ? '1' : '2';
    const bitrate = MP3_BITRATES[versionKey + '-' + layer]?.[bitrateIdx];
    const sampleRate = MP3_SAMPLE_RATES[versionBits]?.[sampleIdx];
    if (!bitrate || !sampleRate) continue;
    // Xing/Info 头：位于首帧内（偏移随版本/声道模式），带总帧数+总字节时算平均码率
    const channelMode = (bytes[i + 3] >> 6) & 0x3;
    const sideInfo = versionBits === 3 ? (channelMode === 3 ? 17 : 32) : channelMode === 3 ? 9 : 17;
    const xingOff = i + 4 + sideInfo;
    if (xingOff + 16 <= bytes.length) {
      const tag = String.fromCharCode(bytes[xingOff], bytes[xingOff + 1], bytes[xingOff + 2], bytes[xingOff + 3]);
      if (tag === 'Xing' || tag === 'Info') {
        const flags =
          ((bytes[xingOff + 4] << 24) | (bytes[xingOff + 5] << 16) | (bytes[xingOff + 6] << 8) | bytes[xingOff + 7]) >>> 0;
        let p = xingOff + 8;
        let frames = 0;
        let totalBytes = 0;
        if (flags & 1) {
          frames = ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0;
          p += 4;
        }
        if (flags & 2) {
          totalBytes = ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0;
        }
        const samplesPerFrame = layer === 1 ? 384 : layer === 2 ? 1152 : versionBits === 3 ? 1152 : 576;
        if (frames > 0 && totalBytes > 0) {
          const avg = (totalBytes * 8 * sampleRate) / (frames * samplesPerFrame) / 1000;
          if (avg > 0 && avg < 2000) {
            return { bitrate: Math.round(avg), durationSec: Math.round((frames * samplesPerFrame) / sampleRate) };
          }
        }
      }
    }
    // 无 Xing 头：按 CBR 估算时长（音频字节数/码率，扣掉 ID3 标签部分）；
    // VBR 无 Xing 时首帧码率不代表平均，估算可能偏差，汽水/常见编码器一般带 Xing 头
    const audioBytes = Math.max(0, fileSize - i);
    const durationSec = audioBytes > 0 ? Math.round((audioBytes * 8) / (bitrate * 1000)) : null;
    return { bitrate, durationSec };
  }
  return null;
}

// 码率缓存（内存，插件重启清）：key=文件名|大小|修改时间，文件变了自动失效。
// 列表刷新不读汽水文件（提速），码率由前端后台逐个请求 /api/fetch-bitrate 补齐，
// 之后刷新直接命中缓存，不再读文件。
const bitrateCache = new Map<string, Mp3Info | null>();
function bitrateCacheKey(name: string, size: number, modTime: number): string {
  return name + '|' + size + '|' + modTime;
}

// 文件名兜底：汽水服务只嵌封面、不写歌名/歌手/专辑标签，标签读不到时
// 按「歌名-歌手-汽水音乐.mp3」解析。歌名里可能有连字符，所以从尾部切：
// 先去掉「-汽水音乐.mp3」，再按最后一个连字符分歌名/歌手。不符合格式返回 null。
function parseQishuiFileName(name: string): { title: string; artist: string } | null {
  const m = /^(.+)-汽水音乐\.mp3$/i.exec(name);
  if (!m) return null;
  const stem = m[1];
  const idx = stem.lastIndexOf('-');
  if (idx <= 0 || idx >= stem.length - 1) return null;
  const title = stem.slice(0, idx).trim();
  const artist = stem.slice(idx + 1).trim();
  if (!title || !artist) return null;
  return { title, artist };
}

// 文本编码：v2.4 用 UTF-8，v2.3 用 UTF-16LE + BOM（兼容性最好）
function encodeId3Text(s: string, version: number): number[] {
  if (version === 4) return encodeUtf8(s);
  const out = [0xff, 0xfe];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out.push(c & 0xff, (c >> 8) & 0xff);
  }
  return out;
}

function id3EncodingByte(version: number): number {
  return version === 4 ? 3 : 1;
}

function buildFrame(id: string, payload: number[], version: number): Uint8Array {
  const size = payload.length;
  const head = [id.charCodeAt(0), id.charCodeAt(1), id.charCodeAt(2), id.charCodeAt(3)];
  if (version === 4) {
    head.push((size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f);
  } else {
    head.push((size >> 24) & 0xff, (size >> 16) & 0xff, (size >> 8) & 0xff, size & 0xff);
  }
  head.push(0, 0); // 帧标志
  return new Uint8Array([...head, ...payload]);
}

function buildTextFrame(id: string, value: string, version: number): Uint8Array {
  return buildFrame(id, [id3EncodingByte(version), ...encodeId3Text(value, version)], version);
}

// COMM：编码 + 语言(3字节) + 描述(空，null 结尾) + 文本
function buildCommentFrame(value: string, version: number): Uint8Array {
  const terminator = version === 4 ? [0] : [0, 0];
  const payload = [
    id3EncodingByte(version),
    0x63, 0x68, 0x69, // 'chi'
    ...encodeId3Text('', version),
    ...terminator,
    ...encodeId3Text(value, version),
  ];
  return buildFrame('COMM', payload, version);
}

// TXXX：编码 + 描述(自定义名，null 结尾) + 值
function buildUserTextFrame(name: string, value: string, version: number): Uint8Array {
  const terminator = version === 4 ? [0] : [0, 0];
  const payload = [
    id3EncodingByte(version),
    ...encodeId3Text(name, version),
    ...terminator,
    ...encodeId3Text(value, version),
  ];
  return buildFrame('TXXX', payload, version);
}

// 读 TXXX 帧的 description（用于同名替换、保留其他自定义帧）
function readTxxxDescription(payload: Uint8Array): string {
  if (!payload.length) return '';
  const enc = payload[0];
  if (enc === 1 || enc === 2) {
    // UTF-16：description 以双字节 0 结尾（按 2 字节对齐找）
    let end = payload.length;
    for (let i = 1; i + 1 < payload.length; i += 2) {
      if (payload[i] === 0 && payload[i + 1] === 0) {
        end = i;
        break;
      }
    }
    return decodeId3Text(new Uint8Array([enc, ...payload.subarray(1, end)]));
  }
  let end = payload.indexOf(0, 1);
  if (end < 0) end = payload.length;
  return decodeId3Text(new Uint8Array([enc, ...payload.subarray(1, end)]));
}

// 改写标签：替换/新增 TIT2、TPE1、TALB、TPUB（空值则删除该帧），
// 自定义标签空值不写（已有帧不动），其余帧原样保留；
// 无标签时新建 v2.3。保留原版本号（v2.3/v2.4 帧大小编码按版本处理）。
function rewriteId3Tags(bytes: Uint8Array, tags: Id3Tags, customTags: CustomTag[] = []): Uint8Array {
  const parsed = parseId3(bytes);
  const version = parsed.version || 3;
  const wanted: Array<[string, string]> = [
    ['TIT2', tags.title.trim()],
    ['TPE1', tags.artist.trim()],
    ['TALB', tags.album.trim()],
    ['TPUB', tags.publisher.trim()],
  ];

  // 自定义标签归一化：同名后填的覆盖先填的；空名/空值丢弃
  const customByName = new Map<string, string>();
  for (const t of customTags) {
    const name = String(t.name || '').trim().slice(0, 64);
    const value = String(t.value || '').trim().slice(0, 2000);
    if (name && value) customByName.set(name, value);
  }
  // 要替换掉的已有帧 ID 集合（标准帧），及要替换的 TXXX description 集合
  const customFrameIds = new Set<string>();
  const customTxxxNames = new Set<string>();
  const customFrames: Uint8Array[] = [];
  for (const [name, value] of customByName) {
    if (name === '年') {
      customFrameIds.add('TYER');
      customFrameIds.add('TDRC');
      customFrames.push(buildTextFrame(version === 4 ? 'TDRC' : 'TYER', value, version));
    } else if (name === '备注') {
      customFrameIds.add('COMM');
      customFrames.push(buildCommentFrame(value, version));
    } else if (CUSTOM_TAG_FRAMES[name]) {
      customFrameIds.add(CUSTOM_TAG_FRAMES[name]);
      customFrames.push(buildTextFrame(CUSTOM_TAG_FRAMES[name], value, version));
    } else {
      customTxxxNames.add(name);
      customFrames.push(buildUserTextFrame(name, value, version));
    }
  }

  const replaced = new Set<string>();
  const parts: Uint8Array[] = [];
  for (const frame of parsed.frames) {
    const w = wanted.find(([id]) => id === frame.id);
    if (w) {
      if (!replaced.has(w[0])) {
        replaced.add(w[0]);
        if (w[1]) parts.push(buildTextFrame(w[0], w[1], version));
      }
      // 同 ID 的重复帧丢弃
    } else if (customFrameIds.has(frame.id)) {
      // 已有同类帧被自定义标签替换，不保留
    } else if (frame.id === 'TXXX' && customTxxxNames.has(readTxxxDescription(frame.payload))) {
      // 同名 TXXX 被替换，其他自定义帧保留
    } else {
      parts.push(frame.raw);
    }
  }
  for (const [id, value] of wanted) {
    if (!replaced.has(id) && value) parts.push(buildTextFrame(id, value, version));
  }
  parts.push(...customFrames);

  const PADDING = 1024;
  let bodyLen = PADDING;
  for (const p of parts) bodyLen += p.length;
  const header = new Uint8Array(10);
  header[0] = 0x49;
  header[1] = 0x44;
  header[2] = 0x33;
  header[3] = version;
  header[4] = 0;
  header[5] = 0; // 清除 unsync/扩展头/footer 标志（已在解析时处理）
  header[6] = (bodyLen >> 21) & 0x7f;
  header[7] = (bodyLen >> 14) & 0x7f;
  header[8] = (bodyLen >> 7) & 0x7f;
  header[9] = bodyLen & 0x7f;

  const audio = bytes.subarray(parsed.audioStart);
  const out = new Uint8Array(10 + bodyLen + audio.length);
  out.set(header, 0);
  let pos = 10;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(audio, 10 + bodyLen);
  return out;
}

// 触发 Songloft 曲库扫描入库：POST {host}/api/v1/scan（Bearer token，增量扫描）
async function triggerScan(): Promise<{ ok: boolean; message: string }> {
  try {
    const host = (await songloft.plugin.getHostUrl()).replace(/\/+$/, '');
    const token = await songloft.plugin.getToken();
    const resp = await fetch(host + '/api/v1/scan', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
        'X-Fetch-Timeout-Ms': '15000',
      },
      body: '{}',
    });
    let data: Record<string, unknown> = {};
    try {
      data = (await resp.json()) as Record<string, unknown>;
    } catch {
      data = {};
    }
    if (resp.status < 200 || resp.status >= 300) {
      return {
        ok: false,
        message:
          '触发扫描失败（HTTP ' + resp.status + '）' + (data.error ? '：' + String(data.error) : ''),
      };
    }
    return { ok: true, message: '已触发曲库扫描，稍等片刻在曲库里查看' };
  } catch (e) {
    return { ok: false, message: '触发扫描失败：' + (e as Error).message };
  }
}

const router = createRouter();

// 设置：读
router.get('/api/settings', async () => {
  const cfg = await loadConfig();
  return jsonResponse({
    baseUrl: cfg.baseUrl,
    username: cfg.username,
    password: cfg.password,
    fetchDir: cfg.fetchDir,
    targetDir: cfg.targetDir,
    tagrUrl: cfg.tagrUrl,
  });
});

// 设置：保存
router.post('/api/settings', async (req) => {
  const body = parseJsonBody(req);
  const cfg = await loadConfig();
  const baseUrl = String(body.baseUrl || '').trim().replace(/\/+$/, '');
  if (baseUrl && !/^https?:\/\//.test(baseUrl)) {
    return jsonResponse({ error: '服务地址要以 http:// 或 https:// 开头' }, 400);
  }
  if (baseUrl) cfg.baseUrl = baseUrl;
  if (typeof body.username === 'string' || typeof body.password === 'string') {
    const username = typeof body.username === 'string' ? body.username.trim() : cfg.username;
    const password = typeof body.password === 'string' ? body.password : cfg.password;
    if (Boolean(username) !== Boolean(password)) {
      return jsonResponse({ error: '汽水音乐下载服务账号和密码要一起填写，或都留空' }, 400);
    }
    cfg.username = username;
    cfg.password = password;
  }
  if (typeof body.fetchDir === 'string') cfg.fetchDir = migrateDir(body.fetchDir, OLD_DEFAULT_FETCH_DIR, DEFAULT_FETCH_DIR);
  if (typeof body.targetDir === 'string') cfg.targetDir = migrateDir(body.targetDir, OLD_DEFAULT_TARGET_DIR, DEFAULT_TARGET_DIR);
  const tagrUrl = String(body.tagrUrl || '').trim().replace(/\/+$/, '');
  if (tagrUrl && !/^https?:\/\//.test(tagrUrl)) {
    return jsonResponse({ error: 'Tagr 地址要以 http:// 或 https:// 开头' }, 400);
  }
  if (tagrUrl) cfg.tagrUrl = tagrUrl;
  await songloft.storage.set(CONFIG_KEY, cfg);
  serviceSession = null;
  return jsonResponse({
    ok: true,
    baseUrl: cfg.baseUrl,
    username: cfg.username,
    password: cfg.password,
    fetchDir: cfg.fetchDir,
    targetDir: cfg.targetDir,
    tagrUrl: cfg.tagrUrl,
  });
});

// 待下载队列：读（页面加载时恢复，刷新不丢）
function sanitizeQueue(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const text = String(item ?? '').trim().slice(0, 4000);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= QUEUE_MAX) break;
  }
  return out;
}

router.get('/api/queue', async () => {
  const raw = await songloft.storage.get(QUEUE_KEY);
  return jsonResponse({ queue: sanitizeQueue(raw) });
});

// 待下载队列：保存（前端增删、下载后移除时同步整表）
router.post('/api/queue', async (req) => {
  const body = parseJsonBody(req);
  const queue = sanitizeQueue(body.queue);
  await songloft.storage.set(QUEUE_KEY, queue);
  return jsonResponse({ ok: true, queue });
});

// 健康检查
router.get('/api/health', async () => {
  const cfg = await loadConfig();
  try {
    const { status, data } = await callService(cfg, '/api/health');
    return jsonResponse({ ok: status === 200 && data.ok === true, baseUrl: cfg.baseUrl });
  } catch (e) {
    const err = e as ServiceError;
    return jsonResponse({ ok: false, baseUrl: cfg.baseUrl, error: err.message }, 200);
  }
});

// 提交下载任务
router.post('/api/submit', async (req) => {
  const body = parseJsonBody(req);
  const url = String(body.url || '').trim();
  if (!url) return jsonResponse({ error: '请粘贴汽水音乐分享链接' }, 400);
  const cfg = await loadConfig();
  try {
    const { status, data } = await callService(cfg, '/api/fetch', {
      method: 'POST',
      body: JSON.stringify({ url }),
    });
    if (status !== 200 || !data.job_id) {
      return jsonResponse({ error: String(data.error || '提交失败（HTTP ' + status + '）') }, status || 502);
    }
    await rememberPendingJob(String(data.job_id), url);
    return jsonResponse({ job_id: data.job_id });
  } catch (e) {
    const err = e as ServiceError;
    return jsonResponse({ error: err.message }, err.status || 502);
  }
});

// 查询任务状态（前端轮询）
router.get('/api/status', async (req) => {
  const jobId = parseQuery(req.query).job_id || '';
  if (!/^[A-Za-z0-9_-]+$/.test(jobId)) {
    return jsonResponse({ error: '缺少 job_id' }, 400);
  }
  const cfg = await loadConfig();
  try {
    const { status, data } = await callService(cfg, '/api/status/' + jobId);
    if (status !== 200) {
      return jsonResponse({ error: String(data.error || '查询失败（HTTP ' + status + '）') }, status || 502);
    }
    // 下载成功（或失败但已有部分文件）时记录 文件名 -> 原分享链接，整理行可复制
    if (data.status === 'done' || data.status === 'error') {
      await recordJobSourceLinks(jobId, data.files);
    }
    return jsonResponse(data);
  } catch (e) {
    const err = e as ServiceError;
    return jsonResponse({ error: err.message }, err.status || 502);
  }
});

// 触发曲库扫描（整理完成后前端调用）
router.post('/api/scan', async () => {
  const r = await triggerScan();
  return r.ok ? jsonResponse({ ok: true, message: r.message }) : jsonResponse({ error: r.message }, 502);
});

// 查询扫描进度（前端轮询）：GET {host}/api/v1/scan/progress
// 官方字段：status/scanned_files/total_files/discovered_files/imported_files/
// cleaned_files/failed_files/local_song_count/current_file/error/start_time/end_time
router.get('/api/scan-progress', async () => {
  try {
    const host = (await songloft.plugin.getHostUrl()).replace(/\/+$/, '');
    const token = await songloft.plugin.getToken();
    const resp = await fetch(host + '/api/v1/scan/progress', {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        'X-Fetch-Timeout-Ms': '10000',
      },
    });
    let data: Record<string, unknown> = {};
    try {
      data = (await resp.json()) as Record<string, unknown>;
    } catch {
      data = {};
    }
    if (resp.status < 200 || resp.status >= 300) {
      return jsonResponse(
        { error: '查询扫描进度失败（HTTP ' + resp.status + '）' + (data.error ? '：' + String(data.error) : '') },
        502,
      );
    }
    return jsonResponse(data);
  } catch (e) {
    return jsonResponse({ error: '查询扫描进度失败：' + (e as Error).message }, 502);
  }
});

// ===== 整理下载（fetch 目录）：列文件、改 ID3 标签、移到目标目录 =====

function musicPath(dir: string, name?: string): string {
  // dir 为空表示音乐根目录本身
  if (!dir) return 'music://' + (name || '');
  return 'music://' + dir + (name ? '/' + name : '');
}

function validFileName(name: string): boolean {
  return !!name && !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..' && /\.mp3$/i.test(name);
}

// 列出 fetch 目录里的 mp3 及当前标签
router.get('/api/fetch-files', async () => {
  const cfg = await loadConfig();
  let entries;
  try {
    entries = await songloft.fs.readdir(musicPath(cfg.fetchDir));
  } catch (e) {
    return jsonResponse(
      { error: '读不到下载目录 music://' + cfg.fetchDir + '：' + (e as Error).message, fetchDir: cfg.fetchDir, targetDir: cfg.targetDir },
      502,
    );
  }
  // 刷新提速：fs 接口不支持只读文件头，整文件 base64 读取是主要开销。
  // 文件名符合「歌名-歌手-汽水音乐.mp3」的直接按文件名预填，不读文件
  // （汽水服务只嵌封面、不写标题/唱片集/发行商标签，结果与读标签一致；
  // 取舍：若事先用 Tagr 改过这类文件的标签，预填以文件名为准，保存会覆盖）。
  // 其他文件并行读取标签，不再逐首串行等。
  const mp3s = entries.filter((entry) => !entry.isDir && /\.mp3$/i.test(entry.name));
  // 原分享链接映射：带给前端显示复制按钮；fetch 里已不存在的文件映射顺手清掉
  const sourceStore = await loadSourceLinks();
  const present = new Set(mp3s.map((entry) => entry.name));
  let sourceChanged = false;
  for (const name of Object.keys(sourceStore.links)) {
    if (!present.has(name)) { delete sourceStore.links[name]; sourceChanged = true; }
  }
  if (sourceChanged) {
    try { await saveSourceLinks(sourceStore); } catch { /* 清理失败靠上限兜底 */ }
  }
  const files = await Promise.all(
    mp3s.map(async (entry) => {
      const item: Record<string, unknown> = { name: entry.name, title: '', artist: '', album: '', publisher: '' };
      const source = sourceStore.links[entry.name];
      if (source) item.sourceUrl = source.url;
      // 文件大小走 stat（便宜，不读文件内容）；码率/时长命中缓存才带上，
      // 没缓存的由前端后台请求 /api/fetch-bitrate 补齐，不拖慢刷新
      let size = 0;
      let modTime = 0;
      try {
        const st = await songloft.fs.stat(musicPath(cfg.fetchDir, entry.name));
        size = st.size;
        modTime = st.modTime;
        item.size = size;
        item.modTime = modTime;
        const cached = bitrateCache.get(bitrateCacheKey(entry.name, size, modTime));
        if (cached) {
          item.bitrate = cached.bitrate;
          if (cached.durationSec) item.durationSec = cached.durationSec;
        }
      } catch {
        /* stat 失败就不显示大小/码率，不影响整理 */
      }
      const parsed = parseQishuiFileName(entry.name);
      if (parsed) {
        item.title = parsed.title;
        item.album = parsed.artist;
        item.publisher = '汽水音乐';
        return item;
      }
      try {
        const b64 = await songloft.fs.readFile(musicPath(cfg.fetchDir, entry.name), { encoding: 'base64' });
        const bytes = base64ToBytes(b64);
        // 这类文件本来就整文件读了，顺手解析码率/时长并缓存，不额外读
        if (!item.bitrate) {
          const info = parseMp3Info(bytes, size || bytes.length);
          if (info) {
            item.bitrate = info.bitrate;
            if (info.durationSec) item.durationSec = info.durationSec;
            if (size) bitrateCache.set(bitrateCacheKey(entry.name, size, modTime), info);
          }
        }
        const tags = readId3Tags(bytes);
        // 三项都自动填：标题标签优先；唱片集填标签（用户曲库规律：
        // 标题=歌名、唱片集=歌手名）；发行商标签读不到时填「汽水音乐」。
        // 已有标签值的字段以标签为准，不覆盖。用户仍可手动改后再保存。
        // 歌手按用户要求不预填，保持空框，保存时空值删 TPE1 帧。
        item.title = tags.title || '';
        item.album = tags.album || '';
        item.publisher = tags.publisher || '汽水音乐';
      } catch (e) {
        item.error = '读取标签失败：' + (e as Error).message;
        item.publisher = '汽水音乐';
      }
      return item;
    }),
  );
  // 最近下载的排第 1 个：按文件修改时间倒序；拿不到修改时间的保持原序兜底
  files
    .map((file, index) => ({ file, index }))
    .sort((a, b) => (Number(b.file.modTime) || 0) - (Number(a.file.modTime) || 0) || a.index - b.index)
    .forEach(({ file }, index) => { files[index] = file; });
  return jsonResponse({ fetchDir: cfg.fetchDir, targetDir: cfg.targetDir, files });
});

// 保存标签并移动：目标重名直接跳过（不移动、不覆盖、不改名，fetch 原文件保留）；
// 否则写临时文件 -> 移到目标目录 -> 删原文件 -> 触发扫描
router.post('/api/organize', async (req) => {
  const body = parseJsonBody(req);
  const name = String(body.file || '');
  if (!validFileName(name)) return jsonResponse({ error: '文件名不合法' }, 400);
  const tags: Id3Tags = {
    title: String(body.title || ''),
    artist: String(body.artist || ''),
    album: String(body.album || ''),
    publisher: String(body.publisher || ''),
  };
  const customTags: CustomTag[] = Array.isArray(body.customTags)
    ? (body.customTags as Array<Record<string, unknown>>)
        .slice(0, 20)
        .map((t) => ({ name: String(t?.name || ''), value: String(t?.value || '') }))
    : [];
  const cfg = await loadConfig();
  const srcPath = musicPath(cfg.fetchDir, name);
  const tmpName = '.organize-tmp-' + name;
  const tmpPath = musicPath(cfg.fetchDir, tmpName);
  try {
    // 目标目录已有同名文件：跳过该首，不移动、不覆盖、不改名，
    // fetch 原文件原样保留（标签也不写）。先查再读文件，避免白读整文件。
    const destName = name;
    if (await songloft.fs.exists(musicPath(cfg.targetDir, destName))) {
      return jsonResponse({
        ok: true,
        skipped: true,
        message: '已跳过（重名）：目标目录已有同名文件，未移动',
      });
    }
    // 新版宿主预适配：默认三项（标题/唱片集/发行商都填好、无歌手、无 +标签
    // 额外字段）且宿主有 writeAudioTags 时，走宿主流式写标签+移动，
    // 不受 readFile/writeFile 10MiB 限制，超 10MB 也不用 Tagr。
    // 旧宿主（正式版 v2.13.15）无此接口，typeof 检查回退下面的 base64 路径；
    // 有额外字段或任一项清空（宿主接口省略字段=保留原值，删不掉）也走 base64。
    const effectiveCustom = customTags.filter((t) => t.name.trim() && t.value.trim());
    const hostTags = {
      title: tags.title.trim(),
      album: tags.album.trim(),
      publisher: tags.publisher.trim(),
    };
    if (
      !effectiveCustom.length &&
      !tags.artist.trim() &&
      hostTags.title && hostTags.album && hostTags.publisher &&
      typeof songloft.fs.writeAudioTags === 'function'
    ) {
      let result = await songloft.fs.writeAudioTags(srcPath, hostTags, {
        targetPath: musicPath(cfg.targetDir, destName),
      });
      // 扫描占用时等一会重试（指南：scan_in_progress 可等扫描结束后重试）
      for (let i = 0; result.state === 'scan_in_progress' && i < 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        result = await songloft.fs.writeAudioTags(srcPath, hostTags, {
          targetPath: musicPath(cfg.targetDir, destName),
        });
      }
      if (result.state === 'target_exists') {
        return jsonResponse({
          ok: true,
          skipped: true,
          message: '已跳过（重名）：目标目录已有同名文件，未移动',
        });
      }
      if (result.state === 'moved' || result.state === 'source_retained') {
        const retained = result.state === 'source_retained';
        if (!retained) await removeSourceLinks([name]);
        const movedTo = cfg.targetDir ? cfg.targetDir + '/' + destName : destName;
        const warning = result.state === 'source_retained'
          ? '已移到目标目录，但 fetch 原文件仍保留（' + result.detail + '），留在列表里可批量删除'
          : undefined;
        // 批量整理时前端传 scan:false，收集最晚 scanReadyAt 后统一扫描
        if (body.scan === false) {
          return jsonResponse({
            ok: true,
            movedTo,
            retained,
            scanReadyAt: result.scanReadyAt || null,
            warning,
            message: '已保存标签并移动',
          });
        }
        // 单首直接扫：等到 scanReadyAt 再触发，避免刚修改的文件被扫描跳过
        const readyAt = result.scanReadyAt ? Date.parse(result.scanReadyAt) : NaN;
        if (!Number.isNaN(readyAt)) {
          const waitMs = readyAt - Date.now();
          if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, 15000)));
        }
        const scan = await triggerScan();
        return jsonResponse({
          ok: true,
          movedTo,
          retained,
          warning,
          scanOk: scan.ok,
          message: scan.ok ? '已保存标签并移动，' + scan.message : '已保存标签并移动，但' + scan.message + '，请手动扫描',
        });
      }
      return jsonResponse(
        { error: '整理失败，原文件未动：' + result.state + (result.detail ? '（' + result.detail + '）' : '') },
        502,
      );
    }
    const b64 = await songloft.fs.readFile(srcPath, { encoding: 'base64' });
    const rewritten = rewriteId3Tags(base64ToBytes(b64), tags, customTags);
    // 先写临时文件，成功后再移动，避免写坏原文件
    await songloft.fs.writeFile(tmpPath, bytesToBase64(rewritten), { encoding: 'base64' });

    await songloft.fs.rename(tmpPath, musicPath(cfg.targetDir, destName));
    try {
      await songloft.fs.unlink(srcPath);
    } catch (e) {
      return jsonResponse({
        ok: true,
        movedTo: cfg.targetDir ? cfg.targetDir + '/' + destName : destName,
        warning: '已移到目标目录，但删除 fetch 原文件失败：' + (e as Error).message,
      });
    }
    // 已移走，清掉原分享链接映射（删原文件失败的 warning 分支不走这里，映射保留）
    await removeSourceLinks([name]);
    // 批量整理时前端传 scan:false，全部处理完后统一触发一次扫描
    if (body.scan === false) {
      return jsonResponse({
        ok: true,
        movedTo: cfg.targetDir ? cfg.targetDir + '/' + destName : destName,
        message: '已保存标签并移动',
      });
    }
    const scan = await triggerScan();
    return jsonResponse({
      ok: true,
      movedTo: cfg.targetDir ? cfg.targetDir + '/' + destName : destName,
      scanOk: scan.ok,
      message: scan.ok ? '已保存标签并移动，' + scan.message : '已保存标签并移动，但' + scan.message + '，请手动扫描',
    });
  } catch (e) {
    try {
      await songloft.fs.unlink(tmpPath);
    } catch {
      /* 临时文件可能没写出来，忽略 */
    }
    return jsonResponse({ error: '整理失败，原文件未动：' + (e as Error).message }, 502);
  }
});

// 单首码率/时长（前端列表渲染后后台逐个补齐，不阻塞刷新）：
// fs 无部分读，只能整文件 base64 读回，但只解码文件头（ID3+首帧）部分；
// 结果按 文件名|大小|修改时间 缓存，之后刷新直接命中。超 10MB 读不了就返回 null，前端只显示大小。
router.get('/api/fetch-bitrate', async (req) => {
  const name = parseQuery(req.query).file || '';
  if (!validFileName(name)) return jsonResponse({ error: '文件名不合法' }, 400);
  const cfg = await loadConfig();
  const path = musicPath(cfg.fetchDir, name);
  let size = 0;
  let modTime = 0;
  try {
    const st = await songloft.fs.stat(path);
    size = st.size;
    modTime = st.modTime;
  } catch {
    return jsonResponse({ bitrate: null });
  }
  const key = bitrateCacheKey(name, size, modTime);
  if (bitrateCache.has(key)) {
    const cached = bitrateCache.get(key);
    return jsonResponse({ bitrate: cached?.bitrate ?? null, durationSec: cached?.durationSec ?? null, size });
  }
  let info: Mp3Info | null = null;
  try {
    const b64 = await songloft.fs.readFile(path, { encoding: 'base64' });
    // 先解码前 64KB 拿到 ID3 大小，再按需解码到音频首帧之后
    let bytes = base64PrefixToBytes(b64, 65536);
    let audioStart = 0;
    try {
      audioStart = parseId3(bytes).audioStart;
    } catch {
      audioStart = 0;
    }
    if (audioStart + 8192 > bytes.length) {
      bytes = base64PrefixToBytes(b64, audioStart + 8192);
    }
    info = parseMp3Info(bytes, size);
  } catch {
    info = null; // 超 10MB 等读不了：不报错，前端只显示大小
  }
  if (bitrateCache.size > 1000) bitrateCache.clear();
  bitrateCache.set(key, info);
  return jsonResponse({ bitrate: info?.bitrate ?? null, durationSec: info?.durationSec ?? null, size });
});

// 单首试听地址：宿主 getFileUrl 返回含 access_token 的可访问 URL，
// 官方 SDK 注明可直接用于 <audio src>；music:// 路径需 fs:music（已有）。
// 不整文件读回，不受 fs.readFile 10MiB 限制。旧宿主无此接口时明确报错。
router.get('/api/fetch-play-url', async (req) => {
  const name = parseQuery(req.query).file || '';
  if (!validFileName(name)) return jsonResponse({ error: '文件名不合法' }, 400);
  if (typeof songloft.plugin.getFileUrl !== 'function') {
    return jsonResponse({ error: '当前宿主不支持试听（无 getFileUrl 接口），请升级 Songloft' }, 501);
  }
  const cfg = await loadConfig();
  try {
    const url = await songloft.plugin.getFileUrl(musicPath(cfg.fetchDir, name));
    if (!url) return jsonResponse({ error: '拿不到试听地址' }, 502);
    return jsonResponse({ url });
  } catch (e) {
    return jsonResponse({ error: '拿不到试听地址：' + (e as Error).message }, 502);
  }
});

// 单首封面（前端悬停文件名时才请求，不拖慢列表刷新）：
// 文件 ≤10MB 才整文件 base64 读回，只解码 ID3 标签部分提取 APIC；
// 超限/无封面返回 null，前端气泡只显示文件名。结果按 文件名|大小|修改时间 缓存。
const coverCache = new Map<string, string | null>();
router.get('/api/fetch-cover', async (req) => {
  const name = parseQuery(req.query).file || '';
  if (!validFileName(name)) return jsonResponse({ error: '文件名不合法' }, 400);
  const cfg = await loadConfig();
  const path = musicPath(cfg.fetchDir, name);
  let size = 0;
  let modTime = 0;
  try {
    const st = await songloft.fs.stat(path);
    size = st.size;
    modTime = st.modTime;
  } catch {
    return jsonResponse({ cover: null });
  }
  const key = bitrateCacheKey(name, size, modTime);
  if (coverCache.has(key)) return jsonResponse({ cover: coverCache.get(key) ?? null });
  let cover: string | null = null;
  if (size > 0 && size <= 10 * 1024 * 1024) {
    try {
      const b64 = await songloft.fs.readFile(path, { encoding: 'base64' });
      // 先解码文件头拿到 ID3 标签总长，再只解码标签部分（封面在标签里，不必整文件解码）
      let bytes = base64PrefixToBytes(b64, 65536);
      let tagEnd = 0;
      if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
        tagEnd = 10 + synchsafe(bytes, 6);
      }
      if (tagEnd > bytes.length) bytes = base64PrefixToBytes(b64, tagEnd);
      cover = extractCoverDataUrl(bytes);
    } catch {
      cover = null; // 读不了不报错，前端只显示文件名
    }
  }
  if (coverCache.size > 200) coverCache.clear();
  coverCache.set(key, cover);
  return jsonResponse({ cover });
});

// 批量删除下载目录里的 mp3：只删 fetch 目录下的文件，文件名校验防路径穿越，不触发扫描
router.post('/api/delete-fetch', async (req) => {
  const body = parseJsonBody(req);
  const names: string[] = Array.isArray(body.files)
    ? (body.files as unknown[]).slice(0, 200).map((n) => String(n || ''))
    : [];
  if (!names.length) return jsonResponse({ error: '没有要删除的文件' }, 400);
  const cfg = await loadConfig();
  const results = [];
  for (const name of names) {
    if (!validFileName(name)) {
      results.push({ file: name, error: '文件名不合法' });
      continue;
    }
    try {
      await songloft.fs.unlink(musicPath(cfg.fetchDir, name));
      results.push({ file: name, ok: true });
    } catch (e) {
      results.push({ file: name, error: '删除失败：' + (e as Error).message });
    }
  }
  await removeSourceLinks(results.filter((r) => r.ok).map((r) => r.file));
  return jsonResponse({ results });
});

globalThis.onInit = () => {
  songloft.log.info('qishui-downloader initialized');
};

globalThis.onHTTPRequest = (req: HTTPRequest) => router.handle(req);
