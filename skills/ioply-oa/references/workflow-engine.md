# 流程引擎操作手册与 53 条流程总目录

本实例所有核心业务审批均通过泛微流程引擎运转，共开放 **8 大类、53 条可新建流程**。

## 1. 流程查询与待办/已办/我的请求 SOP

> **快捷执行**：优先使用 `scripts/oa_client.py`：
> - 可新建流程：`python scripts/oa_client.py wf-list [--search 关键词]`
> - 待办统计：`python scripts/oa_client.py wf-counts`
> - 列表直查：`python scripts/oa_client.py wf-tasks --scope doing|done|mine|attention|supervise --page-size 20`（自动过滤隐藏噪音列、清洗 HTML，并保留 `_requestid` / `_workflowid` / `_nodeid`）

### 1.1 获取可新建流程目录
```text
GET /api/workflow/createreq/wfinfo?needall=1&menuIds=1,12&tabkey=1
```
返回 `datas[].wfbeans[]`，包含各分类下当前账号有权发起的 `id`（`workflowid`）、`name`、`spell`。

### 1.2 查询待办 / 已办 / 我的请求列表
1. 获取待办统计摘要（含分类计数）：
   ```text
   POST /api/workflow/reqlist/doingCountInfo
   ```
2. 获取分页会话 Key：
   ```text
   POST /api/workflow/reqlist/splitPageKey
   viewScope=doing   # 可选: doing(待办) | done(已办) | mine(我的请求)
   ```
   可选筛选条件可先从 `POST /api/workflow/reqlist/getWfListParams` 获取。
3. 查询总数与明细：
   ```text
   POST /api/ec/dev/table/counts   -> dataKey=<sessionkey>
   POST /api/ec/dev/table/datas    -> dataKey=<sessionkey>&current=1&pageSize=20
   ```
   返回核心列：`requestname`（流程标题）、`workflowid`（所属路径）、`creater`（创建人）、`createdate`（创建日期）、`requestlevel`（紧急程度）、`receivedate`（接收日期）、`currentnodeid`（当前节点）、`status`（当前状况）、`unoperators`（未操作者）、`requestmark`（流程编号），隐藏字段 `randomField2` 为 `requestid`、`randomField0` 为 `workflowid`、`randomField3` 为 `nodeid`。

### 1.3 关注事宜与流程督办
- 关注条件：`GET /api/workflow/requestAttention/getCondition`，列表 Key：`POST /api/workflow/requestAttention/getSessionkey`
- 督办条件：`POST /api/workflow/supervise/getConditionInfo`，列表 Key：`POST /api/workflow/supervise/getSessionkey`

## 2. 发起新申请标准流程（严格 6 步）

1. **定位流程**：按下方总目录定位真实 `workflowid`，并通过 `python scripts/oa_client.py local-wf --id <id>`（0 网络）或读取对应分类手册 `references/workflows/<category>.md` 确认字段与枚举值。
2. **只读加载表单与可用操作**（一键执行）：
   ```powershell
   python scripts/oa_client.py wf-form --wf <id>
   ```
   该命令自动联动三个接口：
   - `POST /api/workflow/reqform/loadForm`（`workflowid=<id>&requestid=-1&iscreate=1&isagent=0&nodeid=`）：读取最新 `params`（含 `formid`、`nodeid`、`submitParams`、`signatureAttributesStr`、`signatureSecretKey`）、`maindata`（服务端预填默认值，不得随意覆盖只读字段）、`tableInfo.main.fieldinfomap`、`tableInfo.detail_*` 与 `linkageCfg`。
   - `POST /api/workflow/reqform/rightMenu`：**必须携带 `loadForm.params` 中的全部标量公共参数**（仅传 `workflowid/requestid/nodeid` 会返回空菜单或权限校验失败）。
   - `POST /api/workflow/secondauth/getSecondAuthConfig`（`workflowid`、`nodeid`、`requestid=-1`）：检查 `isEnableAuth == 1` 或 `isEnableProtect == 1`（实测 53 条流程起草节点均未开启强制二次认证，审批节点须实时核查）。
