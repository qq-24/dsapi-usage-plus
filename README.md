# DeepSeek Usage+（维护续作）

DeepSeek 官方 API 用量页增强仪表盘（Tampermonkey 用户脚本）。本仓库是**社区维护续作**：原作者 miaoa88 的仓库（github.com/MiaoA88/dsapi）截至 2026-12-29 已不可公开访问（GitHub API 404），Greasy Fork 列表（[#578066](https://www.greasyfork.org/zh-CN/scripts/578066)）停留在 1.11.2（2026-08-10），上游对后续接口变更没有响应渠道；本仓库在 MIT 许可下接手维护，并完整保留原作者署名。

- 原脚本 / 原作者：[Greasy Fork #578066](https://www.greasyfork.org/zh-CN/scripts/578066)（作者 Pppppp8 / GitHub MiaoA88）
- 许可：MIT（见 [LICENSE](LICENSE)）

## 为什么会在 2026-12 坏掉

2026-10 起 DeepSeek 用量接口响应新增 `functions` / `function_series`（网页搜索、tool-fetch 等内置函数计费），官方前端把 `series`（模型 token 流）与 `function_series`（函数调用流）**无条件合并统计**。旧脚本只读 `series` → 纯函数调用时段（没有模型调用）面板全零；且 `fetchJson` 只校验外层 `code`、不查内层 `data.biz_code`，业务失败被静默当成「成功但没数据」。

**v2.0.3 修复以上两处。** 根因、接口契约与复诊步骤见 [docs/排查记录-2026-12.md](docs/排查记录-2026-12.md)。

## 安装

1. 安装 Tampermonkey；
2. 安装 [deepseek-usage-plus.user.js](deepseek-usage-plus.user.js)（GitHub raw 直装）；Greasy Fork 新列表：*发布后补充链接*；
3. 登录 https://platform.deepseek.com/usage 。

## 内容物

| 文件 | 说明 |
| --- | --- |
| `deepseek-usage-plus.user.js` | 修复版脚本（v2.0.3） |
| `docs/排查记录-2026-12.md` | 根因、接口契约、时间线、证据来源、下次复诊步骤 |
| `docs/diagnostics.js` | 浏览器 Console 诊断片段（登录用量页后粘贴运行） |
| `docs/发布清单.md` | 发布步骤与 GF 反馈区留言草稿 |
| `CHANGELOG.md` | 版本历史 |

## 维护说明

- 下次再坏：先跑 `docs/diagnostics.js` 的片段，对照排查记录里的接口契约找新增/变更字段；修复点通常在 `normalizeNewAmount` / `normalizeNewCost`；
- 已知外观问题（未修）：面板时间轴用 UTC 天边界，官方页按 GMT+8 显示，日边界有 8 小时偏移；
- 脚本只用用户自己的平台登录态调 `platform.deepseek.com`，不上传任何数据到第三方。