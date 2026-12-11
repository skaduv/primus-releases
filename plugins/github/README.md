# GitHub

通过 GitHub 官方远程 MCP 服务（`https://api.githubcopilot.com/mcp/`）连接你的 GitHub 账号，并随附来自官方 `github/github-mcp-server`（MIT 许可）的 17 项工程工作流技能，覆盖仓库探索、Issue 分诊、PR 编写与审查、Actions 排查、发版准备与安全告警处理等场景。

## 使用前提

- 拥有 GitHub 账号，并生成一个 Personal Access Token（推荐使用 Fine-grained PAT，仅勾选所需仓库与最小权限）。
- 无需在本机安装 Docker 或 Go 环境。

## 连接方式

1. 点击 **安装**，把插件与官方技能安装到本机。
2. 前往 [GitHub Personal Access Tokens](https://github.com/settings/personal-access-tokens/new) 生成令牌（Fine-grained PAT 或 Classic PAT 均可）。
3. 在插件详情中点击 **连接**，在 **Authorization 请求头** 中填写**完整值**：
   - 示例：`Bearer github_pat_xxxxxxxx` 或 `Bearer ghp_xxxxxxxx`
   - 注意必须包含开头的 `Bearer `（含空格）。
4. 连接验证通过后开启新对话，即可直接让乾元检索代码、管理 Issue / PR、排查 GitHub Actions 失败日志或准备发版说明。

## 包含的官方技能（17 项）

- **代码与仓库**：`github-codebase-exploration`、`github-repository-content-changes`、`github-repository-discovery`、`github-repository-health-review`、`github-release-preparation`
- **Issue 与项目**：`github-issue-authoring`、`github-issue-backlog-triage`、`github-label-scheme-management`、`github-project-planning`
- **Pull Request**：`github-pull-request-authoring`、`github-pull-request-code-review`、`github-pull-request-review-feedback`
- **CI 与安全**：`github-workflow-failure-triage`、`github-security-alert-triage`
- **协作与通知**：`github-discussion-participation`、`github-notification-triage`、`github-account-and-team-context`

## 隐私与安全说明

- GitHub 官方远程 MCP 暂不支持第三方客户端免注册 OAuth（DCR），因此采用官方支持的 PAT 请求头认证。
- 你填写的 `Authorization` 请求头按能力市场约定以**明文保存在本机**当前用户数据目录中；点击 **断开** 或卸载插件时会立即清除。
- 强烈建议为 PAT 设置过期时间与最小权限，并随时可在 GitHub 账号设置中撤销令牌。
- 所有请求经 HTTPS 直连 GitHub 官方端点 `https://api.githubcopilot.com/mcp/`，不经过第三方中转。