3. **提前校验出口与特殊预提交脚本（7 条脚本流程）**：
   - 提交前须确认所填字段满足至少一条节点出口条件，禁止用生产提交试探出口；
   - `wf=201 会议室申请`：先跑 `python scripts/oa_client.py rooms ... --check-top 2` 与 `room-precheck`，并遵循 `daily-modules.md` 第 3 节完整预检与快速路径；
   - `wf=340 公车申请`：先跑 `python scripts/oa_client.py cars --date YYYY-MM-DD` 并按 `/car/template/CarSubmitRequestJs.jsp` 核验车辆占用；
   - `wf=175/296/98/264/94`（考勤 5 流程）：按对应 `HrmCustom*_e9.jsp` 及考勤时长/余额规则校验日期与工时。
4. **本地预演校验并生成待提交摘要（Dry-Run）**：
   ```powershell
   @'
   {"field7514": "例会", "field7513": "2", ...}
   '@ | python scripts/oa_client.py wf-submit --wf <id> --fields-json - --dry-run
   ```
   向用户展示目标实例、流程名称、主表所有关键字段、明细表每一行、附件清单、缺失必填检查结果及预计审批流向；**未经用户明确确认严禁加 `--confirm`**。
5. **获确认后刷新令牌并正式提交**：
   - 将 `--dry-run` 改为 `--confirm`（脚本会自动重新 `loadForm` 刷新动态令牌与签名，按 `generateFormData` 规则序列化：浏览按钮 `161/162` 同步携带 `field<id>` 与 `field<id>name`，明细表携带 `field<id>_<rowIdx>` 与 `nodesnum<idx>`/`indexnum<idx>`/`submitdtlid<idx>`/`deldtlid<idx>`，最后 `POST /api/workflow/reqform/requestOperation` `src=submit`）。
   - 若 `wf=201` 且脚本启用 `updateCkIsck`，仅在用户确认后提交时加 `--pre-update-meeting-ck`。
6. **异常恢复与双重验证**：
   - 若返回 `data.type == "FAILD"` 且 `resultInfo.requestid > 0`，说明未流转但已生成草稿：须向用户说明草稿编号，用 `--req <created_requestid>` 重新加载并在同一单据上修正（仅限已确认范围），**严禁再以 `requestid=-1` 重复新建**。
   - 提交成功后核查流程节点/归档状态；会议室/公车等资源类流程还须二次查询占用表确认资源已生效。

## 3. 处理已有待办审批 SOP

1. 运行 `python scripts/oa_client.py wf-tasks --scope doing` 定位 `_requestid`、`_workflowid`、`_nodeid` 与当前节点名称；
2. 运行 `python scripts/oa_client.py wf-form --wf <wfid> --req <reqid> --node <nodeid>` 只读加载单据详情、审批日志（`getRequestLogList`）、可用操作按钮（`rightMenu`）与二次认证配置；退回场景可补充调用 `POST /api/workflow/reqform/judgeRejectWay`；
3. 逐项向用户展示单据编号、标题、申请人、关键金额/明细、已有审批意见与拟执行动作（同意 `src=submit` / 退回 `src=reject` / 转发 `batchForward` / 撤回 `requestWithdraw` / 收回 `doTakeBack`）；
4. 获得用户明确确认后方可执行；遇到需要人工指定下一节点操作者或二次认证（`isEnableAuth=1`）时立即暂停交由用户。

## 4. 全量 53 条可发起审批流程总目录

详细字段定义已按 8 大类拆分为轻量手册（或直接执行 `python scripts/oa_client.py local-wf --id <workflowid>` 瞬时提取单条定义）：
- 合同类(6) → [workflows/contract.md](workflows/contract.md)
- 财务类(12) → [workflows/finance.md](workflows/finance.md)
- 项目类(9) → [workflows/project.md](workflows/project.md)
- 工会类(1) → [workflows/union.md](workflows/union.md)
- 人事类(4) → [workflows/hr.md](workflows/hr.md)
- 行政类(13) → [workflows/admin.md](workflows/admin.md)
- 考勤类(5) → [workflows/attendance.md](workflows/attendance.md)
- 固定资产(3) → [workflows/asset.md](workflows/asset.md)

