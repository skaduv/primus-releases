# 建模档案查询中心（合同/项目/资产）与报表中心

本实例的 **合同档案、项目档案、固定资产档案** 均构建在泛微 **建模引擎（Cube / FormMode）** 之上。所有建模查询共享统一接口协议。

## 1. 建模档案通用查询链路（已验证）

> **一键快捷查询**：优先使用 `scripts/oa_client.py cube`（自动检测权限并在无权限时给出替代 `customid` 提示，自动走两段式分页并清洗 HTML）：
> - 付款合同：`python scripts/oa_client.py cube --alias pay-contract` (`customid=34`)
> - 收款合同：`python scripts/oa_client.py cube --alias recv-contract` (`customid=23`)
> - 其他合同：`python scripts/oa_client.py cube --alias other-contract` (`customid=24`)
> - 项目档案：`python scripts/oa_client.py cube --alias projects` (`customid=3`, `viewtype=2`)
> - 项目剩余预算-部门：`python scripts/oa_client.py cube --alias project-budget` (`customid=41`)
> - 知识产权档案：`python scripts/oa_client.py cube --alias ip` (`customid=44`)
> - 项目支出明细-按立项部门：`python scripts/oa_client.py cube --alias project-expense` (`customid=48`)
> - 固定资产档案(OA)：`python scripts/oa_client.py cube --alias assets` (`customid=21`)
> - 查筛选条件与实时权限：`python scripts/oa_client.py cube --id <id> --conditions`

> **权限说明**：下表中的 `permission_denied` 仅代表普通成员账号实测基线；若切换财务/管理员等高权限账号，请用 `--id <id> --conditions` 实时探测，以服务端返回为准。

1. **检查查询条件与权限**：
   ```text
   GET /api/cube/search/condition?customid=<id>
   ```
   若返回 `{"noRight": true}` 表示当前账号无权访问（`permission_denied`）；正常返回 `conditionInfo[]` 筛选字段。
2. **获取列表 `dataKey` 与窗口标题**：
   ```text
   POST /api/cube/search/getList
   customid=<id>[&con_<fieldid>=<筛选值>]
   ```
   返回 `windowTitle` 与 `datas`（即分页表格 `dataKey`）。
3. **拉取总数与分页数据**：
   ```text
   POST /api/ec/dev/table/counts   -> dataKey=<datas>
   POST /api/ec/dev/table/datas    -> dataKey=<datas>&current=1&pageSize=20
   ```
4. **查看单条卡片详情**：根据列表返回的 `数据ID`（`billid`），通过 `/api/formmode/card/right` 与建模卡片接口按权限只读查看；修改/共享/删除均属写操作。

## 2. 全部 12 个建模档案台账明细

### 2.1 合同档案（菜单 `[-7]`）

| 菜单名称 | `customid` | 权限状态 | 实测窗口标题与核心列定义 |
| :--- | :--- | :--- | :--- |
| 查询付款合同档案 | `34` | `available` | **付款合同档案**：建档人、共享人、类型、合同分类、分部编码、分部、合同名称、合同编号、合同类型、是否科研类、签约日期、是否为关联交易、付款合同金额、一级项目名称、项目编号、项目名称、对方单位名称、对方负责人、我方负责人、数据ID |
| 查询收款合同档案 | `23` | `available` | **收款合同档案**（筛选含 `con_8304` 共享人）：合同名称、合同编号、是否科研类、我方负责人、合同类型、所属部门、收款合同金额、签约日期、对方单位名称、独立项目、创建人、共享人、数据ID |
| 查询其他合同档案 | `24` | `available` | **其他合同档案**（筛选含 `con_7103` 建档人）：描述、项目编号、收款合同金额、建档人、共享人、合同名称、合同编号、合同类型、是否科研类、签约日期、是否为关联交易、付款合同金额、一级项目名称、项目名称、对方单位名称、对方负责人、我方负责人、数据ID |
| 劳务费划拨汇总 | `61` | `permission_denied` | 返回 `noRight`，需财务/项目专项授权 |

### 2.2 项目档案（菜单 `[-4]`）

