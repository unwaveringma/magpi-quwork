# magpi-quwork

把 **QuWork（qurvis）** 的模型额度接成 magpie 的可路由供应商。

- 一个 `llm_token` 就能调用模型。
- 平台 `token` 只影响积分显示与自动续期。

> 维护者请先读 [AGENTS.md](./AGENTS.md)，尤其是「不要重启 magpie」那一条。

---

## 安装

把下面这段直接发给你的 Agent，即可一键配置到 magpie：

```text
请把 https://github.com/unwaveringma/magpi-quwork 安装并配置到我的 magpie。先确认 magpie 命令可用，再执行 magpie plugin add unwaveringma/magpi-quwork；安装后确认 quwork 供应商和 QuWork 面板已出现，并引导我登录。不要重启 magpie，也不要读取或输出我的 token。
```

手动安装：

```bash
# 从 GitHub 安装
magpie plugin add unwaveringma/magpi-quwork

# 本地开发（在仓库根目录执行）
magpie plugin add .
```

装完后在「插件 → 已安装」里能看到两张卡：`quwork`（供应商）与「QuWork 面板」（管理面板）。

## 1. 功能一览

| 钩子 | 作用 |
|---|---|
| `config` | 把供应商的 `baseURL` 指向模型接口 `https://llm.quwork.cn/v1` |
| `auth.loader` | 请求代理：改写到模型接口、换成 `Bearer <llmToken>`，并按需补全请求体（见 §3） |
| `auth.usage` | 额度卡片：有平台 `token` 时读 `/api/user/self` 的积分；只有 `llmToken` 时只给说明，不伪造额度 |
| `auth.methods` | 登录方式（数组，共 5 种，见 §8） |
| `provider.models` | 读取 `GET /v1/models`；失败时回落到内置的 10 个模型 |
| `auth.checkin` | 每日签到：查状态 + 领取奖励 |
| `auth.import` | 供应商页的「从文件导入账号」（见 §4.1） |
| `auth.icon` | 内置图标（data URI，不请求外网） |
| `QuWorkPage` | 本地面板服务：账号 / 邀请 / 权益 / 设置（见 §10） |

积分额度取自 `points_entitlement.total_points`（如 `"1099.60"`）；`amount`、`quota` 在该接口里恒为 0。
卡片主额度只发 `balance`（数字），不发 `used` / `limit`。
另外还有 `permanent_points`、`limited_points`、`active_subscription` 三条补充说明窗
（`额度 · 永久积分` / `额度 · 受限积分` / `说明 · 订阅 <套餐名>`）。

## 2. 两个接口地址

```
模型接口  https://llm.quwork.cn/v1     /v1/chat/completions、/v1/models（Bearer llmToken）
平台接口  https://llm.rrzu.com         /api/user/self、/api/user/refresh（Bearer token）
```

两者用途不同，不要混用。协议细节见 `docs/UPSTREAM.md`。

## 3. 请求格式

**请求头**（调用方已设置的不覆盖）：

```
Authorization: Bearer <llmToken>
X-QurWork-Env: prod            # dev 环境时为 dev
X-QurWork-Version: 1.7.5
User-Agent: pi/1.5.0 (win32; node/v<运行时版本>; x64)
Accept: application/json
```

不发送 `traceparent`、`x-request-id`、`session_id` 这类请求头。

**请求体**（`bodyMode: "client-shape"`，默认）：

| 字段 | 处理 |
|---|---|
| `stream` | 强制为 `true` |
| `stream_options` | 未指定时补 `{ include_usage: true }` |
| `thinking` | 仅 deepseek 系（`deepseek-flash` / `deepseek-v4-pro`）：未指定时注入 `{type:"enabled"}`；`reasoning_effort:"off"` 时为 `{type:"disabled"}`；已指定则不覆盖 |
| `reasoning_effort` | 仅 deepseek 系：未指定时补 `"high"` |
| `messages` / `tools` / `tool_choice` / `max_tokens` | 原样发送 |

`bodyMode: "passthrough"`：请求体逐字节原样发送，什么也不补。

## 4. 凭据

保存在 `<magpie 配置目录>/plugin-auth.json`：

```jsonc
{
  "quwork": {
    "type": "oauth",
    "access": "llm_token_xxx",   // = llmToken（magpie 只读 access）
    "llmToken": "llm_token_xxx", // 模型 token：调用模型
    "token": "platform_xxx",     // 可选：平台 token，用于积分与续期
    "expire": 1800000000,        // 可选：平台 token 过期时间（秒）；缺失按 2 小时
    "uid": "u-1",                // 可选
    "phone": "138****0000"       // 可选
  },
  "quwork#1": { "...": "第二个账号依次用 quwork#1、quwork#2 ……" }
}
```

