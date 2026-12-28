// hooks/models.mjs 模型目录：**只读缓存**；缓存没有才拉一次（并写缓存）。
//
// # 契约形状（与 magpie-loomy 一致）
//
//	provider.models = async (provider, ctx) => Record<id, model>
//
// 返回的是**按 id 索引的对象**，不是数组 —— magpie 的 provider.models 就是这个形状。
//
// # 模态与模型类型分类（修复生图/视频/TTS/向量模型混入对话列表）
//
// `https://llm.quwork.cn/v1/models`（new-api）实测返回：
//   - `ability_tags`: `["image"]`、`["video"]`、`["video","audio"]`、`["text","视觉"]`、`["text"]`，
//     但部分新上架模型（如 `gpt-image-2.6-*`、`qwen-image-3.0`、`doubao-seedance-2-6-*`、
//     `mimo-v2.5-tts*`、`text-embedding-v4`、`viduq3-*`、`happywan`）该字段为空数组 `[]`，
//     且 `doubao-seedream-5-0-pro-260628` 被误标了 `["image","text"]`。
//
// 旧实现完全丢弃了 `ability_tags`，又把未声明 `capabilities.output_modalities` 的模型
// 全部回落成 `output: ["text"]` + `reasoning: true`，导致所有生图/视频/TTS/向量模型都
// 出现在对话模型列表里，且识图模型的视觉能力全部丢失。
//
// 现在按优先级确定模型类别与模态：
//   1. 上游显式给出的结构化 `capabilities.output_modalities`（完整尊重，不覆盖）
//   2. 明确的专用非对话模型家族 ID（embedding / image / video / audio）—— 修复空 tag 与误标
//   3. 上游 `ability_tags` / `type`（兼容上游后续新增的任意新模型名）
//   4. 对话模型结合 `ability_tags`（如 `"视觉"`）、`KNOWN_MODEL_META`（CDN v13 规格）补齐识图与上下文上限
//
// # T-39：缓存优先
//
//	① 命中 `quwork-models-cache.json` → **直接返回，零上游请求**（除非 `ctx.refresh`/`ctx.forceRefresh`）
//	② `ctx.local === true` → 只读缓存/静态表，绝不发网络请求
//	③ 未命中 → 整个 provider **只拉一次**（模块级 promise 去重）→ 成功后写缓存
//	④ 拉失败 → 回落静态表，**不写缓存**，并打 `Symbol.for("magpie.fellBack")`

import {
  DEFAULT_MODELS,
  ENV_HEADERS,
  KNOWN_MODEL_META,
  MODELS_PATH,
  MODEL_BASE_URL,
  CATALOG_TIMEOUT_MS,
} from "../constants.mjs"
import { MODELS_CACHE_FILE, cacheDirOf, readCacheEntry, writeCacheEntry } from "../cache.mjs"

// ── 专用非对话模型 ID 识别（与 QuWork 实测 67 个模型及主流命名族对齐）──────

const EMBEDDING_ID_RE = /(?:^|[-_/])(?:text-)?embed(?:ding)?s?(?:[-_./\d]|$)|(?:^|[-_/])(?:bge|rerank(?:er)?)(?:[-_./\d]|$)/i

const IMAGE_GEN_ID_RE =
  /(?:^|[-_/])(?:gpt-image|dall-e|dalle|seedream|qwen-image|wan[\d.]*-image|imagen|flux|midjourney|ideogram|kolors|cogview|hy-image|jimeng-image|image-gen)(?:[-_./\d]|$)|(?:^|[-_/])[\w.-]+-image(?:[-_.\d]|$)/i

const VIDEO_GEN_ID_RE =
  /(?:^|[-_/])(?:seedance|happyhorse|happywan|vidu[\w.-]*|kling|sora|veo|hailuo|runway|pika|luma)(?:[-_./\d]|$)|(?:^|[-_/])minimax-h\d+(?![-_.]*image)(?:[-_.\d]|$)|(?:^|[-_/])(?:t2v|i2v|r2v|video)(?:[-_.\d]|$)|2video/i

