# Obsidian

整理自 Obsidian 官方开源仓库 `obsidianmd/obsidian-skills`（MIT 许可），内置 4 项官方核心技能，让乾元更准确地读写 Obsidian 知识库文件并与本机 Obsidian 协同工作。

## 包含的官方技能

- **`obsidian-markdown`**：规范编写与编辑 Obsidian 风格 Markdown（`.md`），支持双链（wikilinks）、嵌入（embeds）、Callout 标注框与 Frontmatter 属性。
- **`obsidian-bases`**：创建与维护 Obsidian Bases（`.base`）数据库视图、筛选器、公式与汇总。
- **`json-canvas`**：按 JSON Canvas 1.0 规范生成与修改 `.canvas` 节点、连线与分组白板文件。
- **`obsidian-cli`**：通过 Obsidian v1.12+ 官方自带的 `obsidian` 命令行工具检索、创建与管理运行中的本地知识库。

## 使用前提与方式

1. 点击 **安装**，随后在新建对话中打开你的 Obsidian 知识库文件夹，乾元即可自动按官方规范读写 `.md`、`.base`、`.canvas` 文件（这 3 项无需额外依赖）。
2. 如需使用 **`obsidian-cli`** 技能操控运行中的 Obsidian 实例，请确保本机已安装 **Obsidian v1.12 及以上版本**、在 Obsidian 设置中启用官方 CLI，并在使用时保持 Obsidian 桌面端处于打开状态（无需安装任何第三方 npm 包）。

## 隐私与安全说明

- 本插件仅包含纯文本技能文档，不内置任何后台服务或远端连接，也不上传你的笔记数据。
- 调用 `obsidian-cli` 执行本地命令时仍受乾元权限确认机制保护。
