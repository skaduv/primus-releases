# 日常协同业务模块操作手册（考勤 / 人事 / 会议 / 车辆 / 日程 / 知识）

本文件汇集 `http://oa.ioply.cn:3308` 除审批流程与建模档案之外的全部日常协同模块实测接口、台账数据与操作流程。

---

## 1. 考勤管理（菜单 `[100020]`）

### 1.1 已验证只读接口
- **月度考勤汇总**：`POST /api/kq/myattendance/getHrmKQReportInfo`
  - 参数：`typevalue=YYYY-MM&loaddata=1&type=2`
  - 返回：`groupitem1`（应出勤/实际出勤）、`groupitem2`（出差/公出/加班）、`groupitem3`（迟到/早退/旷工/漏签）、`groupitem4`（请假余额）、`groupitem5`。
- **考勤月历**：`POST /api/kq/myattendance/getHrmKQMonthReportInfo`（`typevalue=YYYY-MM&loaddata=1&type=2`）
- **指定日打卡记录**：`POST /api/kq/myattendance/getHrmKQSignInfo`（`date=YYYY-MM-DD`，默认查当前用户）
- **考勤关联流程列表**：`GET /api/hrm/kq/report/getHrmNewWorkflwList`
  - 实测固定映射：`175` 请假申请、`296` 加班申请、`98` 补卡申请、`264` 出差申请、`94` 外出申请。
- **考勤报表权限与查询**：
  - 汇总报表条件：`POST /api/kq/report/getSearchCondition`；数据：`POST /api/kq/report/getKQReport`
  - 每日统计标签：`POST /api/kq/report/detail/getTabs`；数据：`POST /api/kq/report/detail/getKQReportDetail`
  - 原始打卡记录权限：`GET /api/kq/originalpunchrp/getHasRight`（实测 `hasRight=true`）；列表：`POST /api/kq/originalpunchrp/getSearchList`
  - 员工假期余额权限：`GET /api/kq/balanceofleaverp/getHasRight`（实测 `hasRight=true`）；列表：`POST /api/kq/balanceofleaverp/getSearchList`

### 1.2 考勤申请操作规范
- 快捷查询：`python scripts/oa_client.py kq --month YYYY-MM [--date YYYY-MM-DD] [--calendar] [--raw-punch] [--balance]`。
- 统计时标注统计周期与 OA 考勤口径；优先采信服务端状态，不自行将弹性打卡、跨夜班或已批请假判为异常，也不把“加班申请时长”当成“最终核算时长”。
- 所有考勤变更（请假 `175` / 加班 `296` / 补卡 `98` / 出差 `264` / 外出 `94`）均通过对应流程发起，具体字段见 [workflows/attendance.md](workflows/attendance.md)，提交前核对剩余假期或排班打卡记录并等待确认。

---

## 2. 人事与通讯录（菜单 `[5]`）

### 2.1 已验证只读接口
- **当前登录用户基础信息**：`GET /api/portal/user/getCurrentUser`
- **组织/人员树**：`POST /api/hrm/base/getHrmResourceTree`、`POST /api/hrm/base/getHrmSearchTree`、`POST /api/hrm/orgchart/getOrgChartData`
- **在线人员**：`POST /api/hrm/online/getSearchCondition` → `POST /api/hrm/online/getSearchResult`（返回 `sessionkey`，再走 `table/datas`）
- **人员生日**：`POST /api/hrm/birthdayinfo/getSearchCondition` → `POST /api/hrm/birthdayinfo/getSearchResult`
- **我的工资**：
  - 权限与二次密码检查：`POST /api/hrm/finance/getHasRight`、`POST /api/hrm/finance/isNeedSecondPwdVerify`
  - 字段与工资单：`POST /api/hrm/finance/getHrmFinanceFields`、`POST /api/hrm/finance/getHrmResourceSalaryLog`（若需二次密码，停止并提示用户，不得猜测）
- **奖惩考核**：`POST /api/hrm/rewardsrecord/getSearchResult`（返回 `sessionkey`）
- **个税专项附加扣除**：前端路由 `/spa/hrm/static4Tax/index.html#/main/tax/register`（修改与申报属写操作，须人工确认）。

---

## 3. 会议管理与会议室预订（菜单 `[6]`）

### 3.1 实例创建模式（实测）
- 接口：`POST /api/meeting/room/getRoomReportBaseData`
- 实测规则：`onlyFlowCreate=1`、`canQuickCreate=0`、`workflowBaseIds="201"`、`roomConflictType=2`（禁止直调 `/api/meeting/base/newMeeting`，**必须走 `wf=201` 会议室申请流程**）。

### 3.2 全部 19 间会议室台账（实测）

