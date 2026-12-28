// tests/helpers.mjs —— 测试共用的小工具：本地端口绑定 + 临时目录清理。

import { rmSync } from "node:fs"

/**
 * 绑定一个 fetch 能连的本地端口。
 *
 * `listen(0)` 从系统动态端口段取口；Windows 上该段常是 1024–15000，会落到
 * fetch 规范的禁用端口（6000 / 6665-6669 / 10080 等）上，fetch 直接报 bad port。
 * 改成在 20000–49999 里随机取口（均 > 10080），撞上占用就换一个。
 */
export async function listenFetchable(server) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = 20000 + Math.floor(Math.random() * 30000)
    try {
      await new Promise((done, fail) => {
        server.once("error", fail)
        server.listen(port, "127.0.0.1", () => {
          server.off("error", fail)
          done()
        })
      })
      return port
    } catch {
      // 端口被占用，换一个再试
    }
  }
  throw new Error("listenFetchable: 找不到可用端口")
}

/** 注册临时目录清理；Windows 上偶发清理竞态（ENOTEMPTY / EBUSY）时重试。 */
export function removeTestDir(t, dir) {
  t.after(async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true })
        return
      } catch (e) {
        const retriable = e?.code === "ENOTEMPTY" || e?.code === "EBUSY" || e?.code === "EPERM"
        if (!retriable || attempt === 9) throw e
        await new Promise((done) => setTimeout(done, 50))
      }
    }
  })
}