| 分类 | workflowid | 流程名称 | formid | 起始节点 | 主表字段(必填) | 明细表 | 联动/特殊脚本 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 合同类 | `335` | 采购申请 | `-47` | `4123` | 40 (11) | 1 | 公式(3); 显隐(4) |
| 合同类 | `336` | 付款合同审批 | `-56` | `4136` | 72 (15) | 2 | 公式(3); 显隐(4) |
| 合同类 | `337` | 收款合同审批 | `-132` | `4154` | 73 (17) | 3 | 公式(3); 显隐(10) |
| 合同类 | `347` | 其他类合同审批 | `-53` | `4266` | 47 (10) | 0 | 公式(3); 显隐(3) |
| 合同类 | `161` | 客商新增申请 | `-114` | `1151` | 16 (1) | 2 | 公式(3); 显隐(3) |
| 合同类 | `66` | 物料新增申请 | `-100` | `337` | 13 (1) | 1 | 公式(3); 显隐(3) |
| 人事类 | `274` | 员工培训申请 | `-26` | `3443` | 20 (9) | 0 | 公式(3) |
| 人事类 | `281` | 招聘需求 | `-10` | `3505` | 28 (10) | 0 | 公式(3); 显隐(1) |
| 人事类 | `276` | 转正申请 | `-19` | `3458` | 22 (2) | 0 | 公式(3) |
| 人事类 | `300` | 离职申请 | `-22` | `3755` | 21 (2) | 0 | 公式(3); 显隐(1) |
| 行政类 | `339` | 非固资类验收单 | `-166` | `4202` | 36 (6) | 3 | 公式(3); 显隐(5) |
| 行政类 | `164` | 用印申请 | `-7` | `1180` | 22 (8) | 0 | 公式(3); 显隐(3) |
| 行政类 | `201` | 会议室申请 | `-98` | `1525` | 57 (8) | 2 | 脚本:`MeetingSubmitRequestJs.jsp`; 公式(3); 显隐(2) |
| 行政类 | `340` | 公车申请 | `-15` | `4208` | 23 (3) | 1 | 脚本:`CarSubmitRequestJs.jsp`; 公式(3) |
| 行政类 | `242` | 物流申请 | `-8` | `2997` | 12 (1) | 0 | 公式(3) |
| 行政类 | `346` | 系统权限申请 | `-133` | `4257` | 22 (2) | 4 | 公式(3); 显隐(10) |
| 行政类 | `253` | 事故报告 | `-174` | `3175` | 17 (3) | 0 | 公式(3) |
| 行政类 | `342` | 信息系统变更申请 | `-18` | `4222` | 23 (1) | 5 | 公式(3); 显隐(1) |
| 行政类 | `13` | 住宿申请 | `-11` | `53` | 23 (13) | 0 | 公式(3); 显隐(1) |
| 行政类 | `343` | 接待申请 | `-13` | `4230` | 24 (5) | 2 | 公式(3); 显隐(2) |
| 行政类 | `344` | 维修施工改造申请表 | `-12` | `4237` | 32 (11) | 0 | 公式(3); 显隐(1) |
| 行政类 | `19` | 通用审批 | `-17` | `82` | 14 (2) | 0 | 公式(3) |
| 行政类 | `93` | 会议申请 | `-116` | `515` | 16 (5) | 0 | 公式(3) |
| 财务类 | `331` | 各部门预算填写 | `-185` | `4098` | 12 (0) | 3 | 公式(3) |
| 财务类 | `325` | 付款申请 | `-52` | `4019` | 117 (13) | 2 | 公式(3); 显隐(3) |
| 财务类 | `327` | 日常报销 | `-25` | `4051` | 71 (4) | 5 | 公式(3); 显隐(4) |
| 财务类 | `309` | 差旅费报销 | `-21` | `3875` | 86 (5) | 3 | 公式(3); 显隐(3) |
| 财务类 | `310` | 重要费用付款审批 | `-30` | `3891` | 30 (1) | 1 | 公式(3); 显隐(2) |
| 财务类 | `292` | 重要费用付款-子流程-收入项目合同比例划分 | `-149` | `3649` | 16 (0) | 1 | 公式(3) |
| 财务类 | `302` | 收款单 | `-46` | `3771` | 30 (7) | 0 | 公式(3); 显隐(2) |
| 财务类 | `324` | 开票申请 | `-29` | `4009` | 43 (8) | 2 | 公式(3); 显隐(6) |
| 财务类 | `311` | 备用金申请 | `-40` | `3903` | 27 (6) | 0 | 公式(3) |
| 财务类 | `73` | 多项目申请 | `-118` | `377` | 12 (1) | 1 | 公式(3) |
| 财务类 | `208` | 收入合同人员劳务费划拨单 | `-164` | `2574` | 18 (3) | 1 | 公式(3) |
| 财务类 | `291` | 项目经费划拨单 | `-152` | `3646` | 21 (3) | 1 | 公式(3) |
| 项目类 | `266` | 绩效、奖金、税金经费划拨单 | `-160` | `3341` | 18 (1) | 5 | 公式(3); 显隐(2) |
| 项目类 | `286` | 项目立项 | `-54` | `3580` | 59 (22) | 3 | 公式(3); 显隐(4) |
| 项目类 | `256` | 项目信息变更 | `-60` | `3220` | 34 (4) | 0 | 公式(3) |
| 项目类 | `268` | 一级项目预算变更 | `-120` | `3361` | 53 (4) | 1 | 公式(3); 显隐(2) |
| 项目类 | `269` | 二、三级项目预算变更 | `-59` | `3373` | 52 (3) | 1 | 公式(3); 显隐(3) |
| 项目类 | `183` | 人员劳务费百分比变更 | `-137` | `1388` | 13 (1) | 2 | 公式(3); 显隐(1) |
| 项目类 | `326` | 项目剩余经费结转单 | `-154` | `4037` | 99 (4) | 3 | 公式(3); 显隐(3) |
| 项目类 | `101` | 知识产权申请 | `-55` | `563` | 18 (2) | 3 | 公式(3); 显隐(3) |
| 项目类 | `273` | 科研项目结题验收申请 | `-123` | `3426` | 94 (29) | 12 | 公式(3); 显隐(4) |
| 考勤类 | `175` | 请假申请 | `-27` | `1301` | 19 (7) | 1 | 脚本:`HrmCustomLeave_e9.jsp`; 公式(3) |
| 考勤类 | `296` | 加班申请 | `-28` | `3706` | 20 (7) | 1 | 脚本:`HrmCustomOvertime_e9.jsp`; 公式(3) |
| 考勤类 | `98` | 补卡申请 | `-42` | `543` | 13 (2) | 1 | 脚本:`HrmCustomCard_e9.jsp`; 公式(3) |
| 考勤类 | `264` | 出差申请 | `-31` | `3321` | 17 (2) | 1 | 脚本:`HrmCustomEvection_e9.jsp`; 公式(3) |
| 考勤类 | `94` | 外出申请 | `-41` | `520` | 16 (5) | 0 | 脚本:`HrmCustomOut_e9.jsp`; 公式(3) |
| 固定资产 | `315` | 固定资产验收 | `-49` | `3941` | 37 (5) | 3 | 公式(3); 显隐(4) |
| 固定资产 | `241` | 固定资产转移申请 | `-170` | `2984` | 36 (5) | 1 | 公式(3) |
| 固定资产 | `227` | 固定资产处置申报 | `-51` | `2792` | 31 (4) | 2 | 公式(3) |
| 工会类 | `155` | 工会付款申请 | `-52` | `1080` | 117 (8) | 2 | 公式(3) |
