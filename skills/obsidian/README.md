# Obsidian

整理自 Obsidian 官方开源仓库 `obsidianmd/obsidian-skills`（MIT 许可），将 4 项官方核心能力合并为单一技能包，按需加载对应参考规范，让乾元准确读写 Obsidian 知识库文件并与本机 Obsidian 协同工作。

## 包含的能力

- **Obsidian Markdown（`.md`）**：双链（wikilinks）、嵌入（embeds）、Callout 标注框与 Frontmatter 属性规范。
- **Obsidian Bases（`.base`）**：数据库视图（表格/卡片/列表/地图/看板）、筛选器、公式与汇总。
- **JSON Canvas（`.canvas`）**：按 JSON Canvas 1.0 规范生成与修改节点、连线与分组白板。
- **Obsidian CLI（`obsidian`）**：通过 Obsidian v1.12+ 官方自带命令行检索、创建与管理运行中的本地知识库。

## 使用前提与方式

1. 点击 **安装**，在新对话中打开你的 Obsidian 知识库文件夹，乾元即可按官方规范读写 `.md`、`.base`、`.canvas` 文件（无需任何额外依赖）。
2. 如需使用 **`obsidian` CLI** 操作运行中的 Obsidian 实例，请确保本机已安装 **Obsidian v1.12 及以上版本**、在 Obsidian 设置中启用官方 CLI，并在使用时保持 Obsidian 桌面端处于打开状态（无需安装任何第三方 npm 包）。

## 隐私与安全说明

- 仅包含纯文本技能规范与参考文档，不含后台服务或远端连接，不上传笔记数据。
- 调用本地 `obsidian` 命令时仍受乾元权限确认机制保护。
