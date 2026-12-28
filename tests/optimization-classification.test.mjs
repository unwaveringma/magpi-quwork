// optimization-classification.test.mjs
// 覆盖 QuWork 本地优化版的核心修复：
//   1) 全部 67 个真实上游模型的严格分类（生图/视频/TTS/向量绝不混入对话模型）
//   2) 上游 ability_tags（含 "视觉"）保留与旧缓存无 tag 时的 ID 兜底分类
//   3) KNOWN_MODEL_META（CDN v13）规格补全（1M context / maxTokens / variants / also）
//   4) ctx.refresh / ctx.local 行为
//   5) config 钩子写入 api & npm
//   6) loader 全模型平面路由（/images/generations、/images/edits multipart、/videos、/embeddings、/messages）
//   7) refresh 兼容 auth.refresh + auth.expires 并同步写回 refresh/expires/metadata.token
//   8) 面板 server 的并发容错刷新、wechatRequired/models 透出、多号目录刷新回退

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { QuWorkAuthPlugin } from "../index.mjs"
import { makeModelsHook, classifyModelKind, mapUpstreamCapabilities } from "../src/hooks/models.mjs"
import { makeLoaderHook, matchModelPlanePath } from "../src/hooks/loader.mjs"
import { makeRefresher } from "../src/refresh.mjs"
import { readAll, upsertAccount } from "../src/auth-store.mjs"
import { MODEL_BASE_URL } from "../src/constants.mjs"
import { MODELS_CACHE_FILE, cacheFilePath } from "../src/cache.mjs"
import { createPageServer } from "../server.mjs"

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "quwork-opt-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// 真实 `GET https://llm.quwork.cn/v1/models` 67 个模型全集样本（含空 tag 与误标 tag）
const LIVE_67 = [
  { id: "Doubao-Seed-2.0-Code", ability_tags: [] },
  { id: "Doubao-Seed-2.0-pro", ability_tags: [] },
  { id: "Doubao-Seedream-5.0", ability_tags: ["image"] },
  { id: "Doubao-Seedream-5.0-lite", ability_tags: ["image"] },
  { id: "Doubao-Seedream-5.0-pro", ability_tags: ["image"] },
  { id: "MiniMax-H3", ability_tags: ["video"] },
  { id: "MiniMax-M2.5", ability_tags: [] },
  { id: "MiniMax-M4", ability_tags: [] },
  { id: "deepseek-flash", ability_tags: ["text", "视觉"] },
  { id: "deepseek-v4-flash", ability_tags: ["text"] },
  { id: "deepseek-v4-pro", ability_tags: ["text"] },
  { id: "doubao-seedance-2-0-260128", ability_tags: ["audio", "video"] },
  { id: "doubao-seedance-2-0-fast-260128", ability_tags: ["audio", "video"] },
  { id: "doubao-seedance-2-0-mini-260615", ability_tags: ["video", "audio"] },
  { id: "doubao-seedance-2-5-260628", ability_tags: ["video", "audio"] },
  { id: "doubao-seedance-2-5-flash-261115", ability_tags: [] },
  { id: "doubao-seedance-2-6-261215", ability_tags: [] },
  { id: "doubao-seedance-2-6-flash-261215", ability_tags: [] },
  { id: "doubao-seedream-5-0-flash", ability_tags: [] },
  { id: "doubao-seedream-5-0-pro-260628", ability_tags: ["image", "text"] },
  { id: "glm-4.7", ability_tags: [] },
  { id: "glm-5", ability_tags: ["text"] },
  { id: "glm-5.1", ability_tags: ["text"] },
  { id: "glm-5.2", ability_tags: ["text"] },
  { id: "glm-5.3", ability_tags: ["text", "视觉"] },
  { id: "glm-5.3-flash", ability_tags: ["text", "视觉"] },
  { id: "glm-5.4", ability_tags: ["text"] },
  { id: "gpt-image-2", ability_tags: ["image"] },
  { id: "gpt-image-2.5", ability_tags: ["image"] },
  { id: "gpt-image-2.5-flare", ability_tags: ["image"] },
  { id: "gpt-image-2.5-sunburst", ability_tags: ["image"] },
  { id: "gpt-image-2.6-flare", ability_tags: [] },
  { id: "gpt-image-2.6-sunburst", ability_tags: [] },
  { id: "gpt-image-2.6-sunburst-2k", ability_tags: [] },
  { id: "gpt-image-2.6-sunburst-4k", ability_tags: [] },
  { id: "happyhorse-1.0-i2v", ability_tags: ["video", "audio"] },
  { id: "happyhorse-1.0-t2v", ability_tags: ["video", "audio"] },
  { id: "happyhorse-1.1-i2v", ability_tags: ["video", "audio"] },
  { id: "happyhorse-1.1-t2v", ability_tags: ["video", "audio"] },
  { id: "happywan", ability_tags: [] },
  { id: "kimi-k2.5", ability_tags: ["text", "视觉"] },
  { id: "kimi-k2.6", ability_tags: ["text", "视觉"] },
  { id: "kimi-k2.7-code", ability_tags: ["text"] },
  { id: "kimi-k3", ability_tags: ["text", "视觉"], supported_endpoint_types: ["anthropic", "openai"] },
  { id: "mimo-v2.5-tts", ability_tags: [] },
  { id: "mimo-v2.5-tts-voiceclone", ability_tags: [] },
  { id: "mimo-v2.5-tts-voicedesign", ability_tags: [] },
  { id: "qwen-image-2.0", ability_tags: [] },
  { id: "qwen-image-2.0-pro", ability_tags: [] },
  { id: "qwen-image-3.0", ability_tags: [] },
  { id: "qwen3-vl-flash", ability_tags: ["text", "视觉"] },
  { id: "qwen3.5-flash", ability_tags: ["text"] },
  { id: "qwen3.5-plus", ability_tags: ["text"] },
  { id: "qwen3.6-flash", ability_tags: ["text"] },
  { id: "qwen3.6-plus", ability_tags: ["text"] },
  { id: "qwen3.7-flash", ability_tags: ["text", "视觉"] },
  { id: "qwen3.7-max", ability_tags: ["text", "视觉"] },
  { id: "qwen3.7-plus", ability_tags: ["text", "视觉"] },
  { id: "qwen3.8-flash", ability_tags: ["text", "视觉"] },
  { id: "qwen3.8-max", ability_tags: ["text", "视觉"] },
  { id: "qwen4-35b-a3b", ability_tags: [] },
  { id: "qwen4-max", ability_tags: [] },
  { id: "text-embedding-v4", ability_tags: [] },
  { id: "viduq3-ad_reference2video", ability_tags: [] },
  { id: "wan2.7-image", ability_tags: ["image"] },
  { id: "wan2.7-image-pro", ability_tags: ["image"] },
  { id: "wan3.0-video", ability_tags: ["video", "audio"] },
]

