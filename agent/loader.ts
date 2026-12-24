import { packages } from "./catalog.ts";

export default async function (pi: any) {
  for (const item of packages) {
    try {
      const loaded = await item.load();
      const factory = loaded?.default ?? loaded;
      if (typeof factory !== "function") throw new Error("扩展没有导出默认初始化函数");
      await factory(pi);
    } catch (error) {
      const message = `${item.name} 初始化失败。${error instanceof Error ? error.message : String(error)}`;
      console.error(`[Pi 扩展管理器] ${message}`);
      pi.on("session_start", async (_event: any, ctx: any) => ctx.ui.notify(message, "error"));
    }
  }
}