const TTS_AUDIO_ID_RE = /(?:^|[-_/])(?:tts|cosyvoice|fish-speech|chattts)(?:[-_.\d]|$)|-tts(?:[-_.\d]|$)/i

const VL_CHAT_ID_RE = /(?:^|[-_/])vl(?:[-_.\d]|$)/i

const MULTIMODAL_VIDEO_REF_RE = /seedance|reference2video|r2v|vidu/i
const PURE_T2V_RE = /(?:^|[-_/])t2v(?:[-_.\d]|$)/i
const VOICE_CLONE_RE = /voice[-_]?clone/i

const VISION_TAGS = new Set(["视觉", "vision", "vl", "visual", "multimodal", "多模态"])

/** 查已知模型规格表（不区分大小写）。 */
export function knownMetaOf(id) {
  const key = String(id ?? "").trim().toLowerCase()
  return key ? KNOWN_MODEL_META[key] ?? null : null
}

/** 归一化上游 `ability_tags` 为去重小写字符串列表。 */
function abilityTagsOf(entry) {
  const raw = entry?.ability_tags ?? entry?.abilityTags
  return stringList(raw).map((t) => t.toLowerCase())
}

/**
 * 判定模型类别：`chat` | `image` | `video` | `audio` | `embedding`。
 *
 * ⚠ 若上游已经给了结构化 `capabilities.output_modalities`，由 `mapUpstreamCapabilities`
 *   直接按上游声明处理，不会落入 ID 推断。
 *
 * @param {{id?: string, type?: string, ability_tags?: string[], abilityTags?: string[]}} [entry]
 * @returns {"chat"|"image"|"video"|"audio"|"embedding"}
 */
export function classifyModelKind(entry) {
  const id = String(entry?.id ?? "").trim()
  const flatType = String(entry?.type ?? "").trim().toLowerCase()
  const tags = abilityTagsOf(entry)

  // ① 明确的专用模型家族 ID（修复 new-api 空 tag 或 `doubao-seedream-5-0-pro-260628` 误标 `["image","text"]`）
  if (id) {
    if (EMBEDDING_ID_RE.test(id)) return "embedding"
    if (IMAGE_GEN_ID_RE.test(id)) return "image"
    if (VIDEO_GEN_ID_RE.test(id)) return "video"
    if (TTS_AUDIO_ID_RE.test(id)) return "audio"
  }

  // ② 上游扁平 type 字段
  if (flatType === "embedding" || flatType === "embeddings") return "embedding"
  if (flatType === "image" || flatType === "images") return "image"
  if (flatType === "video" || flatType === "videos") return "video"
  if (flatType === "audio" || flatType === "tts" || flatType === "speech") return "audio"

  // ③ 上游 ability_tags（适配未来新增的任意生图/视频/音频/向量模型名）
  if (tags.length > 0) {
    const hasText = tags.includes("text") || tags.includes("chat")
    if (tags.includes("embedding") || tags.includes("rerank")) return "embedding"
    if (tags.includes("video") && !hasText) return "video"
    if (tags.includes("image") && !hasText && !tags.includes("video")) return "image"
    if ((tags.includes("audio") || tags.includes("tts")) && !hasText && !tags.includes("video")) return "audio"
  }

  return "chat"
}

/**
 * 上游能力声明 → magpie 的两组模态字段（**唯一一处映射**）。
 *
 * 规则：
 *   - 若上游显式给出 `capabilities.output_modalities`（非空数组），完全照上游映射
 *   - 否则按 `classifyModelKind(entry)` 严格区分 `image` / `video` / `audio` / `embedding` / `chat`：
 *     - 生图模型：`output: ["image"]`（`text: false`），不进对话列表
 *     - 视频模型：`output: ["video"]`（`text: false`），不进对话列表
 *     - 音频/TTS：`output: ["audio"]`（`text: false`），不进对话列表
 *     - 向量模型：`output: []`（全 `false`，magpie 识别为 `outputs: undefined, outputsSaid: true`），不进对话列表
 *     - 对话模型：`output: ["text"]`，并综合 `capabilities.vision` / `ability_tags`（含 `"视觉"`）
 *       / `supportsImage` / `KNOWN_MODEL_META` / `-vl` 补齐识图能力
 *
 * @param {any} [entry]
 */
