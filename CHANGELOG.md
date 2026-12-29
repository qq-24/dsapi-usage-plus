# Changelog

## 2.0.3（2026-12-29，维护续作）

- **修复**：`normalizeNewAmount` / `normalizeNewCost` 合并 `function_series` 统计流——函数桶按 `REQUEST ?? FUNCTION_CALL` 计入请求次数（token 记 0），名字取 `model || unit || name || "function"`；cost 的函数费用计入总额与每日明细。纯内置函数调用（web_search / tool-fetch 等）时段不再全零。
- **修复**：`fetchJson` 补内层 `data.biz_code` 校验（白名单 `0/"0"/200/"200"/true`），业务失败（如 `biz_code:1 INVALID_PARAM` + `biz_data:null`）抛错并触发旧接口回退，不再静默全零。
- 移除指向原作者 Greasy Fork #578066 的旧 `@downloadURL`，避免自动更新被旧版本覆盖；新增 `@supportURL` 指向本仓库。
- 验证：`node --check` 语法通过；功能测试 4 场景全过（纯函数用量 / 模型+函数混合 / cost 含函数费用 / 旧接口结构回归）。

## 1.x（上游原作者 miaoa88，至 1.11.2）

见原 [Greasy Fork #578066](https://www.greasyfork.org/zh-CN/scripts/578066) 页 changelog（含 1.9.0 切换 `/api/v0/usage/by_api_key/*` 接口等）。