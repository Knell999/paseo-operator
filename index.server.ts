import type { PluginServerContext } from "@getpaseo/plugin/server";
import { OperatorRuntime } from "./server/runtime";

export default function contribute(server: PluginServerContext) {
  const runtime = new OperatorRuntime(server);
  const started = runtime.start().catch((error) => {
    console.error(`[operator] start failed: ${String(error)}`);
    runtime.noteProblem("start", `플러그인 시작 중 오류: ${String(error)}`);
  });
  return async () => {
    await started;
    await runtime.stop();
  };
}
