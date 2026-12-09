# 全系统模块架构与能力矩阵

本文件梳理 `http://oa.ioply.cn:3308`（长三角物理研究中心有限公司）通过实测采集的完整前台导航树、门户首页、工具栏/快捷搜索、后台引擎目录及账号实测权限矩阵。

## 1. 系统基础元数据

- **系统地址**：`http://oa.ioply.cn:3308`
- **架构版本**：泛微 e-cology 9（React 16 + MobX SPA，核心入口 `/wui/index.html`，模块清单 `/spa/moduleConfig.js`）
- **默认门户**：`工作中心02`（`hpid=4`, `subCompanyId=3`, route `/spa/portal/static/index.html#/main/portal/portal-4-3`）
- **菜单获取接口**：
  - 前台完整多级菜单：`GET /api/portal/menu/getFrontEndMenu?withPortal=1&isLoadAll=1`
  - 门户列表：`GET /api/portal/menu/getPortalMenu`
  - 首页门户数据：`POST /api/portal/homepage/hpdata`（`hpid=4&subCompanyId=3&isSetting=false`）
  - 门户单元素详情：`POST /api/portal/elementindie/elementinfo`（`eid=<id>&hpid=4&subCompanyId=3`）
  - 工具栏：`GET /api/portal/toolbar/getToolbarMenu`
  - 账户菜单：`GET /api/portal/account/getAccountMenu`
  - 快捷搜索类型：`GET /api/portal/quickSearch/getQuickSearchTypes`
  - 后台引擎菜单：`GET /api/portal/menu/getBackEndMenu`

## 2. 门户首页（工作中心02）组件清单

| 区域 | 元素 ID (`eid`) | 元素类型 (`ebaseid`) | 标题 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| A | `77` | `8` | 待办中心 | 实时聚合当前用户待办流程 |
| B | `90` | `quickEntry` | 快捷入口 | 高频申请/模块快捷入口面板 |
| C | `78` | `MeetingCalendar` | 会议日历 | 会议日程可视化日历 |
| D | `87` | `7` | 规章制度 | 制度文档流（列表查询 `POST /api/doc/more/list` 传 `eid=87&tabid=1&fromwhere=jsonFilter`） |
| E | `91` | `7` | 中心公告 | 通知公告流（列表查询 `POST /api/doc/more/list` 传 `eid=91&tabid=1&fromwhere=jsonFilter`） |
| F | `92` | `picture` | 活动预告 | 轮播图/活动通知 |

## 3. 全部 16 个前台顶层模块与完整子菜单

### 1) `[0]` 门户（我的门户）
- `[4]` 工作中心02 → `/spa/portal/static/index.html#/main/portal/portal-4-3`

### 2) `[1]` 流程（我的流程）
- `[12]` 新建流程 → `/spa/workflow/static/index.html#/main/workflow/add`
- `[13]` 待办事宜 → `/spa/workflow/static/index.html#/main/workflow/listDoing`
- `[90]` 已办事宜 → `/spa/workflow/static/index.html#/main/workflow/listDone`
- `[14]` 我的请求 → `/spa/workflow/static/index.html#/main/workflow/listMine`
- `[235]` 流程督办 → `/spa/workflow/static/index.html#/main/workflow/supervise`
- `[100031]` 关注事宜 → `/spa/workflow/static/index.html#/main/workflow/attention`
- `[15]` 查询流程 → `/spa/workflow/static/index.html#/main/workflow/queryFlow`
- `[604]` 批量打印 → `/spa/workflow/static/index.html#/main/workflow/batchPrint`
- `[101]` 流程监控 → `/spa/workflow/static/index.html#/main/workflow/monitor`
- `[794]` 报表分析 → `/spa/workflow/static/index.html#/main/workflow/customReportForm`
- `[686]` 流程回收站 → `/spa/workflow/static/index.html#/main/workflow/recycle`
- `[100087]` 流程中心 → `/spa/workflow/static/index.html#/main/workflow/center`

### 3) `[100020]` 考勤（考勤管理）
- `[100021]` 我的考勤 → `/spa/hrm/static4attendance/index.html#/attendance/checking`
- `[100022]` 我的外勤 → `/spa/hrm/index_mobx.html#/main/hrm/outside`
- `[100024]` 考勤报表：
  - `[100025]` 考勤汇总报表 → `#/attendance/report/month`
  - `[100026]` 每日统计报表 → `#/attendance/report/daily`
  - `[100027]` 原始打卡记录 → `#/attendance/report/originalPunchRecord`
  - `[100028]` 员工假期余额 → `#/attendance/report/vacationBalanceReport`

