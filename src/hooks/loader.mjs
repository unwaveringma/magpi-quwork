// hooks/loader.mjs 请求代理：把 magpie 发往上游的模型平面请求改写成 QuWork 模型平面。
//
// # 支持全部模型平面端点（对话 / 生图 / 视频 / 音频 / 向量 / Responses / Anthropic Messages）
//
//	/chat/completions            → 改写 URL + Bearer llmToken + 客户端头 + shapeBody（非 passthrough 时）
//	/images/generations          → 改写 URL + Bearer llmToken + 客户端头（原样透传 body，绝不加 stream）
//	/images/edits                → 改写 URL + Bearer llmToken + 客户端头（保留 multipart/form-data 边界）
//	/images/variations           → 同上
//	/videos, /videos/...         → 同上（视频创建、轮询、下载内容）
//	/video/generations           → 同上
//	/audio/speech|transcriptions|translations → 同上
//	/embeddings                  → 同上
//	/responses                   → 同上
//	/messages                    → 同上（Anthropic Messages 兼容）
//	/models, /models/...         → 同上
//
// 非模型平面请求（如 `llm.rrzu.com/api/user/self`）保持原样透传，不改 URL、不改鉴权。
//
// # 三条自律
//
//	① 只有 `/chat/completions` 在 `client-shape` 模式下补形态字段（`shapeBody`）；
//	   生图/视频/音频/向量/Messages/Responses 与 `passthrough` 模式一律逐字节原样发
//	② 鉴权只用 `llmToken`；每次请求重新读 `getAuth()`，避免刷新后的凭据卡死在闭包里
//	③ 响应状态码与正文原样交回宿主：不重试、不合成

import { CHAT_PATH, DEFAULT_BODY_MODE, ENV_HEADERS, MODEL_BASE_URL, clientUserAgent } from "../constants.mjs"
import { shapeBody } from "../body-shape.mjs"

/**
 * 匹配模型平面路径（兼容带 `/v1` 前缀或代理前缀的占位 URL），同时保留 query string。
 *
 * @param {string} url
 * @returns {{kind: "chat"|"image"|"video"|"audio"|"embedding"|"responses"|"messages"|"models", path: string, search: string} | null}
 */