const EXPECTED_IMAGE = [
  "Doubao-Seedream-5.0",
  "Doubao-Seedream-5.0-lite",
  "Doubao-Seedream-5.0-pro",
  "doubao-seedream-5-0-flash",
  "doubao-seedream-5-0-pro-260628",
  "gpt-image-2",
  "gpt-image-2.5",
  "gpt-image-2.5-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.6-flare",
  "gpt-image-2.6-sunburst",
  "gpt-image-2.6-sunburst-2k",
  "gpt-image-2.6-sunburst-4k",
  "qwen-image-2.0",
  "qwen-image-2.0-pro",
  "qwen-image-3.0",
  "wan2.7-image",
  "wan2.7-image-pro",
]

const EXPECTED_VIDEO = [
  "MiniMax-H3",
  "doubao-seedance-2-0-260128",
  "doubao-seedance-2-0-fast-260128",
  "doubao-seedance-2-0-mini-260615",
  "doubao-seedance-2-5-260628",
  "doubao-seedance-2-5-flash-261115",
  "doubao-seedance-2-6-261215",
  "doubao-seedance-2-6-flash-261215",
  "happyhorse-1.0-i2v",
  "happyhorse-1.0-t2v",
  "happyhorse-1.1-i2v",
  "happyhorse-1.1-t2v",
  "happywan",
  "viduq3-ad_reference2video",
  "wan3.0-video",
]