### 4) `[-7]` 合同（合同档案，基于建模引擎 Cube）
- `[-22]` 查询付款合同档案 → `#/main/cube/search?customid=34`（**available**）
- `[-20]` 查询收款合同档案 → `#/main/cube/search?customid=23`（**available**）
- `[-21]` 查询其他合同档案 → `#/main/cube/search?customid=24`（**available**）
- `[-64]` 劳务费划拨汇总 → `#/main/cube/search?customid=61`（**permission_denied**）

### 5) `[-4]` 项目（项目档案，基于建模引擎 Cube + 流程自定义报表）
- `[-5]` 项目档案查看 → `#/main/cube/search?customid=3&viewtype=2`（**available**）
- `[-32]` 项目剩余预算-部门 → `#/main/cube/search?customid=41`（**available**）
- `[-46]` 知识产权档案查询 → `#/main/cube/search?customid=44`（**available**）
- `[-48]` 项目支出明细 → `#/main/cube/search?customid=45`（**permission_denied**）
- `[-53]` 项目支出明细-按立项部门查询 → `#/main/cube/search?customid=48`（**available**）
- `[-57]` 收款单查询 → `#/main/workflow/standardCustomViewReport?reportid=14`（**permission_denied**）
- `[-60]` 劳务费划拨 → `#/main/cube/search?customid=61`（**permission_denied**）
- `[-67]` 项目剩余预算 → `#/main/cube/search?customid=70`（**permission_denied**）

### 6) `[-16]` 资产（固定资产，基于建模引擎 Cube）
- `[-17]` 固定资产档案（OA） → `#/main/cube/search?customid=21`（**available**）
- `[-59]` 固定资产信息（OA-ERP） → `#/main/cube/search?customid=56`（**permission_denied**）

### 7) `[5]` 人事（我的人事）
- `[49]` 通讯录 → `/spa/hrm/index_mobx.html#/main/hrm/addressBook`
- `[42]` 新建人员 → `/spa/hrm/index_mobx.html#/main/hrm/add`
- `[43]` 我的卡片 → `/spa/hrm/index_mobx.html#/main/hrm/card/cardInfo`
- `[44]` 我的下属 → `/spa/hrm/index_mobx.html#/main/hrm/underling`
- `[47]` 我的工资 → `/spa/hrm/index_mobx.html#/main/hrm/finance`
- `[48]` 奖惩考核 → `/spa/hrm/index_mobx.html#/main/hrm/rewardsrecord`
- `[219]` 在线人员 → `/spa/hrm/index_mobx.html#/main/hrm/online`
- `[241]` 密码设置 → `/spa/hrm/index_mobx.html#/main/hrm/password`
- `[646]` 人员生日 → `/spa/hrm/index_mobx.html#/main/hrm/birthdayinfo`
- `[100032]` 个税专项附加扣除信息填报 → `/spa/hrm/static4Tax/index.html#/main/tax/register`
- `[-28]` 签章管理 → `/spa/hrm/engine.html#/hrmengine/signatureManagement`

### 8) `[-1]` KPI（KPI指标档案）
- 无可见子菜单/无配置路由（当前账号下为空容器，判定 `not_found` / `permission_denied`）。

### 9) `[6]` 会议（我的会议）
- `[573]` 会议日历 → `#/main/meeting/CalView`
- `[54]` 会议室使用情况 → `#/main/meeting/RoomPlan?canEdit=1`
- `[55]` 查询会议 → `#/main/meeting/search`
- `[575]` 会议任务 → `#/main/meeting/decision`
- `[574]` 会议报表 → `#/main/meeting/report`
- `[611]` 周期会议 → `#/main/meeting/repeat`
- `[814]` 会议监控 → `#/main/meeting/monitor`

### 10) `[144]` 车辆（车辆管理）
- `[145]` 车辆使用情况 → `/spa/car/static/index.html#/main/car/carUseView`
- `[146]` 车辆申请审批 → `/spa/car/static/index.html#/main/car/carFlowList`
- `[147]` 车辆查询 → `/spa/car/static/index.html#/main/car/carSearch`

### 11) `[110]` 报表（我的报表）
- `[203]` 流程报表（8项）：流程量分析、在办流程分析、流程效率分析、办理效率分析、流程超期分析、办理超期分析、流程办理情况统计表、定义报表
- `[207]` 知识报表（5项）：著者文档数量、部门文档数量、分部文档数量、文档目录报表、阅读日志统计
- `[200]` 人事报表（18项）：统计子表(个人/工作/自定义)、合同情况、人员状况(基本/部门/岗位/职务)、变动相关(新增/转正/调动/续签/返聘/流失)、工资报表(时间/人员汇总)、招聘管理(应聘人员/用工需求)
- `[208]` 会议报表（2项）：会议室报表、年度会议统计表

