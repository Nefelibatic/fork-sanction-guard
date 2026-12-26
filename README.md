# ForkSanctionGuard

<p align="center">
  <img src="docs/banner.svg" alt="ForkSanctionGuard" width="100%">
</p>

<p align="center">
  <img alt="Manifest V3" src="https://img.shields.io/badge/manifest-v3-4c9aff?style=flat-square">
  <img alt="Chrome / Edge" src="https://img.shields.io/badge/Chrome%20%2F%20Edge-110%2B-1f6feb?style=flat-square">
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-2da44e?style=flat-square">
  <img alt="Version" src="https://img.shields.io/badge/version-1.0.0-8b949e?style=flat-square">
</p>

<p align="center">
  <b>打开你 fork 的 GitHub 仓库 —— 上游正常就一键同步，上游被制裁就保留旧版本。</b><br>
  <sub>Manifest V3 浏览器扩展 · 注入仓库页面板 · 三项判定全部附证据与链接</sub>
</p>

<p align="center">
  <img src="docs/demo.png" alt="面板预览：正常 / 被制裁 / 451 三种状态" width="100%">
</p>

<p align="center"><sub>① 正常 → 一键同步　② 被制裁 → 保留旧版本、禁用同步　③ 上游 404 / 451</sub></p>

---

## 为什么

上游仓库一旦被制裁或废弃，GitHub 的 **Sync fork** 会把你干净的 fork 拉成一堆空壳、残骸或错误页。
ForkSanctionGuard 在仓库页注入一个面板：先判定上游状态，再决定能不能同步。

| 状态 | 含义 | 你会看到什么 | 能同步吗 |
|---|---|---|---|
| 🟢 `正常 · 可同步` | 三项判定全部未命中 | 绿色徽章 + **一键同步 fork** 按钮 | ✅ 可以 |
| 🔴 `被制裁 · 保留旧版本` | 三项判定任一命中 | 红色徽章 + `已禁用同步 · 保留当前旧版本 fork` | ❌ 不发出任何同步请求 |
| 🟡 `无法判定` | 数据不足（限流 / 上游不可达 / 页面改版） | 黄色徽章，无同步按钮 | ❌ 点 ↻ 重试 |

## 判定规则

三项判定 **任一命中** → `被制裁` → 禁用同步。全部未命中 → `正常`。三项都取不到数据 → `无法判定`。

| # | 判定 | 命中条件 | 数据来源 | 证据（面板里可点） |
|---|---|---|---|---|
| 1 | **上游长期无新提交（停更）** | 上游最后一次提交距今 ≥ `staleDays`（默认 **365 天**） | `GET /repos/{up}/commits?per_page=1` → 上游页面 `relative-time[datetime]` 最大值 → `pushed_at` | 最后提交短 SHA、提交历史、天数与阈值 |
| 2 | **上游文件被清空**（仅剩声明类文本文件） | 顶层为空；**或** 顶层无目录、文件数 ≤ `stubMaxFiles`（默认 **3**）且全部是声明类文本文件 | `GET /repos/{up}/contents/?ref={branch}` → 仓库页内嵌 `payload.tree.items`（截断 `showMore` 时判为未命中） | 文件名列表 + 每个文件链接、仓库体积、文件列表页 |
| 3 | **上游返回 404 / 451** | 页面 HTTP `451 / 404 / 410`；页面 403 且含封锁关键词（access blocked / disabled / DMCA / government restrictions / takedown）；API 451；API 404 且页面 404；API 403 且 message 含 `blocked / disabled / unavailable`（限流不算） | 同源抓 `https://github.com/{up}` + `GET /repos/{up}` | 上游 URL + HTTP 状态码 |

<details>
<summary><b>「声明类文本文件」怎么认</b></summary>

文件名（不含路径）以 `readme / license / licence / licensing / copying / copyright / notice / disclaimer / legal / trademark / security / code_of_conduct / contributing / changelog / 声明 / 说明 / 法律 / 商标 / 许可 / 免责 / 版权` 开头，且无扩展名或扩展名为 `md / markdown / txt / rst / adoc / org / html / htm`。

</details>

```mermaid
flowchart TD
  A[打开 github.com 仓库页] --> B{能识别到 fork 的上游?}
  B -- 否 --> Z[面板不显示]
  B -- 是 --> C[并发取三项证据]
  C --> D[1. 停更: 最后提交 ≥ 阈值 天]
  C --> E[2. 清空: 顶层无目录且文件 ≤ 上限 全为声明类]
  C --> F[3. 不可达: 404 / 451 / 410 / 封锁]
  D --> G{任一命中?}
  E --> G
  F --> G
  G -- 是 --> H[🔴 被制裁 · 保留旧版本 · 禁用同步]
  G -- 否 --> I{三项都有数据?}
  I -- 是 --> J[🟢 正常 · 可同步 · 显示一键同步]
  I -- 否 --> K[🟡 无法判定 · 不提供同步]
```

## 安装

### 方式一：浏览器加载（Edge / Chrome 通用）

1. 地址栏打开 `edge://extensions`（Chrome 用 `chrome://extensions`）。
2. 打开右上角 **开发人员模式**（Developer mode）。
3. 点 **加载解压缩的扩展**（Load unpacked），选择本目录 `github-fork-sanction-guard/`（含 `manifest.json` 的那一层）。
4. 工具栏出现盾牌图标即加载成功。

> 修改源码后在扩展管理页点该扩展的 **刷新 ↻**，再刷新 GitHub 页面即可。

### 方式二：Edge 本地安装速查

