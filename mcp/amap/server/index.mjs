#!/usr/bin/env node
// 高德地图 MCP Server（零依赖本地 stdio 实现，直连高德开放平台 Web 服务 API）。

const SERVER_INFO = { name: "amap-maps", version: "1.0.0" };
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const REQUEST_TIMEOUT_MS = 15_000;
const BASE_URL = "https://restapi.amap.com";

const TOOLS = [
  {
    name: "maps_regeocode",
    description: "将高德经纬度坐标转换为行政区划地址信息",
    inputSchema: {
      type: "object",
      properties: {
        location: { type: "string", description: "经纬度坐标，格式为：经度,纬度" },
      },
      required: ["location"],
    },
  },
  {
    name: "maps_geo",
    description: "将结构化地址或地标名称转换为高德经纬度坐标",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "待解析的结构化地址或地标名称" },
        city: { type: "string", description: "指定查询的城市（可选）" },
      },
      required: ["address"],
    },
  },
  {
    name: "maps_ip_location",
    description: "根据 IP 地址定位所在的省份、城市与区域编码",
    inputSchema: {
      type: "object",
      properties: {
        ip: { type: "string", description: "IPv4 地址" },
      },
      required: ["ip"],
    },
  },
  {
    name: "maps_weather",
    description: "根据城市名称或标准 adcode 查询指定城市的天气预报",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string", description: "城市名称或标准 adcode" },
      },
      required: ["city"],
    },
  },
  {
    name: "maps_search_detail",
    description: "查询关键词搜索或周边搜索返回的 POI ID 详细信息",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "POI ID" },
      },
      required: ["id"],
    },
  },
  {
    name: "maps_bicycling",
    description: "规划 500km 以内的骑行路径方案",
    inputSchema: {
      type: "object",
      properties: {
        origin: { type: "string", description: "起点经纬度，格式为：经度,纬度" },
        destination: { type: "string", description: "终点经纬度，格式为：经度,纬度" },
      },
      required: ["origin", "destination"],
    },
  },
  {
    name: "maps_direction_walking",
    description: "规划 100km 以内的步行路径方案",
    inputSchema: {
      type: "object",
      properties: {
        origin: { type: "string", description: "起点经纬度，格式为：经度,纬度" },
        destination: { type: "string", description: "终点经纬度，格式为：经度,纬度" },
      },
      required: ["origin", "destination"],
    },
  },
  {
    name: "maps_direction_driving",
    description: "规划小客车驾车通勤与出行路径方案",
    inputSchema: {
      type: "object",
      properties: {
        origin: { type: "string", description: "起点经纬度，格式为：经度,纬度" },
        destination: { type: "string", description: "终点经纬度，格式为：经度,纬度" },
      },
      required: ["origin", "destination"],
    },
  },
  {
    name: "maps_direction_transit_integrated",
    description: "规划公交、地铁及跨城火车综合公共交通路径方案",
    inputSchema: {
      type: "object",
      properties: {
        origin: { type: "string", description: "起点经纬度，格式为：经度,纬度" },
        destination: { type: "string", description: "终点经纬度，格式为：经度,纬度" },
        city: { type: "string", description: "起点城市名称或城市编码" },
        cityd: { type: "string", description: "终点城市名称或城市编码" },
      },
      required: ["origin", "destination", "city", "cityd"],
    },
  },
  {
    name: "maps_distance",
    description: "测量起点与终点经纬度之间的驾车、步行或直线距离",
    inputSchema: {
      type: "object",
      properties: {
        origins: {
          type: "string",
          description: "起点经纬度，多个坐标用 | 分隔，如 120.1,30.2|120.2,30.3",
        },
        destination: { type: "string", description: "终点经纬度，格式为：经度,纬度" },
        type: {
          type: "string",
          description: "距离类型：1 驾车距离（默认），0 直线距离，3 步行距离",
        },
      },
      required: ["origins", "destination"],
    },
  },
  {
    name: "maps_text_search",
    description: "按关键词搜索相关的 POI 地点信息",
    inputSchema: {
      type: "object",
      properties: {
        keywords: { type: "string", description: "搜索关键词" },
        city: { type: "string", description: "查询城市（可选）" },
        types: { type: "string", description: "POI 类型编码或名称（可选）" },
        citylimit: { type: "string", description: "是否仅返回指定城市数据，true 或 false（可选）" },
      },
      required: ["keywords"],
    },
  },
  {
    name: "maps_around_search",
    description: "以中心点经纬度为圆心搜索指定半径范围内的周边 POI",
    inputSchema: {
      type: "object",
      properties: {
        location: { type: "string", description: "中心点经纬度，格式为：经度,纬度" },
        keywords: { type: "string", description: "搜索关键词（可选）" },
        radius: { type: "string", description: "搜索半径（米，默认 1000）" },
      },
      required: ["location"],
    },
  },
];