const EXPECTED_AUDIO = ["mimo-v2.5-tts", "mimo-v2.5-tts-voiceclone", "mimo-v2.5-tts-voicedesign"]
const EXPECTED_EMBEDDING = ["text-embedding-v4"]

test("全部 67 个实时模型精确分类：生图/视频/音频/向量绝不落入对话模型", async (t) => {
  const dir = tempDir(t)
  const models = makeModelsHook({
    configDir: dir,
    log: { warn() {} },
    fetchImpl: async () => Response.json({ object: "list", data: LIVE_67 }),
  })

  const out = await models({}, { auth: { llmToken: "sk-test" } })
  assert.equal(Object.keys(out).length, 67)

  const byOut = { image: [], video: [], audio: [], embedding: [], text: [] }
  for (const [id, m] of Object.entries(out)) {
    const o = m.capabilities.output
    if (o.image && !o.text) byOut.image.push(id)
    else if (o.video && !o.text) byOut.video.push(id)
    else if (o.audio && !o.text) byOut.audio.push(id)
    else if (!o.text && !o.image && !o.video && !o.audio && !o.pdf) byOut.embedding.push(id)
    else if (o.text) byOut.text.push(id)
  }

  assert.deepEqual(byOut.image.sort(), [...EXPECTED_IMAGE].sort())
  assert.deepEqual(byOut.video.sort(), [...EXPECTED_VIDEO].sort())
  assert.deepEqual(byOut.audio.sort(), [...EXPECTED_AUDIO].sort())
  assert.deepEqual(byOut.embedding.sort(), [...EXPECTED_EMBEDDING].sort())
  assert.equal(byOut.text.length, 30)

  // 所有非对话模型必须 reasoning=false, toolcall=false, output.text=false
  for (const id of [...EXPECTED_IMAGE, ...EXPECTED_VIDEO, ...EXPECTED_AUDIO, ...EXPECTED_EMBEDDING]) {
    assert.equal(out[id].capabilities.output.text, false, `${id} 不应输出 text`)
    assert.equal(out[id].capabilities.reasoning, false, `${id} 不应标 reasoning:true`)
    assert.equal(out[id].capabilities.toolcall, false, `${id} 不应标 toolcall:true`)
  }

  // 识图模型能力恢复（来自 ability_tags "视觉" 与 CDN v13 已知配置）
  for (const vl of ["deepseek-flash", "glm-5.3", "glm-5.3-flash", "glm-5.4", "MiniMax-M4", "kimi-k2.5", "kimi-k2.6", "kimi-k3", "qwen3-vl-flash", "qwen3.7-plus", "qwen3.8-flash", "qwen3.8-max"]) {
    assert.equal(out[vl].capabilities.input.image, true, `${vl} 应支持识图`)
    assert.ok(out[vl].modalities.input.includes("image"))
  }

  // CDN v13 规格补全（1M context / maxTokens / variants / also / api.url）
  assert.equal(out["deepseek-flash"].api.url, MODEL_BASE_URL)
  assert.equal(out["deepseek-flash"].api.npm, "@ai-sdk/openai-compatible")
  assert.equal(out["gpt-image-2.6-sunburst"].api.url, MODEL_BASE_URL)
  assert.equal(out["deepseek-flash"].limit.context, 1_000_000)
  assert.equal(out["deepseek-flash"].limit.output, 384_000)
  assert.deepEqual(Object.keys(out["deepseek-flash"].variants).sort(), ["high", "low", "max", "off"])
  assert.equal(out["glm-5.4"].limit.context, 1_000_000)
  assert.equal(out["MiniMax-M4"].limit.output, 32_768)
  assert.deepEqual(out["kimi-k3"].also, ["@ai-sdk/anthropic"])

  // 缓存文件应保存 ability_tags，供下次离线读取
  const cached = JSON.parse(readFileSync(cacheFilePath(dir, MODELS_CACHE_FILE), "utf8"))
  const cachedFlash = cached[MODEL_BASE_URL].list.find((x) => x.id === "deepseek-flash")
  assert.deepEqual(cachedFlash.ability_tags, ["text", "视觉"])
})