```text
1. 地址栏打开 edge://extensions
2. 打开左下角「开发人员模式」（Developer mode）
3. 点「加载解压缩的扩展」（Load unpacked）
4. 选择目录：本项目根目录（含 manifest.json 的那一层）
5. 工具栏出现盾牌图标 → 打开任意 https://github.com/<你>/<fork> 页面
```

> Edge 不支持用命令行 `--load-extension` 持久安装（重启即失效）；请走上面的**加载解压缩的扩展**，安装后写入浏览器配置、重启仍在。

## 使用

### 1. 单个 fork 仓库页

打开 `https://github.com/<你>/<fork名>`，右下角出现面板：

```text
┌─ ForkSanctionGuard ─────────────── ↻  ⚙  ▾ ─┐
│ 当前 fork   Nefelibatic/react                │
│ 上游        facebook/react                   │
│ 🟢 正常 · 可同步                             │
│ ● 上游长期无新提交（停更）          未命中    │
│   上游最后提交于 2026-12-22，距今 4 天        │
│   证据：提交 a1b2c3d · 提交历史               │
│ ● 上游文件被清空（仅剩声明类文本）   未命中    │
│ ● 上游返回 404 / 451                未命中    │
│ [ 一键同步 fork ]                            │
│ 判定时间 14:38 · 点击 ↻ 重新判定              │
└──────────────────────────────────────────────┘
```

- 点 **↻** 忽略缓存重新判定；点 **⚙** 打开设置页；点 **▾** 折叠面板。
- 徽章颜色：🟢 绿色可同步，🔴 红色被制裁，🟡 黄色无法判定。

### 2. 账号页面的 fork 列表

打开 `https://github.com/<你的用户名>?tab=repositories`（翻到含 fork 的那一页），面板自动抓取页面里所有带 `Forked from` 标记的仓库，逐个判定（并发 2、带缓存），逐行显示 `被制裁 / 正常 / 无法判定` 与命中原因。

> 只扫描当前页已渲染的仓库；列表有分页，翻页后再点 ↻ 扫描当前页。

## 同步怎么触发

只在 `status === normal` 时允许；`被制裁` 与 `无法判定` 都不会发出任何同步请求。

1. **GitHub 原生 Sync fork**（首选）：在页面里查找文本 / `aria-label` / `data-testid` 匹配 `sync fork` 的可见按钮并点击；随后在 `dialog[open]` / `[role="dialog"]` / `details[open]` 里找 `update branch` 或 `discard N commit(s)` 按钮并确认。走 GitHub 自己的会话与逻辑。
2. **REST 兜底**：原生按钮不存在时，用设置页里的 Personal Access Token 由 service worker 调 `POST https://api.github.com/repos/{owner}/{repo}/merge-upstream`，body `{"branch": default_branch}`。
   - `409` → 冲突，需要在 GitHub 上手动解决；
   - 未配 PAT → 面板提示 `未找到原生 Sync fork 按钮；设置页未配置 PAT，无法通过 API 同步`。

## 设置页

扩展管理页 → 该扩展 → **扩展程序选项**（或面板上的 ⚙）：

| 项 | 默认 | 说明 |
|----|------|------|
| 停更阈值（天） | `365` | 判定 1 的阈值 |
| 清空判定：顶层文件数上限 | `3` | 判定 2 的 `stubMaxFiles` |
| 判定缓存（分钟） | `10` | 同仓库缓存期（`sessionStorage`，按标签页会话） |
| GitHub Personal Access Token | 空 | 提高 API 限额（匿名 60 次/小时）、读私有上游、API 同步兜底；`repo` 权限 |
| 列表页自动扫描 | 开 | `?tab=repositories` 页自动扫描 fork |

## 目录结构

```text
github-fork-sanction-guard/
├─ manifest.json            MV3 清单（storage 权限 + github.com / api.github.com 主机权限）
├─ src/
│  ├─ judge.js              判定核心：readConfig / detectContext / judgeUpstream / 列表页抓取
│  ├─ content.js            面板 UI + 判定编排 + 同步触发（Shadow DOM 隔离样式）
│  ├─ panel.css             面板样式（宿主定位 + .fsg-* 组件）
│  ├─ background.js         service worker：设置页入口、PAT 走 merge-upstream
│  ├─ options.html          设置页
│  └─ options.js
├─ icons/                   icon16 / 32 / 48 / 128.png
├─ tools/make_icons.py      图标生成脚本（Pillow）
├─ docs/
│  ├─ banner.svg            README 横幅
│  ├─ preview.html          三面板静态预览页
│  └─ demo.png              预览截图（README 配图）
├─ test/selftest.mjs        判定逻辑自测（Node，6 项）
├─ LICENSE                  MIT
└─ README.md
```

## 自测

```bash
node test/selftest.mjs     # 期望：6 项全过（normal / stale / stub / 404 / 451 / 声明类判断）
node --check src/judge.js src/content.js src/background.js src/options.js
```

## 已知限制

- 只对 `github.com` 生效，不含 GitHub Enterprise 与其它站点。
- 判定 1 的时间取自页面时，用的是页面里最大的 `datetime`（通常就是最新提交时间），属于页面推断；API 可用时以 API 为准。
- 匿名 API 限额 60 次/小时；批量扫描大量 fork 时可能触发 403 限流，此时面板会提示「API 限流，部分数据来自页面」，配置 PAT 可避免。
- 私有上游在无 PAT 时对匿名请求表现为 404，按规则会命中判定 3；配置有权限的 PAT 后重判即可得到真实状态。
- 同步依赖 GitHub 页面 DOM（原生按钮）或 PAT（REST）；GitHub 改版导致按钮文本变化时，原生按钮路径可能失效，此时配置 PAT 使用 REST 兜底。

## License

[MIT](LICENSE)