| 菜单名称 | `customid` | 权限状态 | 实测窗口标题与核心列定义 |
| :--- | :--- | :--- | :--- |
| 项目档案查看 | `3` (`viewtype=2`) | `available` | **查看所有项目档案**（筛选含 `con_7071` 参与人员、`con_9279` 预算控制方式）：项目经费、参与人员、项目状态、结题申请、上级项目档案、独立项目、预算控制方式、项目所属分部、首选账户、项目大类、项目编号、项目名称、上级项目编码、上级项目名称、项目说明、发起部门、客商名称、类型、项目开始日期、项目结束日期、数据ID |
| 项目剩余预算-部门 | `41` | `available` | **按部门查看项目剩余预算**：项目编号、项目名称、一级项目编码、一级项目名称、预算总额、预剩余、实剩余、分配额、下级预支出、扣除下级项目金额、下级付款总额、付款合同剩余金额、本级实付、合同总额、项目收入、类型、数据ID |
| 知识产权档案查询 | `44` | `available` | **知识产权档案查询**：国家、知识产权名称、申请号（专利号）、申请日期、授权号、授权日期、知识产权发明人、申请知识产权种类、专利权人、申请人、申请部门、项目负责人、所属项目、代理机构、数据ID |
| 项目支出明细-按立项部门查询 | `48` | `available` | **项目支出明细-按立项部门查询**：链接、费用说明、申请人、申请日期、项目名称、项目编号、类型名称、金额、流程状态、部门、数据ID |
| 项目支出明细 | `45` | `permission_denied` | 返回 `noRight`（全公司口径受限，普通成员请用 `customid=48`） |
| 项目剩余预算 | `70` | `permission_denied` | 返回 `noRight`（全公司口径受限，普通成员请用 `customid=41`） |
| 劳务费划拨 | `61` | `permission_denied` | 同合同菜单 `61`，返回 `noRight` |
| 收款单查询 | `workflow reportid=14` | `permission_denied` | `POST /api/workflow/standCustomReport/getReportCondition` 返回 `noRight` |

### 2.3 固定资产档案（菜单 `[-16]`）

| 菜单名称 | `customid` | 权限状态 | 实测窗口标题与核心列定义 |
| :--- | :--- | :--- | :--- |
| 固定资产档案（OA） | `21` | `available` | **固定资产**（实测 3,273 条台账）：资产类别、固定资产编码、固定资产名称、规格型号、数量、使用人、使用部门、备注、资产照片（未贴标）、资产照片（已贴标）、使用状态、是否已打印、固定资产名称（填）、ERP收货单号、ERP收货单行号、数据ID |
| 固定资产信息（OA-ERP） | `56` | `permission_denied` | 返回 `noRight`（ERP 同步视图受限，请优先使用 `customid=21`） |

## 3. 报表中心（菜单 `[110]`）与数据中心报表

### 3.1 流程报表（`/api/report/workflow/*`）
- 流程量分析：`getWfTypeAnalyseSearchCondition` / `getWfTypeAnalyseCountData` / `getWfTypeAnalyseEchartData`
- 在办流程分析：`getWfDoingAnalyseSearchCondition` / `getWfDoingAnalyseCountData`
- 流程效率分析：`getFlowTimeAnalyseNewCondition` / `getFlowTimeAnalyseNewData`
- 办理效率分析：`getHandleRequestAnalyseCondition` / `getHandleRequestAnalyseData`
- 流程超期分析：`getMOTRSearchCondition` / `getMOTRCountData`
- 办理超期分析：`getMOTPSearchCondition` / `getMOTPCountData`
- 流程办理情况统计表：`getFlowHandleSearchCondition` / `getFlowHandleReportData`
- 自定义报表：`/api/workflow/standCustomReport/getReportList`（按权限返回）

### 3.2 知识报表（`/api/doc/*`）
- 著者文档数量、部门文档数量（`/api/doc/deptDocReport/mostCategory`）、分部文档数量（`/api/doc/subDocStatement/mostCategory`）、文档目录报表（`/api/doc/report/MostDocCategory`）、阅读日志统计（`/api/doc/log/list`）。

### 3.3 人事报表（`/api/hrm/*`）
- 统计子表（个人/工作/自定义）、合同情况（`/api/hrm/Contract/getSearchCondition`）、人员状况（基本/部门/岗位/职务）、变动相关（`/api/hrm/ChangeRp/getSearchCondition`）、工资报表（`/api/hrm/timesalaryrp/*`、`/api/hrm/deptsalaryrp/*`）、招聘管理（`/api/hrm/applyinforp/*`）。

### 3.4 会议报表（`/api/meeting/statistics/*`）
- 会议室报表：`getRoomUsedCondition` / `getRoomUsedData` / `getRoomUsedTable`
- 年度会议统计表：`/api/meeting/report/getReportCondition` / `getReportData`

### 3.5 项目支出汇总表（数据中心 EDC，菜单 `[-71]`）
- 前端路由：`/spa/edc/static4engine/report/engine.html#/edcreportengine/sheetView?id=9d55fc5ad56c44b6b718f6040621ee37`
- 对应接口：`GET /api/edc/report/analysis/sheet?sheetId=9d55fc5ad56c44b6b718f6040621ee37&sheetIndex=0`（注：需满足数据中心权限与上下文参数，普通账号查询项目支出优先使用建模档案 `customid=48` 与预算 `customid=41`）。
