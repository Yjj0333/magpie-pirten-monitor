// Magpie 在插件载入及 options.set 后调用主入口；半自动确认因此无需等待下一条模型请求。
import { updatePirtenMonitorOptions } from "./pirten.hooks.mjs";

export default async function pirtenMonitorMain(_input, options = {}) {
  updatePirtenMonitorOptions(options);
  return {};
}