test("旧缓存（无 ability_tags）下仍能把 gpt-image / seedream / seedance / tts / embedding 正确归类", async (t) => {
  const dir = tempDir(t)
  writeFileSync(
    cacheFilePath(dir, MODELS_CACHE_FILE),
    JSON.stringify({
      [MODEL_BASE_URL]: {
        at: Date.now(),
        list: [
          { id: "gpt-image-2.6-sunburst", name: "gpt-image-2.6-sunburst", contextWindow: 0, maxTokens: 0 },
          { id: "Doubao-Seedream-5.0", name: "Doubao-Seedream-5.0", contextWindow: 0, maxTokens: 0 },
          { id: "doubao-seedance-2-6-261215", name: "doubao-seedance-2-6-261215", contextWindow: 0, maxTokens: 0 },
          { id: "mimo-v2.5-tts-voiceclone", name: "mimo-v2.5-tts-voiceclone", contextWindow: 0, maxTokens: 0 },
          { id: "text-embedding-v4", name: "text-embedding-v4", contextWindow: 0, maxTokens: 0 },
          { id: "qwen3-vl-flash", name: "qwen3-vl-flash", contextWindow: 0, maxTokens: 0 },
        ],
      },
    }),
  )

  const models = makeModelsHook({
    configDir: dir,
    log: { warn() {} },
    fetchImpl: async () => {
      throw new Error("命中缓存不应发请求")
    },
  })
  const out = await models({}, { auth: { llmToken: "sk-test" } })

  assert.deepEqual(out["gpt-image-2.6-sunburst"].modalities.output, ["image"])
  assert.equal(out["gpt-image-2.6-sunburst"].capabilities.output.text, false)
  assert.deepEqual(out["Doubao-Seedream-5.0"].modalities.output, ["image"])
  assert.deepEqual(out["doubao-seedance-2-6-261215"].modalities.output, ["video"])
  assert.deepEqual(out["mimo-v2.5-tts-voiceclone"].modalities.output, ["audio"])
  assert.deepEqual(out["mimo-v2.5-tts-voiceclone"].modalities.input, ["text", "audio"])
  assert.deepEqual(out["text-embedding-v4"].modalities.output, [])
  assert.equal(out["text-embedding-v4"].capabilities.output.text, false)
  assert.equal(out["qwen3-vl-flash"].capabilities.input.image, true)
})

test("未知新模型名若上游带 ability_tags，仍自动归类（不依赖硬编码清单）", () => {
  assert.equal(classifyModelKind({ id: "mystery-gen-x1", ability_tags: ["image"] }), "image")
  assert.equal(classifyModelKind({ id: "mystery-clip-v2", ability_tags: ["video", "audio"] }), "video")
  assert.equal(classifyModelKind({ id: "mystery-voice-1", ability_tags: ["audio"] }), "audio")
  assert.equal(classifyModelKind({ id: "mystery-vec-1", ability_tags: ["embedding"] }), "embedding")
  const caps = mapUpstreamCapabilities({ id: "mystery-chat-1", ability_tags: ["text", "视觉"] })
  assert.equal(caps.output.text, true)
  assert.equal(caps.input.image, true)
})

test("models 钩子：ctx.refresh 绕过缓存强制刷新；ctx.local 无缓存时零网络回落静态表", async (t) => {
  const dir = tempDir(t)
  let calls = 0
  const models = makeModelsHook({
    configDir: dir,
    log: { warn() {} },
    fetchImpl: async () => {
      calls += 1
      return Response.json({ data: [{ id: `live-v${calls}` }] })
    },
  })

  // ctx.local 无缓存 → 零网络，回落静态表（带 fellBack）
  const localOut = await models({}, { auth: { llmToken: "sk-1" }, local: true })
  assert.equal(calls, 0)
  assert.equal(localOut[Symbol.for("magpie.fellBack")], true)

  // 正常未命中 → 拉 1 次并缓存
  const first = await models({}, { auth: { llmToken: "sk-1" } })
  assert.equal(calls, 1)
  assert.ok(first["live-v1"])

  // 命中缓存 → 0 次
  await models({}, { auth: { llmToken: "sk-1" } })
  assert.equal(calls, 1)

  // ctx.refresh === true → 绕过缓存再拉 1 次
  const refreshed = await models({}, { auth: { llmToken: "sk-1" }, refresh: true })
  assert.equal(calls, 2)
  assert.ok(refreshed["live-v2"])
})