function textResult(data, isError = false) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }], isError };
}

function getApiKey() {
  return (process.env.AMAP_MAPS_API_KEY ?? "").trim();
}

async function amapRequest(path, params) {
  const key = getApiKey();
  if (!key) {
    throw new Error("未配置 AMAP_MAPS_API_KEY，请先在能力中心填写高德 Web 服务 Key。");
  }
  const url = new URL(path, BASE_URL);
  url.searchParams.set("key", key);
  url.searchParams.set("source", "ts_mcp");
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v) !== "") {
      url.searchParams.set(k, String(v));
    }
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`高德接口请求失败：HTTP ${response.status}`);
  }
  return await response.json();
}

function checkV3Status(data, label) {
  if (data?.status !== "1") {
    return textResult(`${label}失败：${data?.info || data?.infocode || "未知错误"}`, true);
  }
  return null;
}

function mapSteps(steps) {
  return (steps ?? []).map((step) => ({
    instruction: step.instruction,
    road: step.road,
    distance: step.distance,
    orientation: step.orientation,
    duration: step.duration,
  }));
}

function mapPois(pois) {
  return (pois ?? []).map((poi) => ({
    id: poi.id,
    name: poi.name,
    address: poi.address,
    location: poi.location,
    typecode: poi.typecode,
    photos: poi.photos?.length ? poi.photos[0] : undefined,
  }));
}