| 楼宇区域 | 会议室 ID (`roomid`) | 会议室名称 | 备注（容量/楼层） |
| :--- | :--- | :--- | :--- |
| 4号楼 | `1` | `4#B101` | 4号楼 1 层，0-16 人 |
| 4号楼 | `20` | `4#B103` | 4号楼 1 层 |
| 4号楼 | `2` | `4#B301` | 4号楼 3 层，0-40 人 |
| 4号楼 | `19` | `4#B303` | 4号楼 3 层 |
| 4号楼 | `4` | `4#B304` | 4号楼 3 层，0-16 人 |
| 4号楼 | `5` | `4#B305` | 4号楼 3 层，0-15 人 |
| 4号楼 | `6` | `4#B306` | 4号楼 3 层，0-16 人 |
| 5号楼 | `12` | `5#500人报告厅` | 5号楼大型报告厅 |
| 5号楼 | `13` | `5#B301` | 5号楼 3 层 |
| 5号楼 | `14` | `5#B302` | 5号楼 3 层 |
| 5号楼 | `15` | `5#B303` | 5号楼 3 层 |
| 5号楼 | `16` | `5#B306` | 5号楼 3 层 |
| 5号楼 | `17` | `5#餐厅` | 5号楼 |
| 5号楼 | `18` | `5#多功能厅` | 5号楼 |
| 湖滨会议中心 | `7` | `湖滨会议中心B101` | 湖滨会议中心 |
| 湖滨会议中心 | `8` | `湖滨会议中心B102` | 湖滨会议中心 |
| 湖滨会议中心 | `9` | `湖滨会议中心B103` | 湖滨会议中心 |
| 湖滨会议中心 | `10` | `湖滨会议中心B104` | 湖滨会议中心 |
| 湖滨会议中心 | `11` | `湖滨会议中心B105` | 湖滨会议中心 |

### 3.3 会议室查询与预订 SOP（高精度标准）
1. **一键查占用与智能排序**：
   ```powershell
   python scripts/oa_client.py rooms --date YYYY-MM-DD --start HH:mm --end HH:mm --attendees N [--building 4号楼] --check-top 2
   ```
   - 底层调用 `getRoomReportBaseData` + `getRoomReportData`，自动按会议 ID 去重半小时槽位，以 `[开始, 结束)` 区间与半小时槽位双重判空。
   - **候选排序规则（严格）**：(1) 严格满足指定楼宇/楼层；(2) 已知容量 ≥ 参会人数；(3) 请求时段全空闲；(4) 优先容量最接近参会人数的会议室，再按服务端顺序稳定选择；(5) 容量未知的会议室仅作后备，不优先于容量已知且合适的会议室。
   - 不可仅凭 `chkRoomCanUse` 的 `isVrmCheck` 单字段下结论，须结合占用表与预检结果共同确认。
2. **加载 `wf=201` 表单与只读预检**：
   - 执行 `python scripts/oa_client.py wf-form --wf 201` 与 `room-precheck --room-id <id> --date YYYY-MM-DD --start HH:mm --end HH:mm --attendees N`；
   - 按 `/meeting/template/MeetingSubmitRequestJs.jsp` 顺序执行只读预检：`customMeetingChk`、`chkRoomAttribute`、`chkroom`、`chkmember`、`chkWPMember`、`chkservice`；
   - **字段填充精度规则**（仅当实时 `loadForm` 仍为 `wf=201` 且字段一致时适用）：
     - 内部会议快速路径：`meetingtype` (`field7513`) = `2`、`hylxld` (`field9223`) = `2`、基础会议服务 = `2`（满足内部会议直接归档出口，无需创建专业会议服务明细行 `detail_2`）；
     - **仅提供参会人数时禁止虚构参会人**：保留服务端默认的当前申请人，同时填写可见参会人数 `chrs` (`field8415`) 与兼容字段 `totalmember`，并在确认摘要中注明“只登记人数，不向其他指定人员发通知”；
     - 若用户明确要求不发提醒，须关闭 `remindImmediately`、`remindBeforeStart`、`remindBeforeEnd` 三个提醒开关。
3. **确认摘要、提交与双重验证**：
   - 先运行 `wf-submit --wf 201 --fields-json - --dry-run` 生成摘要（含实例、会议室、绝对时间、主题、会议/服务类型、参会人数与通知范围、提醒开关、预计直接归档或审批节点）；
   - 获用户明确确认后，提交前再核查一次目标会议室未被抢占；加 `--confirm --pre-update-meeting-ck` 提交（`updateCkIsck` 仅允许在确认后正式提交前调用一次，禁止在只读发现阶段触发）；
   - **双重验证（两项同时满足才报告成功）**：(a) 流程响应 `data.type == "SUCCESS"` 且进入预期节点/归档；(b) 再次查询 `rooms --date YYYY-MM-DD` 确认目标会议室在该时段已出现对应会议 ID、主题与时间。若流程成功但占用表未出现，明确报告“流程已提交、会议资源尚未确认”。