- 重复导入同一个 `llmToken`（或同一个 `uid`）不会产生重复条目。
- `access` 恒等于 `llmToken`；续期只更新 `token` / `expire`，不改 `llmToken`。

### 4.1 从文件导入

供应商编辑页的「从文件导入账号…」由 magpie 提供入口，插件提供 `auth.import` 与 `auth.importFrom`。
`llmToken` 按 `llmToken` → `llm_token` → `access` 的顺序识别。支持的形式：

```jsonc
// 单条
{ "llmToken": "sk-...", "token": "eyJ...", "phone": "150****0000", "uid": "6415", "expire": 1797702136 }
// magpie 账号卡片格式
{ "access": "sk-...", "refresh": "eyJ...", "accountId": "150****0000", "expires": 1797702136000 }
// 带 platform 标记
{ "platform": "quwork", "llmToken": "sk-..." }
```

外层可以是单条对象、数组、`{provider, version: 1, accounts: [...]}`，或每行一条的 NDJSON
（空行与 `#` / `//` 注释行会跳过；坏行只影响该行）。

- `expire` 为秒（自动 ×1000）；`expires` 为毫秒。
- 单次最多 100 条，超出时会明确提示还剩几条。
- 已存在于 `plugin-auth.json` 的 `quwork*`，或本批次内重复的 `llmToken`，该条会失败。
- 错误信息带位置：`文件 N 第 M 条：<原因>`。

## 5. 模型

默认 10 个模型：

`kimi-k2.7-code`、`glm-5.2`、`qwen3.7-plus`、`MiniMax-M2.5`、`kimi-k2.6`、
`glm-5.3-flash`、`deepseek-flash`、`deepseek-v4-pro`、`qwen3.8-max`、`qwen3.8-flash`

默认模型：`deepseek-flash`。

### 5.1 模型能力

能力（是否支持图片、工具调用）只来自上游，不按模型名猜测：

| 来源 | 字段 |
|---|---|
| 客户端内置模型表（`DEFAULT_MODELS`） | `supportsImage`（冷启动 / 离线时使用） |
| 实时 `GET /v1/models` | `capabilities` / `vision` / `supportsImage`（有则以它为准） |

映射（`src/hooks/models.mjs` 的 `mapUpstreamCapabilities`）：

| 上游 | magpie |
|---|---|
| `supportsImage` / `vision` / `input_modalities` 含 `image` | `capabilities.input.image`、`modalities.input`、`attachment`、`supportsImage` |
| `input_modalities` / `output_modalities` | `capabilities.input/output.*` 与 `modalities.*` |
| `function_calling` | `capabilities.toolcall` |

上游未给能力字段时回落到 `["text"]`。

### 5.2 缓存

| 钩子 | 行为 |
|---|---|
| `provider.models` | 只读缓存：命中不发请求；未命中时整个 provider 只请求一次 `/v1/models`，成功才写入；失败回落内置模型表且不写缓存 |
| `auth.usage` | 每次都实时读 `/api/user/self`，不读缓存 |

缓存文件位于 magpie 配置目录（`input.directory`）：

```text
quwork-models-cache.json   { [baseUrl]: { at, list } }     # 模型目录
```

面板「刷新选中 / 刷新全部」会顺手写 `quwork-usage-cache.json`，只是副产品（不增加请求），钩子不读它。

模型目录只在手动刷新时更新：

- 面板「刷新模型目录」→ `/api/models/refresh`：请求一次 `/v1/models` 并写缓存。
- 打开面板不会请求上游；「打开页面时自动刷新一次」默认关闭，打开时也只请求一次，没有轮询。

## 6. 续期

- `expire` 缺失时按 2 小时计算。
- 有效期过半才续期（剩余 ≤ 总时长 × 0.5）；否则不请求。签发时间优先取 JWT 的 `iat`。
- 60 秒内同一账号只续期一次。
- 续期失败只记 `log.warn`，不写盘，也不影响对话请求。

## 7. 已知限制

| 项 | 状态 |
|---|---|
| `refresh` 后旧 token 是否作废 | 未验证 |
| `llm_token` 能否调用平台接口 | 推测不能（两者用途分离）；只有 `llmToken` 时额度显示「额度未知」 |
| 注册流程 | 发码有频率限制，本插件不自动化注册 |

## 8. 登录

```bash
magpie plugin login quwork        # 选择登录方式
```

