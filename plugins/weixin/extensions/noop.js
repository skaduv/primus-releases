// 兼容乾元 0.2.3–0.2.5：旧版薄壳会将纯渠道插件目录登记到 Core settings.json 的 packages，
// 提供空扩展入口避免 Core 启动时把插件根目录当作单文件扩展加载而退出。
export default function () {}