export function mapUpstreamCapabilities(entry) {
  const raw = entry?.capabilities
  const up = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}

  const declaredIn = stringList(up.input_modalities)
  const declaredOut = stringList(up.output_modalities)

  // ① 上游明确给了结构化 output_modalities：完全按上游声明映射
  if (declaredOut.length > 0) {
    const input = declaredIn.length > 0 ? [...declaredIn] : ["text"]
    const output = [...declaredOut]
    const vision =
      up.vision === true ||
      entry?.vision === true ||
      entry?.supportsImage === true ||
      input.includes("image")
    if (vision && !input.includes("image")) input.push("image")

    const isTextOut = output.includes("text")
    const reasoning =
      typeof up.reasoning === "boolean" ? up.reasoning : isTextOut
    const toolcall = isTextOut
      ? up.function_calling !== false && entry?.function_calling !== false
      : up.function_calling === true

    return {
      kind: isTextOut ? "chat" : output.includes("image") ? "image" : output.includes("video") ? "video" : output.includes("audio") ? "audio" : "chat",
      vision,
      toolcall,
      reasoning,
      inputModalities: input,
      outputModalities: output,
      input: modalityFlags(input),
      output: modalityFlags(output),
    }
  }

  // ② 否则结合模型家族 + ability_tags 判定
  const kind = classifyModelKind(entry)
  const id = String(entry?.id ?? "").trim()

  if (kind === "image") {
    const input = declaredIn.length > 0 ? [...declaredIn] : ["text", "image"]
    if (!input.includes("text")) input.unshift("text")
    const output = ["image"]
    return {
      kind,
      vision: input.includes("image"),
      toolcall: false,
      reasoning: typeof up.reasoning === "boolean" ? up.reasoning : false,
      inputModalities: input,
      outputModalities: output,
      input: modalityFlags(input),
      output: modalityFlags(output),
    }
  }

  if (kind === "video") {
    let input
    if (declaredIn.length > 0) {
      input = [...declaredIn]
    } else if (MULTIMODAL_VIDEO_REF_RE.test(id)) {
      input = ["text", "image", "audio", "video"]
    } else if (PURE_T2V_RE.test(id)) {
      input = ["text"]
    } else {
      input = ["text", "image"]
    }
    const output = ["video"]
    return {
      kind,
      vision: input.includes("image"),
      toolcall: false,
      reasoning: typeof up.reasoning === "boolean" ? up.reasoning : false,
      inputModalities: input,
      outputModalities: output,
      input: modalityFlags(input),
      output: modalityFlags(output),
    }
  }

  if (kind === "audio") {
    const input =
      declaredIn.length > 0
        ? [...declaredIn]
        : VOICE_CLONE_RE.test(id)
          ? ["text", "audio"]
          : ["text"]
    const output = ["audio"]
    return {
      kind,
      vision: false,
      toolcall: false,
      reasoning: typeof up.reasoning === "boolean" ? up.reasoning : false,
      inputModalities: input,
      outputModalities: output,
      input: modalityFlags(input),
      output: modalityFlags(output),
    }
  }

  if (kind === "embedding") {
    const input = declaredIn.length > 0 ? [...declaredIn] : ["text"]
    const output = []
    return {
      kind,
      vision: false,
      toolcall: false,
      reasoning: false,
      inputModalities: input,
      outputModalities: output,
      input: modalityFlags(input),
      output: modalityFlags(output),
    }
  }

  // ③ 对话模型
  const tags = abilityTagsOf(entry)
  const known = knownMetaOf(id)
  const input = declaredIn.length > 0 ? [...declaredIn] : ["text"]
  const output = ["text"]

  const explicitlyNoVision =
    up.vision === false || entry?.vision === false || entry?.supportsImage === false
  const tagSaysVision = tags.some((t) => VISION_TAGS.has(t) || t === "image")
  const knownSaysVision = !explicitlyNoVision && known?.supportsImage === true
  const idSaysVision = !explicitlyNoVision && Boolean(id) && VL_CHAT_ID_RE.test(id)

  const vision =
    up.vision === true ||
    entry?.vision === true ||
    entry?.supportsImage === true ||
    input.includes("image") ||
    tagSaysVision ||
    knownSaysVision ||
    idSaysVision
  if (vision && !input.includes("image")) input.push("image")

  const reasoning = typeof up.reasoning === "boolean" ? up.reasoning : true

  return {
    kind: "chat",
    vision,
    toolcall: up.function_calling !== false && entry?.function_calling !== false,
    reasoning,
    inputModalities: input,
    outputModalities: output,
    input: modalityFlags(input),
    output: modalityFlags(output),
  }
}