test("config 钩子补全 api / npm / id 且 provider.localModels 为 true", async () => {
  const p = await QuWorkAuthPlugin({}, { log: { warn() {} } })
  const cfg = { provider: {} }
  p.config(cfg)
  assert.equal(cfg.provider.quwork.id, "quwork")
  assert.equal(cfg.provider.quwork.api, MODEL_BASE_URL)
  assert.equal(cfg.provider.quwork.baseURL, MODEL_BASE_URL)
  assert.equal(cfg.provider.quwork.npm, "@ai-sdk/openai-compatible")
  assert.equal(p.provider.localModels, true)
})

test("loader：重写生图/编辑/视频/向量/Messages/Responses 且不污染 body 或 multipart 头", async () => {
  /** @type {Array<{url: string, init: any}>} */
  const calls = []
  let activeToken = "sk-first"
  const hook = makeLoaderHook({
    log: { warn() {} },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init })
      return new Response("{}", { status: 200 })
    },
  })
  const loader = await hook(async () => ({ llmToken: activeToken, access: activeToken }))

  // ① /images/generations：不补 stream，重写 URL 与鉴权
  const imgBody = JSON.stringify({ model: "gpt-image-2.6-sunburst", prompt: "a cat" })
  await loader.fetch("https://placeholder.example/v1/images/generations", { method: "POST", body: imgBody })
  assert.equal(calls[0].url, `${MODEL_BASE_URL}/images/generations`)
  assert.equal(calls[0].init.body, imgBody, "生图请求绝不能注入 stream:true")
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), "Bearer sk-first")

  // ② /images/edits（FormData）：绝不强塞 Content-Type: application/json
  const fd = new FormData()
  fd.set("model", "gpt-image-2.6-sunburst")
  fd.set("prompt", "edit")
  await loader.fetch("https://placeholder.example/v1/images/edits", { method: "POST", body: fd })
  assert.equal(calls[1].url, `${MODEL_BASE_URL}/images/edits`)
  assert.equal(new Headers(calls[1].init.headers).get("content-type"), null, "FormData 不应强设 application/json")

  // ③ /videos/{id}/content?download=1：保留子路径与 query，且动态读取最新 token
  activeToken = "sk-rotated"
  await loader.fetch("https://placeholder.example/v1/videos/vid_123/content?download=1", { method: "GET" })
  assert.equal(calls[2].url, `${MODEL_BASE_URL}/videos/vid_123/content?download=1`)
  assert.equal(new Headers(calls[2].init.headers).get("authorization"), "Bearer sk-rotated")

  // ④ /embeddings & /messages & /responses
  await loader.fetch("https://placeholder.example/v1/embeddings", { method: "POST", body: '{"model":"text-embedding-v4","input":"hi"}' })
  await loader.fetch("https://placeholder.example/v1/messages", { method: "POST", body: '{"model":"kimi-k3"}' })
  await loader.fetch("https://placeholder.example/v1/responses", { method: "POST", body: '{"model":"deepseek-flash"}' })
  assert.equal(calls[3].url, `${MODEL_BASE_URL}/embeddings`)
  assert.equal(calls[4].url, `${MODEL_BASE_URL}/messages`)
  assert.equal(calls[5].url, `${MODEL_BASE_URL}/responses`)

  // 平台 API 绝不误匹配
  assert.equal(matchModelPlanePath("https://llm.rrzu.com/api/user/self"), null)
  assert.equal(matchModelPlanePath("https://llm.rrzu.com/api/user/models"), null)
})

