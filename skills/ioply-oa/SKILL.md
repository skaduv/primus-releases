---
name: ioply-oa
description: 长三角物理研究中心（http://oa.ioply.cn:3308）泛微 e-cology 9 OA 全模块与全流程高速直连操作技能。内置免落盘 RSA 登录与并发批量查询脚本 scripts/oa_client.py，涵盖全部 16 个前台模块（门户、流程、考勤、合同档案、项目档案、固定资产、人事、KPI、会议、车辆、报表、日程、知识、银企直连、公告、项目支出汇总表）、53 条审批流程（按 8 大类拆分的完整表单手册）、12 个建模档案快捷别名、19 间会议室智能排空推荐与 2 辆公车台账。纯 HTTP 会话直连（不启动浏览器），查询类可单命令并发直出，写操作与审批提交前须展示完整摘要并获用户明确确认。
---

# 长三角物理研究中心 OA（ioply-oa）高速精准操作技能

目标实例：`http://oa.ioply.cn:3308`（泛微 e-cology 9 SPA 架构，默认分部：长三角物理研究中心有限公司，时区：`Asia/Shanghai` / UTC+8）。

## 1. 首选执行引擎：`scripts/oa_client.py`（即快又准）

**凡是查询、表单加载、会议室筛选、建模档案或提交预检，一律优先直接调用内置 CLI**，禁止每次临时手写 RSA 登录与分页脚本：

```powershell
# 约定：CLI 路径为本技能目录下的 scripts/oa_client.py
$OA = "<本技能目录>\scripts\oa_client.py"

# 1) 跨模块并发查询（1 次 RSA 登录 + 多线程并发，1~2 秒出全量结果；PowerShell 务必用标准输入传 JSON 避免引号转义坑）
@'
[
  {"name": "counts", "cmd": "wf-counts"},
  {"name": "doing",  "cmd": "wf-tasks", "args": {"scope": "doing", "page_size": 10}},
  {"name": "kq",     "cmd": "kq",       "args": {"month": "2026-12"}},
  {"name": "rooms",  "cmd": "rooms",    "args": {"date": "2026-12-10", "start": "14:00", "end": "16:00", "attendees": 10, "check_top": 2}}
]
'@ | python $OA batch --ops -

# 2) 单模块高频直查
python $OA whoami                                                        # 当前账号信息
python $OA save-creds --stdin-json --verify                              # 将 ask_user 获取的账号密码写入同目录 user.json 并校验登录
python $OA wf-tasks --scope doing --page-size 20                         # 待办/done/mine/attention/supervise（自动清洗 HTML 与提取 _requestid）
python $OA wf-list --search 报销                                         # 实时可发起流程目录过滤
python $OA local-wf --id 201                                             # 0 网络毫秒检索本地 53 条表单定义（支持 --search 关键词）
python $OA wf-form --wf 201                                              # 实时加载表单字段/默认值/rightMenu/二次认证（审批单加 --req <id>）
python $OA cube --alias pay-contract --page-size 20                      # 建模档案快捷查询（详见 cube-archives-and-reports.md）
python $OA kq --month 2026-12 --date 2026-12-09 --calendar               # 考勤月汇总 + 月历 + 当日打卡
python $OA rooms --date 2026-12-10 --start 14:00 --end 16:00 --attendees 10 --check-top 2
python $OA cars --date 2026-12-10                                        # 公车占用
python $OA schedule                                                      # 我的日程（全部日程加 --all）
python $OA docs --mode notice --page-size 10                             # notice(中心公告) | rules(规章制度) | top-notice | tree | search | detail
python $OA hr --action online                                            # online | birthday | org | salary | rewards
python $OA discover --mode menus --search 关键词                         # 动态检索实时菜单/新 customid/reportid（兼容未收录模块与高权限账号）
python $OA discover --mode modules --search 关键词                       # 检索 /spa/moduleConfig.js 定位未知模块前端包
python $OA discover --mode probe --path /spa/.../index.js --search kw   # 纯 HTTP 静态提取同源 JS/JSP 中的 /api/... 接口线索
python $OA api --method POST --path /api/... --params-json '{}' --table  # 任意同源接口万能调用（支持 --raw-text / --headers-json / --table --all）
```

> **Windows 传 JSON 规范**：`batch --ops -`、`wf-submit --fields-json -`、`cube --filters-json -` 均支持 `-`（stdin）或 `@file.json`（自动处理 UTF-8 BOM），优先用 PowerShell 单引号 Here-String 管道输入，避免双引号被 Shell 吞掉。

## 2. 业务域按需路由（已知捷径直达 + 未知动态发现）

**扩展性原则**：下方已收录的 16 个模块、53 条流程、12 个建模档案与快捷别名均为**提速捷径而非能力上限**。若遇到未收录模块、新增流程、字段变更或高权限账号新菜单，直接通过 `wf-list` / `wf-form` / `cube --id` / `discover` / `api` 动态发现并以服务端实时返回为准，详见 [references/dynamic-discovery.md](references/dynamic-discovery.md)。

仅在需要深层业务规则或离线查看某类表单时按需加载对应手册：

