# plugins/：能力市场的插件

这里是乾元官方能力市场的**插件**条目（ADR 0024 第 4.1、7.3 节、ADR 0031；原“连接器”并入插件）。每个子目录是一个条目：目录名即条目名（安装 ID），安装后内容在 `<用户根>\plugins\<名>\`。

```
plugins/
└─ <名>/
   ├─ market.yaml                            必需：市场元数据；可选声明 `mcp`（远端 HTTP MCP）或 `channel`（消息渠道，两者互斥）
   ├─ README.md                              可选：详情页显示的说明，不进安装包
   ├─ icon.svg                               可选：图标（market.yaml 的 icon 指向它），不进安装包
   ├─ channel/                               可选：消息渠道插件自包含产物（`channel/*.js` 或一层子目录 `channel/<子目录>/*.js`）
   └─ extensions/ skills/ prompts/ themes/   可选：Core 包约定目录
```

当前上架微信（ClawBot）（`weixin`，消息渠道插件，要求乾元 `>=0.2.3`）、飞书（机器人）（`feishu`，消息渠道插件，要求乾元 `>=0.3.0`）、钉钉（机器人）（`dingtalk`，消息渠道插件，要求乾元 `>=0.3.0`）、企业微信（智能机器人）（`wecom`，消息渠道插件，要求乾元 `>=0.3.0`）、QQ（机器人）（`qq`，消息渠道插件，要求乾元 `>=0.3.0`）、Linear（`linear`，远程 OAuth MCP 插件，要求乾元 `>=0.2.5`）、Notion（`notion`，远程 OAuth MCP 插件，要求乾元 `>=0.2.5`）与 GitHub（`github`，远程 PAT MCP 插件，要求乾元 `>=0.2.5`）。

## 约束与审查

- 插件扩展与 Core 同权限运行，消息渠道插件由薄壳托管在独立子进程中运行：只上架经过 PR 审查的插件。
- 不支持自定义 `package.json`、`node_modules/` 或内嵌 `mcp/` 目录；所有依赖须打包进产物，根目录的 `install.json` 为安装记录保留。
- Core 约定目录类插件安装后以本地路径加入 Core `settings.json` 的 `packages`，对所有工作区生效；渠道插件由薄壳 `ChannelHost` 托管，凭据与运行状态保存在 `<用户根>\app\channels\<名>\`。
- 条目名与 `skills/`、`mcp/` 下的条目不区分大小写不重名。
- 变更在 `dev` 提交并经 PR 合入本仓库 `main`；改了安装包内容或渠道/远端连接契约时须在 `market.yaml` 升版本号（已发布的版本号不复用）。
