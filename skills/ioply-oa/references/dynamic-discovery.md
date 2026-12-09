# 动态发现与未收录能力扩展手册

本技能已固化的 16 个前台模块、53 条流程、12 个建模档案与快捷别名属于**高速捷径，而非能力上限**。当遇到以下场景时，严格遵循**“实时发现优先、不盲猜接口、不启浏览器”**原则动态适配：

- OA 新增了审批流程、调整了已有表单字段/下拉选项/联动规则；
- 账号权限提升后出现了新菜单、新建模档案 `customid`、自定义报表或后台功能；
- 用户查询本手册尚未显式列举的模块（如邮件、协作、签章管理、个人云盘、统计报表、自定义脚本校验等）。

---

## 1. 四类常见未知场景的秒级适配路径

### 场景 A：未收录的新流程，或表单字段已变更
永远以实时服务端返回为准，直接复用通用流程引擎命令（不限 53 条目录）：
```powershell
$OA = "<本技能目录>\scripts\oa_client.py"
python $OA wf-list --search 关键词               # 1. 实时解析真实 workflowid（禁止凭名称猜 ID）
python $OA wf-form --wf <新id>                   # 2. 实时拉取最新主表/明细表字段、枚举、按钮与二次认证
# 3. 如有自定义前置校验脚本，用 discover --mode probe 静态读取校验逻辑
# 4. 用 wf-submit --wf <新id> --fields-json - --dry-run 预演校验并生成确认摘要
```

### 场景 B：未收录的建模档案（Cube）或自定义报表
```powershell
python $OA discover --mode menus --search 关键词  # 1. 从实时前台菜单提取路由与 customid / reportid
python $OA cube --id <新customid> --conditions   # 2. 探测当前账号实时权限与筛选字段 (con_<fieldid>)
python $OA cube --id <新customid> --page-size 20 # 3. 直接拉取清洗后的两段式分页表
```

### 场景 C：未收录的前台业务模块（邮件 / 协作 / 签章 / 云盘 / 新模块）
按“菜单 → 模块清单 → 静态资源提取 → 最小只读验证”四步执行：
1. **查实时菜单与路由**：`python $OA discover --mode menus --search <关键词>`（同步可查 `discover --mode quick-search`）；
2. **查 SPA 前端入口**：`python $OA discover --mode modules --search <关键词>`（检索 `/spa/moduleConfig.js`）；
3. **静态提取同源 API 线索**：`python $OA discover --mode probe --path <入口HTML或JS路径> [--search <关键词>]`（自动抽取 `/api/...` 路径、关联脚本与上下文片段）；
4. **最小范围只读调用**：`python $OA api --method GET|POST --path /api/... --params-json '{}' [--table]`（加 `--table` 自动兼容泛微两段式分页与 HTML 清洗；用列表/详情/总数交叉验证，口径不一致时停止推断）。

### 场景 D：动态读取流程自定义前置校验脚本（JSP / JS）
对带定制脚本的流程（如考勤 5 流程、公车 `CarSubmitRequestJs.jsp` 或新增脚本流程），可直接读取同源脚本核对校验条件：
```powershell
python $OA discover --mode probe --path /car/template/CarSubmitRequestJs.jsp
python $OA api --method GET --path /car/template/CarSubmitRequestJs.jsp --raw-text
```

---

## 2. 能力判定与边界原则

对任意新发现的模块/接口，回答时统一按以下五级状态判定：

| 状态 | 含义与处理方式 |
| :--- | :--- |
| `available` | 接口与返回已验证，当前账号有权限，可直接提供结果 |
| `read_only` | 已验证只读查询，但写接口未验证安全链路，禁止直接猜测写入 |
| `permission_denied` | 入口存在但服务端返回 `noRight` / 无权访问，尝试推荐同口径替代入口 |
| `not_found` | 当前实例菜单与前端资源均未发现该能力 |
| `needs_user_action` | 依赖混淆无法还原的交互逻辑、跨域第三方页、验证码、CA/电子签名或人工选人，停止并交由用户 |

**三条铁律**：
1. **只读发现自动执行，写接口严禁盲测**：禁止通过提交虚假数据、创建草稿或删除测试记录来试探接口。
2. **绝不跨源，绝不切浏览器**：若菜单跳转到第三方跨域系统或需交互式浏览器验证，报告边界并停下，不传递 OA 凭据。
3. **热更新沉淀**：若多次用到某个新发现的稳定接口或建模 `customid`，可直接增量补充到 `scripts/oa_client.py` 与对应手册，持续扩展技能能力面。