test("refresh：识别 auth.refresh + auth.expires（毫秒）并同步写回 refresh/expires/metadata.token", async (t) => {
  const dir = tempDir(t)
  upsertAccount(dir, { llmToken: "sk-llm-r", token: "old-pt", expire: 1, phone: "13800001111" })

  const nowMs = 1_700_000_000_000
  const nearMs = nowMs + 10 * 60 * 1000
  const refresh = makeRefresher({
    configDir: dir,
    log: { warn() {} },
    now: () => nowMs,
    fetchImpl: async (_url, init) => {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer old-pt")
      return Response.json({ token: "new-pt", expire: 1_800_000_000 })
    },
  })

  // 只给 magpie OAuth 口径的 refresh + expires（毫秒），没有 token / expire
  const r = await refresh({ access: "sk-llm-r", refresh: "old-pt", expires: nearMs })
  assert.equal(r.refreshed, true)
  assert.equal(r.persisted, true)

  const saved = readAll(dir)["quwork"]
  assert.equal(saved.token, "new-pt")
  assert.equal(saved.refresh, "new-pt")
  assert.equal(saved.expire, 1_800_000_000)
  assert.equal(saved.expires, 1_800_000_000_000)
})

test("panel server：accountsRefresh 失败保留旧积分不计 okCount；accounts 透出 wechatRequired 与 models；modelsRefresh 跨号回退", async (t) => {
  const dir = tempDir(t)
  upsertAccount(dir, { llmToken: "sk-dead", token: "pt-1", phone: "13800000001", uid: "13800000001" })
  upsertAccount(dir, { llmToken: "sk-good", token: "pt-2", phone: "13800000002", uid: "13800000002" })

  // 预置旧缓存与签到缓存（标记需绑微信）
  writeFileSync(
    join(dir, "quwork-accounts-cache.json"),
    JSON.stringify({ updatedAt: 100, accounts: { quwork: { points: "888.00", at: 100 } } }),
  )
  writeFileSync(
    join(dir, "quwork-reward-cache.json"),
    JSON.stringify({ updatedAt: 100, accounts: { quwork: { wechatRequired: true, at: 100 } } }),
  )

  const server = createPageServer({
    configDir: dir,
    platformBaseUrl: "https://llm.rrzu.example",
    modelBaseUrl: "https://llm.quwork.example/v1",
    log: { warn() {} },
    now: () => 1_700_000_000_000,
    fetchImpl: async (url, init) => {
      const auth = new Headers(init?.headers).get("authorization") || ""
      const u = String(url)
      if (u.endsWith("/api/user/self")) {
        if (auth.includes("pt-1")) return new Response('{"success":false,"message":"expired"}', { status: 401 })
        return Response.json({ success: true, data: { points_entitlement: { total_points: "50.00" } } })
      }
      if (u.endsWith("/v1/models")) {
        if (auth.includes("sk-dead")) return new Response("unauth", { status: 401 })
        return Response.json({ data: [{ id: "deepseek-flash" }, { id: "gpt-image-2.6-sunburst" }] })
      }
      return Response.json({ success: true, data: {} })
    },
  })
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  t.after(
    () =>
      new Promise((done) => {
        server.closeAllConnections?.()
        server.close(() => done())
      }),
  )
  const base = `http://127.0.0.1:${server.address().port}`

  // ① 刷新积分：quwork 失败保留 888.00、okCount=1（而非 2）
  const ref = await (await fetch(`${base}/api/accounts/refresh`, { method: "POST", body: "{}" })).json()
  assert.equal(ref.okCount, 1)
  assert.equal(ref.accounts["quwork"].points, "888.00", "失败时必须保留旧积分缓存")
  assert.ok(ref.accounts["quwork"].error)
  assert.equal(ref.accounts["quwork#1"].points, "50.00")

  // ② 刷新模型目录：首个号 401 时自动用第二个号成功
  const mref = await (await fetch(`${base}/api/models/refresh`, { method: "POST", body: "{}" })).json()
  assert.equal(mref.ok, true)
  assert.equal(mref.count, 2)

  // ③ GET /api/accounts：合并 wechatRequired 与 models 数量
  const acc = await (await fetch(`${base}/api/accounts`)).json()
  const first = acc.accounts.find((a) => a.key === "quwork")
  assert.equal(first.wechatRequired, true)
  assert.equal(first.models, 2)

  // ④ /assets/ 路径穿越拒绝
  const trav = await fetch(`${base}/assets/..%2F..%2Fpackage.json`)
  assert.ok(trav.status === 403 || trav.status === 404)
})