### 12) `[140]` 日程（我的日程）
- `[60]` 我的日程、`[240]` 所有日程、`[100016]` 日程一览表、`[618]` 工作交流、`[209]` 周期日程、`[100019]` 一周日程安排、`[242]` 日程共享、`[61]` 查询日程、`[831]` 日程监控

### 13) `[2]` 知识（我的知识）
- `[760]` 查阅文档、`[759]` 知识中心、`[16]` 新建文档、`[218]` 虚拟目录、`[83]` 文档订阅、`[112]` 批量共享、`[113]` 移动复制、`[102]` 文档监控、`[708]` 我的云盘（`/rdeploy/chatproject/doc/index.jsp`）、`[100138]` 云盘回收站、`[710]` 文档回收站

### 14) `[-54]` 银企（银企直连）
- `[-55]` 支付信息复核 → `/wui/engine.html#/budget/bankEnterpriseReport/payInfoReview`（财务出纳专用，普通账号无写权限）
- `[-56]` 交易结果查询 → `/wui/engine.html#/budget/transferResult`

### 15) `[-41]` 公告
- 直达公告列表：`/spa/document/static/index.html#/main/document/more?fromwhere=jsonFilter&eid=1&tabid=2`（**available**）

### 16) `[-71]` 项目（项目支出汇总表，数据中心 EDC）
- 报表入口：`/spa/edc/static4engine/report/engine.html#/edcreportengine/sheetView?id=9d55fc5ad56c44b6b718f6040621ee37`（接口需特定报表权限/会话参数）

## 4. 顶部工具栏与快捷搜索

- **工具栏**：`消息中心 (id=9)`、`收藏夹 (id=10)`
- **快捷搜索（5类）**：
  - `人员 (type=2, RSC)` → `#/main/hrm/addressbook?from=quickSearch&lastname=`
  - `流程 (type=5, WF)` → `#/main/workflow/queryFlowResult?from=quickSearch&fromwhere=urlFilter&requestname=`
  - `文档 (type=1, DOC)` → `#/main/document/search?viewcondition=2&docsubject=`
  - `协作 (type=8, COW)` → `#/main/cowork/main?name=`
  - `邮件 (type=7, EMAIL)` → `#/main/email/inbox?menu_folderid=0&folderid=0&subject=`
- **个人账户菜单**：语言选择、个性化设置、密码设置、主题中心、布局选择、字体设置、退出

## 5. 后台管理引擎目录（15 大中心，仅管理员可见/可配）

系统安装了以下 15 个后台引擎模块（普通业务账号禁止执行后台写操作）：
组织权限中心(`10000`)、流程引擎(`10001`)、门户引擎(`10002`)、内容引擎(`10003`)、公文管理(`1366`)、应用中心(`10004`)、建模引擎(`10005`)、移动引擎(`10006`)、集成中心(`10007`，含财务集成与契约锁签章平台集成)、升级中心(`10008`)、日志中心(`10009`)、系统安全(`10729`)、数据中心(`100021`)、系统导入导出(`100182`)、语言中心(`10202`)。

## 6. 实测能力矩阵汇总

> 说明：以下权限状态基于普通业务账号基线实测；更换高权限账号（如财务、人事、管理员）时以实时接口探测为准。

| 模块 | 能力判定 | 说明 |
| :--- | :--- | :--- |
| 门户首页与公告 | `available` | 6 个组件与公告/规章制度流均已验证可查 |
| 流程引擎（列表 + 53 条表单） | `available` | 待办/已办/我的请求/关注/督办及 53 条 `loadForm` 全部 200 |
| 考勤管理与考勤报表 | `available` | 月汇总、月历、打卡、假期余额与原始打卡权限均已验证 |
| 合同档案（建模） | `available` (3/4) | `34/23/24` 可查；`61` 无权限 |
| 项目档案（建模） | `available` (4/7) | `3/41/44/48` 可查；`45/70/reportid=14` 无权限 |
| 固定资产档案（建模） | `available` (1/2) | `21`（OA台账）可查；`56`（OA-ERP）无权限 |
| 人事与通讯录 | `available` | 在线人员、生日、工资（需二次密码）、奖惩考核等可查 |
| 会议管理（含会议室） | `available` | 19 间会议室占用可查；`onlyFlowCreate=1` 须走 `wf=201` |
| 车辆管理 | `available` | 2 辆公车占用与列表可查；用车申请走 `wf=340` |
| 日程管理 | `available` | 个人日历、查询条件与日程类型均已验证 |
| 知识文档 | `available` | 5 大目录树、文档搜索、公告/制度均可查 |
| KPI 指标档案 | `not_found` | 菜单无子项与入口 |
| 银企直连 / EDC 汇总表 | `permission_denied` / 受限 | 依赖财务/数据中心专项授权 |