/**
 * 把模态字符串数组摊成 magpie 要的布尔对象。
 *
 * ⚠ 必须**显式写全**五个布尔值：省掉不等于「按 text 处理」——
 * magpie 只认 `typeof input.image === "boolean"`，没写会退到 models.dev 按裸
 * 模型 id 投票，同名模型在别家标过 image 就会被当成能收图。
 */
function modalityFlags(mods) {
  const has = (m) => mods.includes(m)
  return { text: has("text"), image: has("image"), audio: has("audio"), video: has("video"), pdf: has("pdf") }
}

/** 只留非空字符串并去重。 */
function stringList(value) {
  if (!Array.isArray(value)) return []
  /** @type {string[]} */
  const out = []
  for (const v of value) {
    if (typeof v !== "string") continue
    const s = v.trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/**
 * 把一个模型条目转成 magpie 的 model 形状。
 *
 * @param {any} provider
 * @param {any} e
 */
function toModel(provider, e, baseUrl = MODEL_BASE_URL) {
  const prior = provider?.models?.[e.id] ?? {}
  const up = mapUpstreamCapabilities(e)
  const known = up.kind === "chat" ? knownMetaOf(e.id) : null
  const endpoints = stringList(e?.supported_endpoint_types ?? e?.supportedEndpointTypes).map((x) => x.toLowerCase())
  const also = up.kind === "chat" && endpoints.includes("anthropic") ? ["@ai-sdk/anthropic"] : prior.also
  const variants = e?.variants ?? prior.variants ?? known?.variants
  const resolvedUrl = prior?.api?.url || provider?.api || baseUrl
  const resolvedNpm = prior?.api?.npm || provider?.npm || "@ai-sdk/openai-compatible"

  return {
    ...prior,
    id: e.id,
    name: e.name || prior.name || e.id,
    api: {
      ...(prior.api ?? {}),
      id: prior?.api?.id || e.id,
      url: resolvedUrl,
      npm: resolvedNpm,
    },
    limit: {
      context: e.contextWindow || prior?.limit?.context || known?.contextWindow || 0,
      output: e.maxTokens || prior?.limit?.output || known?.maxTokens || 0,
    },
    capabilities: {
      ...(prior.capabilities ?? {}),
      toolcall: up.toolcall,
      reasoning: up.reasoning,
      input: up.input,
      output: up.output,
    },
    modalities: { input: up.inputModalities, output: up.outputModalities },
    attachment: up.inputModalities.some((k) => k !== "text"),
    supportsImage: up.vision,
    ...(variants ? { variants } : {}),
    ...(Array.isArray(also) && also.length > 0 ? { also } : {}),
  }
}

/**
 * 把一组条目整理成 `provider.models` 的返回值。
 *
 * @param {any} provider
 * @param {Array<any>} entries
 * @param {string} [baseUrl]
 * @returns {Record<string, object>}
 */
export function toMagpieModels(provider, entries, baseUrl = MODEL_BASE_URL) {
  /** @type {Record<string, object>} */
  const out = {}
  for (const e of entries) out[e.id] = toModel(provider, e, baseUrl)
  return out
}

/**
 * 拉 live 模型目录。
 *
 * @param {{modelBaseUrl?: string, llmToken: string, fetchImpl?: typeof fetch,
 *   signal?: AbortSignal, log?: any}} opts
 * @returns {Promise<Array<object> | null>} null = 拿不到（调用方回落）
 */
export async function fetchCatalog(opts) {
  const base = String(opts.modelBaseUrl ?? "").trim().replace(/\/+$/, "") || MODEL_BASE_URL
  const doFetch = opts.fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const headers = new Headers(ENV_HEADERS)
  headers.set("Authorization", `Bearer ${opts.llmToken}`)

  /** @type {RequestInit} */
  const init = { method: "GET", headers }
  init.signal = opts.signal ?? AbortSignal.timeout(CATALOG_TIMEOUT_MS)

  const resp = await doFetch(`${base}${MODELS_PATH}`, init)
  if (!resp.ok) {
    opts.log?.warn?.(`quwork: /v1/models 返回 HTTP ${resp.status}，回退静态模型表`)
    return null
  }

  /** @type {any} */
  const body = await resp.json().catch(() => null)
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []

  /** @type {Array<object>} */
  const out = []
  const seen = new Set()
  for (const src of list) {
    const id = String(src?.id ?? "").trim()
    if (!id || seen.has(id)) continue
    seen.add(id)

    const tags = stringList(src?.ability_tags ?? src?.abilityTags)
    const endpoints = stringList(src?.supported_endpoint_types ?? src?.supportedEndpointTypes)
    const ownedBy = String(src?.owned_by ?? "").trim()
    const flatType = typeof src?.type === "string" ? src.type.trim() : ""

    /** @type {any} */
    const item = {
      id,
      name: String(src?.name ?? "") || id,
      contextWindow: Number(src?.context_window ?? src?.contextWindow ?? src?.context_length) || 0,
      maxTokens: Number(src?.max_tokens ?? src?.maxTokens ?? src?.max_output_tokens) || 0,
    }
    if (src?.capabilities && typeof src.capabilities === "object") item.capabilities = src.capabilities
    if (typeof src?.supportsImage === "boolean") item.supportsImage = src.supportsImage
    if (typeof src?.vision === "boolean") item.vision = src.vision
    if (typeof src?.function_calling === "boolean") item.function_calling = src.function_calling
    if (tags.length > 0) item.ability_tags = tags
    if (endpoints.length > 0) item.supported_endpoint_types = endpoints
    if (ownedBy) item.owned_by = ownedBy
    if (flatType) item.type = flatType
    out.push(item)
  }

  return out.length > 0 ? out : null
}

/**
 * 正在飞的那次「拉目录」（T-39 的模块级去重闸）。
 *
 * @type {Map<string, Promise<Array<object>|null>>}
 */
const inFlight = new Map()

/**
 * 拉一次目录（同一网关并发只发一次），成功后写缓存。
 *
 * @param {{configDir: string, base: string, llmToken: string, fetchImpl?: typeof fetch, signal?: AbortSignal, log?: any}} opts
 * @returns {Promise<Array<object>|null>} null = 没拿到（调用方回落静态表；**不写缓存**）
 */
async function loadCatalogOnce(opts) {
  const key = opts.configDir ? `${opts.configDir}::${opts.base}` : ""
  const running = key ? inFlight.get(key) : null
  if (running) return running

  const task = (async () => {
    const live = await fetchCatalog({
      modelBaseUrl: opts.base,
      llmToken: opts.llmToken,
      fetchImpl: opts.fetchImpl,
      signal: opts.signal,
      log: opts.log,
    })
    if (!live || live.length === 0) return null
    if (opts.configDir) writeCacheEntry(opts.configDir, MODELS_CACHE_FILE, opts.base, { at: Date.now(), list: live })
    return live
  })().finally(() => {
    if (key) inFlight.delete(key)
  })

  if (key) inFlight.set(key, task)
  return task
}

/**
 * fellBackOf 给"不是账号自己的列表"打上宿主认的标记（CONTRACT 6-02）。
 * 宿主读 Symbol.for("magpie.fellBack")，带标记的列表**不参与路由**。
 */
function fellBackOf(models) {
  return Object.assign({ ...(models ?? {}) }, { [Symbol.for("magpie.fellBack")]: true })
}

export function makeModelsHook(opts = {}) {
  const log = opts.log ?? console
  const configDir = cacheDirOf(opts.configDir)
  const base = String(opts.modelBaseUrl ?? "").trim().replace(/\/+$/, "") || MODEL_BASE_URL

  return async function models(provider, ctx = {}) {
    const auth = ctx?.auth
    const llmToken = String(auth?.llmToken ?? auth?.access ?? "").trim()
    const forceRefresh = ctx?.refresh === true || ctx?.forceRefresh === true
    const localOnly = ctx?.local === true

    // 未登录：给静态表（标 fellBack）
    if (!llmToken) return fellBackOf(toMagpieModels(provider, DEFAULT_MODELS, base))

    // ① 命中缓存 → 零上游（除非宿主显式 refresh）
    if (!forceRefresh) {
      const cached = configDir ? readCacheEntry(configDir, MODELS_CACHE_FILE, base) : null
      if (cached && Array.isArray(cached.list) && cached.list.length > 0) {
        return toMagpieModels(provider, cached.list, base)
      }
    }

    // ② 宿主只允许本地读（localModels）时，绝不发网络请求
    if (localOnly) return fellBackOf(toMagpieModels(provider, DEFAULT_MODELS, base))

    try {
      // ③ 未命中或显式刷新 → 整个 provider 只拉一次 → 写缓存
      const live = await loadCatalogOnce({
        configDir,
        base,
        llmToken,
        fetchImpl: opts.fetchImpl,
        signal: ctx?.signal,
        log,
      })
      if (!live || live.length === 0) return fellBackOf(toMagpieModels(provider, DEFAULT_MODELS, base))
      return toMagpieModels(provider, live, base)
    } catch (e) {
      log?.warn?.(`quwork: 拉取实时模型目录失败，回退静态表: ${String(e?.message ?? e).slice(0, 160)}`)
      return fellBackOf(toMagpieModels(provider, DEFAULT_MODELS, base))
    }
  }
}

/**
 * 面板「刷新模型目录」用的**显式**拉取（T-39）。
 *
 * @param {{configDir?: string, modelBaseUrl?: string, llmToken: string,
 *   fetchImpl?: typeof fetch, signal?: AbortSignal, log?: any}} opts
 * @returns {Promise<{ok: boolean, count?: number, cached?: boolean, reason?: string}>}
 */
export async function refreshCatalogCache(opts = {}) {
  const configDir = cacheDirOf(opts.configDir)
  const base = String(opts.modelBaseUrl ?? "").trim().replace(/\/+$/, "") || MODEL_BASE_URL
  const llmToken = String(opts.llmToken ?? "").trim()
  if (!llmToken) return { ok: false, reason: "missing-llmToken" }

  const live = await fetchCatalog({
    modelBaseUrl: base,
    llmToken,
    fetchImpl: opts.fetchImpl,
    signal: opts.signal,
    log: opts.log,
  })
  if (!live || live.length === 0) return { ok: false, reason: "empty-catalog" }
  const written = configDir ? writeCacheEntry(configDir, MODELS_CACHE_FILE, base, { at: Date.now(), list: live }) : false
  return { ok: true, count: live.length, cached: written }
}
