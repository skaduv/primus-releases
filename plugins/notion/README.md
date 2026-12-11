# Notion

通过 Notion 官方远程 MCP 服务（`https://mcp.notion.com/mcp`）连接你的 Notion 工作区，并随附 12 项来自官方 `makenotion/notion-cookbook`（MIT 许可）的工作流技能，覆盖页面检索、知识沉淀、数据库设计、项目规划、周报汇总与会议准备等场景。

## 使用前提

- 拥有一个 Notion 账号及目标工作区的访问权限。
- 无需在本机安装额外软件，也无需手动创建 Integration Token。

## 使用方式

1. 点击 **安装**，将插件与官方工作流技能安装到本机。
2. 在插件详情中点击 **连接**，在系统浏览器中登录 Notion 并授权目标工作区与页面范围。
3. 授权完成后开启新对话，即可搜索工作区内容、读写 Markdown 页面、搭建数据库视图或整理会议与项目文档。

## 包含的官方技能

- **知识与文档**：`notion-knowledge-capture`（知识沉淀）、`notion-research-documentation`（调研文档）、`notion-build-my-engineering-wiki`（研发维基）、`notion-create-my-team-handbook`（团队手册）
- **规划与执行**：`notion-planner`（目标规划与进度跟踪）、`notion-set-up-my-project`（项目主页搭建）、`notion-spec-to-implementation`（方案拆解与实现）、`notion-weekly-project-digest`（项目周报）
- **协作与数据库**：`notion-database-designer`（数据库设计）、`notion-meeting-prep`（会议准备）、`notion-plan-marketing-campaigns`（营销活动排期）、`notion-organize-my-semester`（学期课程整理）

## 隐私与安全说明

- 采用标准 OAuth 2.1（PKCE + 动态客户端注册）授权，界面不接触账号密码；令牌由内核保存在当前用户的本机数据目录中。
- 乾元只能访问你在授权范围内可见的 Notion 内容；可在插件详情中点击 **断开** 清除本机凭据，或在 Notion 设置的 **Connections** 中随时撤销授权。
- 请求经 HTTPS 直连 Notion 官方服务（`https://mcp.notion.com/mcp`），不经过第三方中转。
