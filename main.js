const { createManager, resolveToolchain, runNpm } = require("./manager.js");

let manager;
let cachedPath;
let cachedToolchain;
async function toolchain() {
  const settings = await pi.plugin.getSettings();
  const npmPath = settings.npmPath || "";
  if (!cachedToolchain || npmPath !== cachedPath) {
    cachedToolchain = await resolveToolchain(npmPath);
    cachedPath = npmPath;
  }
  return cachedToolchain;
}

async function onLoad() {
  manager = createManager({
    pluginDir: __dirname,
    dataDir: await pi.plugin.getDataPath(),
    execNpm: async (args, cwd) => runNpm(await toolchain(), args, cwd),
  });
  await manager.initialize();
  await pi.commands.register({
    id: "pi-extension-manager.open",
    title: "打开 Pi 扩展管理器",
    keywords: ["npm", "extensions", "扩展", "安装", "更新"],
    run: () => pi.ui.openPanel({ title: "Pi 扩展管理器" }),
  });
}

async function onPanelInvoke(channel, payload) {
  if (!manager) throw new Error("扩展管理器尚未初始化");
  if (channel === "manager.status") {
    let runtime;
    try { runtime = await toolchain(); }
    catch (error) { runtime = { error: error.message }; }
    return { ...manager.status(), runtime };
  }
  if (channel === "manager.install") return manager.start("install", payload);
  if (channel === "manager.update") return manager.start("update", payload);
  if (channel === "manager.check") return manager.start("check", payload);
  if (channel === "manager.uninstall") return manager.start("uninstall", payload);
  throw new Error("不支持的面板操作");
}

async function onUnload() {
  manager?.stop();
  await pi.commands.unregister("pi-extension-manager.open");
}

module.exports = { onLoad, onUnload, onPanelInvoke };