export function matchModelPlanePath(url) {
  let pathname = ""
  let search = ""
  try {
    const parsed = new URL(url)
    pathname = parsed.pathname
    search = parsed.search || ""
  } catch {
    const s = String(url ?? "")
    const qAt = s.indexOf("?")
    pathname = qAt >= 0 ? s.slice(0, qAt) : s
    search = qAt >= 0 ? s.slice(qAt) : ""
  }

  const trimmed = pathname.replace(/\/+$/, "")
  if (!trimmed) return null

  // 平台 API（/api/...）绝不误判为模型平面
  if (/\/api(?:\/|$)/i.test(trimmed)) return null

  const rules = [
    ["chat", /(\/chat\/completions)$/i],
    ["image", /(\/images\/(?:generations|edits|variations))$/i],
    ["video", /(\/videos(?:\/[^/?#]+)*)$/i],
    ["video", /(\/video\/generations)$/i],
    ["audio", /(\/audio\/(?:speech|transcriptions|translations))$/i],
    ["embedding", /(\/embeddings)$/i],
    ["responses", /(\/responses)$/i],
    ["messages", /(\/messages)$/i],
    ["models", /(\/models(?:\/[^/?#]+)?)$/i],
  ]

  for (const [kind, re] of rules) {
    const m = trimmed.match(re)
    if (m) return { kind, path: m[1], search }
  }
  return null
}

/** 判断一个 URL 是不是对话请求（只看路径，不看 host —— 占位 host 会变）。 */
function isChatUrl(url) {
  return matchModelPlanePath(url)?.kind === "chat"
}

/** 拼接 base + 路径（base 末尾斜杠会被吃掉）。 */
function joinUrl(base, path) {
  return `${String(base ?? "").trim().replace(/\/+$/, "")}${path}`
}

/** 判断 body 是否像 multipart/二进制（此时绝不能擅自改成 application/json）。 */
function isJsonStringBody(body) {
  return typeof body === "string" && body.length > 0
}

/**
 * 造 loader 钩子。
 *
 * # 返回形状（magpie 契约，照 magpie-loomy）
 *
 *	loader(getAuth) => { baseURL, apiKey, headers, fetch }
 *
 * @param {{modelBaseUrl?: string, log?: any, fetchImpl?: typeof fetch,
 *   refresh?: (auth: any) => Promise<any>, bodyMode?: string, userAgent?: string}} [opts]
 */
export function makeLoaderHook(opts = {}) {
  const modelBaseUrl = String(opts.modelBaseUrl ?? "").trim().replace(/\/+$/, "") || MODEL_BASE_URL
  const doFetch = opts.fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const refresh = typeof opts.refresh === "function" ? opts.refresh : null
  const bodyMode = String(opts.bodyMode ?? "").trim() || DEFAULT_BODY_MODE
  const userAgent = String(opts.userAgent ?? "").trim() || clientUserAgent()

  /**
   * 把请求体字符串补成客户端形态（仅用于 `/chat/completions`）。
   *
   * @param {string} raw
   * @returns {string}
   */
  function shapeBodyString(raw) {
    /** @type {any} */
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return raw
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw
    try {
      return JSON.stringify(shapeBody(parsed))
    } catch {
      return raw
    }
  }

  return async function loader(getAuth) {
    const initialAuth = await getAuth()
    if (!initialAuth?.access && !initialAuth?.llmToken) {
      return {}
    }

    const initialLlmToken = String(initialAuth?.llmToken ?? initialAuth?.access ?? "").trim()

    /** 真正发请求的那一层：覆盖对话、生图、视频、音频、向量、Messages、Responses 全部模型平面端点。 */
    async function fetch(input, init = {}) {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : typeof input?.url === "string"
              ? input.url
              : String(input)

      const matched = matchModelPlanePath(rawUrl)

      /** @type {RequestInit} */
      const next = { ...init }
      const headers = new Headers(
        init.headers ?? (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined),
      )

      let target = rawUrl
      let latestAuth = initialAuth

      if (matched) {
        try {
          const fresh = await getAuth()
          if (fresh && (fresh.llmToken || fresh.access)) latestAuth = fresh
        } catch {
          /* 读取失败就沿用初始 auth */
        }
        const activeLlmToken = String(latestAuth?.llmToken ?? latestAuth?.access ?? initialLlmToken).trim()

        // ① 改写 URL 到模型平面（保留路径与 query）
        target = `${joinUrl(modelBaseUrl, matched.kind === "chat" ? CHAT_PATH : matched.path)}${matched.search}`

        // ② 鉴权：只发 llmToken（平台 token 在这里绝不出现）
        headers.set("Authorization", `Bearer ${activeLlmToken}`)

        // ③ Content-Type：仅对字符串 body 且未设置时兜底 application/json，绝不破坏 multipart/form-data（如 /images/edits）
        const method = String(
          next.method ?? (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET"),
        ).toUpperCase()
        if (method !== "GET" && method !== "HEAD" && !headers.has("Content-Type") && isJsonStringBody(next.body)) {
          headers.set("Content-Type", "application/json")
        }

        for (const [k, v] of Object.entries(ENV_HEADERS)) {
          if (!headers.has(k)) headers.set(k, v)
        }
        if (!headers.has("User-Agent")) headers.set("User-Agent", userAgent)

        // ④ 仅 `/chat/completions` 在 client-shape 模式下补形态字段
        if (matched.kind === "chat" && bodyMode !== "passthrough" && isJsonStringBody(next.body)) {
          next.body = shapeBodyString(next.body)
        }
      }
      next.headers = headers

      const resp = await doFetch(target, next)

      // 旁路续期：在任意模型平面请求后检查平台 token（不阻塞、不失败）
      if (refresh && matched) {
        void Promise.resolve(refresh(latestAuth)).catch(() => {})
      }

      return resp
    }

    return {
      baseURL: modelBaseUrl,
      apiKey: initialLlmToken,
      headers: { ...ENV_HEADERS },
      fetch,
    }
  }
}

export { isChatUrl, joinUrl }