4. **其他只读查询**：
   - 会议日历：`python scripts/oa_client.py meetings --date YYYY-MM-DD`（`POST /api/meeting/calendar/getCalendarList`）
   - 会议搜索条件：`POST /api/meeting/search/getCondition`；列表：`POST /api/meeting/search/getData`
   - 会议任务/决议：`POST /api/meeting/decision/getDecisionData`

---

## 4. 车辆管理与公车申请（菜单 `[144]`）

### 4.1 实测公车台账（长三角物理研究中心有限公司）

| 车辆 ID (`id`) | 车牌与车型 | 车辆类型 | 厂牌型号 | 费用口径 |
| :--- | :--- | :--- | :--- | :--- |
| `1` | `苏D6PG29 轿车` | 公车 (`type=2`) | 帕萨特 | `1.00` |
| `2` | `苏D1Y33F 商务车` | 公车 (`type=2`) | 上汽大通 | `1.00` |

### 4.2 车辆查询与申请 SOP
- **车辆基础配置**：`POST /api/car/view/getCarReportBaseData`（`roomConflictType=2`, 时段 `0-23`）
- **查某日公车占用**：`POST /api/car/view/getCarReportData`（`currentdate=YYYY-MM-DD&bywhat=4`），返回 `cars[]` 与 `datas[]`
- **车辆类型列表**：`GET /api/car/base/getCarTypeListData`
- **车辆审批列表/搜索条件**：`GET /api/car/flow/getCarFlowListCondition`、`GET /api/car/search/getCarSearchListCondition`
- **快捷查询**：`python scripts/oa_client.py cars --date YYYY-MM-DD`
- **发起公车申请**：通过 **`wf=340` 公车申请**（主表 `formtable_main_15`，详见 [workflows/admin.md](workflows/admin.md)），提交前须检查 `/car/template/CarSubmitRequestJs.jsp` 与当日占用，展示摘要并获确认后提交。

---

## 5. 日程管理（菜单 `[140]`）

- **基础配置**：`POST /api/workplan/calendar/getBaseData`
- **我的日程日历**：`POST /api/workplan/calendar/MyCalendar`（返回 `start`, `end`, `events[]`, `workplanNumByDay`）
- **全部日程**：`POST /api/workplan/calendar/AllCalendar`
- **日程类型**：`POST /api/workplan/type/getSelectType`
- **日程搜索**：`POST /api/workplan/search/getCondition` → `POST /api/workplan/search/getlist`
- **写操作边界**：新建日程（`/api/workplan/base/add`）、完成（`finish`）、删除（`delete`）、共享（`/api/workplan/share/*`）均须先向用户展示时间、标题、参与人及通知影响并获确认。

---

## 6. 知识文档与中心公告（菜单 `[2]`、`[-41]` 及门户组件）

### 6.1 实测文档目录树（`GET /api/doc/doccategory/treeNode`）
- `sec_4` **流程附件**
  - `sec_46` 财务类 → `sec_50` 差旅费报销
  - `sec_75` 标准模板
- `sec_5` **门户管理**
  - `sec_9` 公司门户 → `sec_11` 通知公告
- `sec_82` **中心制度**
  - `sec_87` 综合管理
  - `sec_88` 科技投资 → `sec_101` 制度附件
  - `sec_89` 安全
  - `sec_90` 学术与科普
  - `sec_96` 财务
  - `sec_102` 人事
- `sec_97` **中心合同模板**
- `sec_98` **宣传资料**

### 6.2 已验证只读接口
- **知识中心标签与列表**：`GET /api/doc/doccenter/tabInfo`、`POST /api/doc/doccenter/docList`
- **文档搜索**：`GET /api/doc/searchlist/condition` → `POST /api/doc/searchlist/list`（返回 `sessionkey` → `table/datas`）
- **公告与规章制度快捷列表**（均返回 `sessionkey` → `table/datas`）：
  - 顶栏公告：`POST /api/doc/more/list`（`fromwhere=jsonFilter&eid=1&tabid=2`）
  - 门户规章制度：`POST /api/doc/more/list`（`fromwhere=jsonFilter&eid=87&tabid=1`）
  - 门户中心公告：`POST /api/doc/more/list`（`fromwhere=jsonFilter&eid=91&tabid=1`）
- **文档正文与附件详情**：
  - 基本信息：`POST /api/doc/detail/basicInfo`（`id=<docid>`）
  - 正文 HTML：`POST /api/doc/detail/htmlContent`（`id=<docid>`）
  - 附件列表：`POST /api/doc/acc/docAccList`（`id=<docid>`）
  - 版本记录：`POST /api/doc/detail/docVersion`（`id=<docid>`）
- **写操作与下载边界**：新建文档、编辑、移动/复制、共享、订阅变更以及下载受控附件前，均须向用户确认文档 ID、标题、版本、密级与目标路径。