| # | 方式 | 说明 |
|---|---|---|
| ① | 手机号 + 短信验证码 | 登录即注册。发码为 `form-urlencoded`，不需要滑块；有频率限制 |
| ② | 打开浏览器登录（自动抓取） | 打开 quwork.cn，轮询本机登录状态，最多 3 分钟；默认每 3 秒一次（选项「登录轮询加快」可改为 1 秒）。判断「登录成功」看四个信号：token 变化、会话更新时间变化、文件修改时间变化、首次出现平台 token |
| ③ | 粘贴 `llm_token` | 只用模型 token |
| ④ | 粘贴 `llm_token` + 平台 `token` | 同时启用积分与续期 |
| ⑤ | 从文件导入 | 登录弹窗内粘贴 JSON / NDJSON，一次导入多个账号 |

本机凭据读取顺序：浏览器 profile → 客户端 sqlite → `.credentials.yaml` → 客户端 leveldb。
浏览器候选：Chrome / Edge / Brave（`User Data\{Default, Profile N}`）、Opera；
多个 profile 命中时优先 host 含 `quwork` / `rrzu` 的，其次取最近写入的。

登录成功后 magpie 保存：`access = llm_token`、`refresh = 平台 token`、`expires`（毫秒）。

**请求头规则**

| 接口 | `X-QurWork-Env` / `X-QurWork-Version` |
|---|---|
| 发码 / 登录、`/api/user/self` | 不带（带上会被阿里云验证码拦截） |
| 已登录后的平台接口（邀请 / 签到 / 权益 / 微信绑定） | 必须带（`prod` + `1.7.5`；不带会误报客户端版本过低） |
| 模型接口（chat / models） | 必须带 |

**接口**

- 发码：`POST https://llm.rrzu.com/api/sendVerifyCode`，`content-type: application/x-www-form-urlencoded`，body `phone=…&type=login`
- 登录：`POST https://llm.rrzu.com/api/user/client/login`，JSON `{phone, verification_code, platform:"qurvis", device_identifier, device_uuid:""}`
- `device_identifier` = `sha256("quwork-sha256-v1:" + MachineGuid|SMBIOS-UUID)`（全 0 / 全 F 来源跳过）

验证模型可用：

```bash
curl https://llm.quwork.cn/v1/chat/completions \
  -H "Authorization: Bearer <llm_token>" -H "Content-Type: application/json" \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"ping"}]}'
```

## 9. 旧账号迁移

早期版本写出的条目可能是这样：

```jsonc
"quwork#pjcsg3": {
  "type": "oauth",
  "accountId": "",
  "access": "sk-…",
  "metadata": { "uid": "", "phone": "", "token": "" }
}
```

现在登录会正确写入 `accountId` / `metadata` / `expires`，但旧条目不会自动修复。两种处理方式：

**A. 删除后重新登录**

在 magpie 里删除该账号，再执行 `magpie plugin login quwork`。

**B. 手工修改 `plugin-auth.json`**

```jsonc
"quwork#pjcsg3": {
  "type": "oauth",
  "access": "sk-…",
  "llmToken": "sk-…",
  "accountId": "138****0000",
  "metadata": {
    "nickname": "138****0000",
    "phone": "138****0000"
  }
}
```

- `accountId` 必须是非空字符串。
- `metadata` 里不要留空字符串；全空就删掉整个 `metadata`。
- 有平台 token 才写 `token` 字段，否则会一直显示「额度未知」。

## 10. 面板

装好后 magpie 会显示「QuWork 面板」，也可以本地启动：

```bash
node server.mjs             # 读取 $PAGESVC_PORT，默认 4392
```

| 标签页 | 内容 | 用到的接口 |
|---|---|---|
| 账号 | 账号表（手机号 / 积分 / 到期 / 平台 token / 键）与统计 | `GET /api/accounts`（读缓存）、`POST /api/accounts/refresh` |
| 邀请 | 邀请码、邀请人数、已获积分、绑定邀请码、邀请记录 | `/api/user/invite/summary`、`/api/user/activate`、`/api/user/invite/records` |
| 权益 | 签到状态与操作、月月送、兑换 | `daily-reward/status`、`daily-reward/claim`、`benefit/monthly-gifts`、`benefit/redeem` |
| 设置 | 端口、自动刷新、账号刷新并发、记录页数、上游地址、设置文件路径 | 读写 `quwork-panel-settings.json` |

**缓存与刷新**

| 文件 | 用途 |
|---|---|
| `quwork-accounts-cache.json` | 账号积分缓存（`GET /api/accounts` 只读它） |
| `quwork-invite-cache.json` | 邀请码缓存（无缓存时 `cached:false`） |
| `quwork-panel-settings.json` | 面板设置（白名单字段） |