| 用户意图 / 业务域 | 读取 Reference | 核心内容 |
| :--- | :--- | :--- |
| 系统架构、16 个前台模块菜单、门户组件与能力基线 | [references/modules-overview.md](references/modules-overview.md) | 前台菜单树、门户工作中心 02、工具栏/快捷搜索、15 大后台引擎概览 |
| 流程待办/已办/审批/提交 SOP、53 条流程总目录 | [references/workflow-engine.md](references/workflow-engine.md) | 流程引擎 API、序列化与草稿恢复规则、53 条流程 ID 速查总表 |
| 具体审批流程字段（**按需单类读取，或先跑 `local-wf`**） | [references/workflows/](references/workflows/) | 已按 8 大类拆分为轻量文件：`contract.md`(6)、`finance.md`(12)、`project.md`(9)、`union.md`(1)、`hr.md`(4)、`admin.md`(13)、`attendance.md`(5)、`asset.md`(3) |
| 合同档案、项目档案/预算/支出明细、知识产权、固定资产、报表 | [references/cube-archives-and-reports.md](references/cube-archives-and-reports.md) | 12 个建模档案 `customid` 与快捷别名、两段式拉取链路、4 大类统计报表与 EDC 报表 |
| 考勤、人事通讯录/工资、19 间会议室预订、2 辆公车、日程、知识公告 | [references/daily-modules.md](references/daily-modules.md) | 日常协同已验证接口、会议室智能排序与双重验证 SOP、公车台账、文档目录树 |
| **未收录模块、新增流程、新报表、脚本预检与动态接口发现** | [references/dynamic-discovery.md](references/dynamic-discovery.md) | 菜单/模块/同源 JS 静态探针 SOP、任意流程/档案实时适配与五级能力判定 |

## 3. 认证与同源会话协议

- **凭据来源**：仅从**本技能同目录 `user.json`** 读取 `base_url`、`username`、`password`、`language_id`（默认 `"7"`，多账号支持 `profiles` + `--profile`）。
- **未登录自动引导（强制）**：若同目录 `user.json` 不存在、`username`/`password` 为空，或脚本返回 `status: "needs_user_action"` 且含 `auth_action: "ask_user_credentials"`（未登录/登录失败），先向用户说明未登录原因，**通过 `ask_user` 获取用户的 OA 账号和密码**，然后立即保存到本技能同目录 `user.json`（推荐使用管道输入 `{"username":"...","password":"..."}` 到 `python $OA save-creds --stdin-json --verify` 以避免特殊字符转义并即时验证登录），验证通过后继续执行原业务请求。
- **严禁泄露**：禁止将账号、密码、Cookie、RSA 密文、`user_token` / `access_token` 写入日志、输出文本、代码仓库或截图。
- **纯 HTTP 同源直连**：使用独立内存态 Cookie 会话，禁止启动浏览器自动化或复用浏览器会话；所有请求严格限定同源 `http://oa.ioply.cn:3308`。
- **完整 RSA 登录链路**（已封装在 `oa_client.py`）：
  1. `GET /` 获取初始会话 Cookie；
  2. `GET /rsa/weaver.rsa.GetRsaInfo?ts=<ms>` 获取 `rsa_pub`、`rsa_code`、`rsa_flag`；
  3. RSA PKCS#1 v1.5 分别加密 `username + rsa_code`、`password + rsa_code`，Base64 后拼接 `rsa_flag`；
  4. `POST /api/hrm/login/checkLogin`（URL-encoded 全部 13 项：`islanguid`, `loginid`, `userpassword`, `dynamicPassword=`, `tokenAuthKey=`, `validatecode=`, `validateCodeKey=`, `logintype=1`, `messages=`, `isie=false`, `appid=`, `service=`, `isRememberPassword=0`），校验 `loginstatus == "true"`；
  5. 遇 401、登录页 HTML 或会话失效时清空会话重登一次，不循环试错。

## 4. 数据准确性与回答口径规范

1. **完整元数据**：所有查询结果必须明确标注**查询范围/筛选条件**、**时区（`Asia/Shanghai`）**、**总数与当前返回条数（是否截断）**及**数据来源模块**。
2. **明确区分空值原因**：无结果时必须区分“确实为零”、“无权限（`permission_denied`）”、“入口未发现（`not_found`）”、“需人工介入（`needs_user_action`）”和“查询失败”。
3. **动态权限优先**：手册中标注的 `permission_denied` 仅代表普通测试账号基线；若切换高权限账号，始终以实时接口返回为准。
4. **业务口径防误判**：
   - 保留真实业务主键（`requestid`、`workflowid`、`nodeid`、`billid`/数据ID、合同编号、项目编号、资产编码、文档 ID）；跨模块汇总时仅按显式 ID 关联，禁止按同名标题/姓名强行合并。
   - 严禁把“流程审批通过”等同于“已付款/已到账/已生效”，严禁把“申请加班时长”当成“最终核算时长”，不要自行将弹性打卡或已批请假判为考勤异常（以服务端口径为准）。
   - 模糊姓名命中多人时列出部门/岗位候选，不擅自替用户选人；仅给出参会人数时不虚构参会人姓名。

## 5. 写操作确认边界（强制）

以下操作均产生外部副作用，执行前必须先完成只读查询/表单加载、通过 `oa_client.py wf-submit ... --dry-run` 生成**完整确认摘要**（目标实例、流程/模块名、所有字段值与附件、预计流转影响），获用户明确确认后再加 `--confirm` 执行：

- 新建并提交任意 53 条审批流程（含请假、加班、补卡、出差、外出、会议室申请、公车申请、采购、合同、报销、付款、立项、用印、资产等）；
- 处理待办审批（同意、退回/驳回、转发/转办、加签、强制收回、删除、撤回）；
- 预订/变更/取消会议室或公车、创建/修改/删除日程、发送提醒或消息；
- 上传附件、新建/编辑/移动/共享文档、下载受控文档。

严禁以“测试接口”名义创建、保存草稿、修改或删除生产数据。若接口触发验证码、CA、电子签名、动态密码或人工选人，立即暂停并交由用户处理。