async function callTool(name, args = {}) {
  const params = args && typeof args === "object" ? args : {};
  switch (name) {
    case "maps_regeocode": {
      const data = await amapRequest("/v3/geocode/regeo", { location: params.location });
      const err = checkV3Status(data, "逆地理编码");
      if (err) return err;
      const comp = data.regeocode?.addressComponent ?? {};
      return textResult({
        formatted_address: data.regeocode?.formatted_address,
        province: comp.province,
        city: comp.city,
        district: comp.district,
        township: comp.township,
      });
    }
    case "maps_geo": {
      const data = await amapRequest("/v3/geocode/geo", {
        address: params.address,
        city: params.city,
      });
      const err = checkV3Status(data, "地理编码");
      if (err) return err;
      const results = (data.geocodes ?? []).map((g) => ({
        country: g.country,
        province: g.province,
        city: g.city,
        citycode: g.citycode,
        district: g.district,
        street: g.street,
        number: g.number,
        adcode: g.adcode,
        location: g.location,
        level: g.level,
      }));
      return textResult({ results });
    }
    case "maps_ip_location": {
      const data = await amapRequest("/v3/ip", { ip: params.ip });
      const err = checkV3Status(data, "IP 定位");
      if (err) return err;
      return textResult({
        province: data.province,
        city: data.city,
        adcode: data.adcode,
        rectangle: data.rectangle,
      });
    }
    case "maps_weather": {
      const data = await amapRequest("/v3/weather/weatherInfo", {
        city: params.city,
        extensions: "all",
      });
      const err = checkV3Status(data, "天气查询");
      if (err) return err;
      const first = data.forecasts?.[0];
      if (!first) return textResult("未查到对应城市的天气预报数据", true);
      return textResult({ city: first.city, adcode: first.adcode, forecasts: first.casts ?? [] });
    }
    case "maps_search_detail": {
      const data = await amapRequest("/v3/place/detail", { id: params.id });
      const err = checkV3Status(data, "POI 详情查询");
      if (err) return err;
      const poi = data.pois?.[0];
      if (!poi) return textResult("未找到对应的 POI 详情", true);
      return textResult({
        id: poi.id,
        name: poi.name,
        location: poi.location,
        address: poi.address,
        business_area: poi.business_area,
        city: poi.cityname,
        type: poi.type,
        alias: poi.alias,
        photos: poi.photos?.length ? poi.photos[0] : undefined,
        ...(poi.biz_ext && typeof poi.biz_ext === "object" ? poi.biz_ext : {}),
      });
    }
    case "maps_bicycling": {
      const data = await amapRequest("/v4/direction/bicycling", {
        origin: params.origin,
        destination: params.destination,
      });
      if (data?.errcode !== 0) {
        return textResult(`骑行路径规划失败：${data?.errmsg || data?.errdetail || "未知错误"}`, true);
      }
      return textResult({
        origin: data.data?.origin,
        destination: data.data?.destination,
        paths: (data.data?.paths ?? []).map((p) => ({
          distance: p.distance,
          duration: p.duration,
          steps: mapSteps(p.steps),
        })),
      });
    }
    case "maps_direction_walking": {
      const data = await amapRequest("/v3/direction/walking", {
        origin: params.origin,
        destination: params.destination,
      });
      const err = checkV3Status(data, "步行路径规划");
      if (err) return err;
      return textResult({
        route: {
          origin: data.route?.origin,
          destination: data.route?.destination,
          paths: (data.route?.paths ?? []).map((p) => ({
            distance: p.distance,
            duration: p.duration,
            steps: mapSteps(p.steps),
          })),
        },
      });
    }
    case "maps_direction_driving": {
      const data = await amapRequest("/v3/direction/driving", {
        origin: params.origin,
        destination: params.destination,
      });
      const err = checkV3Status(data, "驾车路径规划");
      if (err) return err;
      return textResult({
        route: {
          origin: data.route?.origin,
          destination: data.route?.destination,
          paths: (data.route?.paths ?? []).map((p) => ({
            distance: p.distance,
            duration: p.duration,
            steps: mapSteps(p.steps),
          })),
        },
      });
    }
    case "maps_direction_transit_integrated": {
      const data = await amapRequest("/v3/direction/transit/integrated", {
        origin: params.origin,
        destination: params.destination,
        city: params.city ?? "",
        cityd: params.cityd ?? "",
      });
      const err = checkV3Status(data, "公交路径规划");
      if (err) return err;
      return textResult({
        route: {
          origin: data.route?.origin,
          destination: data.route?.destination,
          distance: data.route?.distance,
          transits: (data.route?.transits ?? []).map((tr) => ({
            duration: tr.duration,
            walking_distance: tr.walking_distance,
            segments: (tr.segments ?? []).map((seg) => ({
              walking: seg.walking
                ? {
                    origin: seg.walking.origin,
                    destination: seg.walking.destination,
                    distance: seg.walking.distance,
                    duration: seg.walking.duration,
                    steps: (seg.walking.steps ?? []).map((s) => ({
                      instruction: s.instruction,
                      road: s.road,
                      distance: s.distance,
                      action: s.action,
                      assistant_action: s.assistant_action,
                    })),
                  }
                : undefined,
              bus: {
                buslines: (seg.bus?.buslines ?? []).map((line) => ({
                  name: line.name,
                  departure_stop: { name: line.departure_stop?.name },
                  arrival_stop: { name: line.arrival_stop?.name },
                  distance: line.distance,
                  duration: line.duration,
                  via_stops: (line.via_stops ?? []).map((v) => ({ name: v.name })),
                })),
              },
              entrance: seg.entrance ? { name: seg.entrance.name } : undefined,
              exit: seg.exit ? { name: seg.exit.name } : undefined,
              railway: seg.railway ? { name: seg.railway.name, trip: seg.railway.trip } : undefined,
            })),
          })),
        },
      });
    }
    case "maps_distance": {
      const data = await amapRequest("/v3/distance", {
        origins: params.origins,
        destination: params.destination,
        type: params.type ?? "1",
      });
      const err = checkV3Status(data, "距离测量");
      if (err) return err;
      return textResult({
        results: (data.results ?? []).map((r) => ({
          origin_id: r.origin_id,
          dest_id: r.dest_id,
          distance: r.distance,
          duration: r.duration,
        })),
      });
    }
    case "maps_text_search": {
      const data = await amapRequest("/v3/place/text", {
        keywords: params.keywords,
        city: params.city,
        types: params.types,
        citylimit: params.citylimit,
      });
      const err = checkV3Status(data, "关键词搜索");
      if (err) return err;
      return textResult({
        suggestion: {
          keywords: data.suggestion?.keywords ?? [],
          cities: (data.suggestion?.cities ?? []).map((c) => ({ name: c.name })),
        },
        pois: mapPois(data.pois),
      });
    }
    case "maps_around_search": {
      const data = await amapRequest("/v3/place/around", {
        location: params.location,
        radius: params.radius ?? "1000",
        keywords: params.keywords,
      });
      const err = checkV3Status(data, "周边搜索");
      if (err) return err;
      return textResult({ pois: mapPois(data.pois) });
    }
    default:
      return textResult(`未知工具：${name}`, true);
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") return;
  const hasId = msg.id !== undefined && msg.id !== null;
  if (typeof msg.method !== "string") return;

  if (msg.method === "initialize") {
    const requested = typeof msg.params?.protocolVersion === "string"
      ? msg.params.protocolVersion
      : DEFAULT_PROTOCOL_VERSION;
    if (hasId) {
      send({
        id: msg.id,
        result: {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
    }
    return;
  }

  if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
    return;
  }

  if (msg.method === "ping") {
    if (hasId) send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === "tools/list") {
    if (hasId) send({ id: msg.id, result: { tools: TOOLS } });
    return;
  }

  if (msg.method === "tools/call") {
    if (!hasId) return;
    try {
      const result = await callTool(msg.params?.name, msg.params?.arguments);
      send({ id: msg.id, result });
    } catch (error) {
      send({
        id: msg.id,
        result: textResult(error instanceof Error ? error.message : String(error), true),
      });
    }
    return;
  }

  if (hasId) {
    send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, idx).replace(/\r$/, "").trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      void handleMessage(msg);
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