- 打开页面不会请求上游：只调用 `GET /api/accounts`、`GET /api/invite/summary`、`GET /api/settings`。
- 每个缓存区块显示缓存时间，并带独立的刷新按钮。
- 邀请记录是异步任务：`POST /api/invite/records` 返回 `{jobId}`，用 `GET /api/job?jobId=` 查进度。
- 发码 / 登录与 `/api/user/self` 不带 `x-qurwork-*`，其余已登录平台接口必须带。

**面板打不开时**

| 症状 | 原因 | 处理 |
|---|---|---|
| 表格一直「加载中…」 | 服务端没回 CORS 头，或前端请求地址不对 | 已处理：所有响应带 `Access-Control-Allow-Origin: *`（含 `OPTIONS` 预检与 PNA 头）；前端按 `?port=` → `document.currentScript.src` → 同源 依次推导地址，失败时显示「无法连接面板服务」 |
| 4392 端口被占用 | 端口冲突 | 自动尝试 4392 → 4393 → 4394，并把最终端口写入 `quwork-panel-settings.json` |
| 重启后没有面板 | magpie 不会常驻面板服务 | 需要常驻时设置 `QW_PANEL_AUTOSTART=1`（默认关闭） |

验证 CORS：

```bash
curl -D - -o NUL -H "Origin: null" http://127.0.0.1:4392/api/accounts | grep -i access-control
curl -I http://127.0.0.1:4392/
curl -s http://127.0.0.1:4392/任意路径 | head -c 60
```

## 11. 微信绑定

部分账号需要先绑定微信才能签到或绑定邀请码（接口返回 `wechat_bind_required`）。

流程：

```
① 打开 https://open.weixin.qq.com/connect/qrconnect?appid=wxac3315fe86ebb901
       &redirect_uri=https://llm.rrzu.com/oauth/wechat&response_type=code&scope=snsapi_login&state=<32位十六进制>
② 扫码后浏览器跳到 https://llm.rrzu.com/oauth/wechat?code=…&state=…
③ GET /api/oauth/wechat?code=&platform=qurvis&state=  → wechat_token（10 分钟有效，用后即焚）
④ POST /api/user/wechat/bind  { wechat_token }         Bearer <平台token>
```

面板操作（账号表 → 状态「需绑微信」→「绑定微信」）：

1. 点「打开微信扫码」，浏览器打开授权页。
2. 扫码后把地址栏完整地址粘贴到「粘贴回调地址」。
3. 点「完成绑定」。

注意：

- `redirect_uri` 必须是已备案域名，不能指向 `127.0.0.1`，所以需要手动粘贴回调地址。
- `state` 只在内存中保存 10 分钟，用后即焚。
- 兑换接口的 `order_id` 是 int64：空值、0、字符串都会被拒绝，界面已限制为纯数字。
- 绑定自己的邀请码会返回「不能使用自己的邀请码」，属于正常提示。

## 12. 开发

```bash
cd magpi-quwork
node --test            # 当前 247 项测试
node -e "import('./index.mjs').then(m=>console.log(Object.keys(m)))"
# → [ 'AUTH_OPTIONS', 'QuWorkAuthPlugin', 'QuWorkPage', '_internal', 'makeCheckinHook' ]
```

`node --test tests` 在 Node 24 下会把目录当入口模块报错，请用 `node --test` 或 `node --test "tests/*.test.mjs"`。

### 目录

```
index.mjs                  插件入口（组装 config / auth / provider 钩子）
server.mjs                 面板 HTTP 服务
src/constants.mjs          接口地址、模型表、TTL、请求头常量
src/hooks/loader.mjs       请求代理
src/hooks/models.mjs       模型目录与能力映射
src/hooks/usage.mjs        额度卡片
src/body-shape.mjs         请求体补全
src/auth-store.mjs         plugin-auth.json 读写
src/identity.mjs           账号标识
src/login.mjs              手机号 + 短信登录
src/browser-login.mjs      读取本机客户端凭据
src/browser-profile.mjs    读取浏览器凭据
src/launch-client.mjs      打开 QuWork 客户端
src/importer.mjs           导入解析
src/paste-import.mjs       登录弹窗粘贴导入
src/invite.mjs             邀请码 / 签到 / 权益
src/wechat.mjs             微信绑定
src/cache.mjs              磁盘缓存读写
src/refresh.mjs            自动续期
src/token-life.mjs         续期时间判断
src/open-url.mjs           打开系统浏览器
page/                      面板页面（HTML / JS / CSS）
tests/*.test.mjs           247 项测试
```

## 13. 参考

- `docs/UPSTREAM.md`：上游接口实测记录（端点、错误格式、未验证项）
- `docs/CLIENT-REVERSE.md`：QuWork 桌面客户端行为整理（请求头、请求体、token 生命周期）
