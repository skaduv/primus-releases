# 高德地图

基于高德开放平台官方 MCP Server（`@amap/amap-maps-mcp-server`，ISC 许可）清洗整理为零依赖本地 stdio 服务，直连高德官方 Web 服务 API（`https://restapi.amap.com`），无需额外安装依赖。

## 提供的工具（12 项）

- **地点与坐标**：`maps_geo`（地址转经纬度）、`maps_regeocode`（经纬度转行政区划地址）、`maps_ip_location`（IP 定位）
- **POI 检索**：`maps_text_search`（关键词搜索）、`maps_around_search`（周边搜索）、`maps_search_detail`（POI 详情查询）
- **路径与距离**：`maps_direction_driving`（驾车规划）、`maps_direction_walking`（步行规划）、`maps_direction_transit_integrated`（公交/地铁/火车换乘规划）、`maps_bicycling`（骑行规划）、`maps_distance`（距离测量）
- **天气查询**：`maps_weather`（按城市名称或 adcode 查询天气预报）

## 获取 Key 与安装方式

1. 登录 [高德开放平台控制台](https://console.amap.com/dev/key/app)，进入 **应用管理 → 我的应用 → 创建新应用**。
2. 点击 **添加 Key**，服务平台选择 **Web 服务**（注意不要选 Web 端 JS API）。
3. 在乾元能力中心填写 `AMAP_MAPS_API_KEY` 后点击 **安装**，即可自动完成配置与连接测试。

## 隐私与安全说明

- `AMAP_MAPS_API_KEY` 按能力市场约定以**明文保存在本机**当前用户数据目录中（卸载时一并清除）。
- 所有请求经 HTTPS 直连高德官方接口 `https://restapi.amap.com`，无第三方中转与遥测上报。
