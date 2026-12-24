const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { parseSpec, compareVersions, extensionEntries, createManager, safeError, resolveToolchain, runNpm } = require("../manager.js");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "pi-ext-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, dataDir: path.join(root, "data"), pluginDir: path.join(root, "plugin") };
}
async function put(file, text) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); }
function fakeNpm() {
  let version = "1.0.0", failure = false;
  const calls = [];
  return {
    calls,
    version: value => { version = value; },
    fail: value => { failure = value; },
    exec: async (args, cwd) => {
      calls.push(args);
      if (failure) throw new Error("模拟网络错误");
      const parsed = parseSpec(args[1]);
      const selected = parsed.version === "latest" ? version : parsed.version;
      const pkg = { name: parsed.name, version: selected, description: "测试扩展", pi: { extensions: ["./extensions/*.js"] } };
      if (args[0] === "view") return JSON.stringify(pkg);
      assert.equal(args[0], "install");
      const target = path.join(cwd, "node_modules", parsed.name);
      await put(path.join(target, "package.json"), JSON.stringify(pkg));
      await put(path.join(target, "extensions/main.js"), "export default function (pi) { pi.registerCommand('fixture-command', { description: 'test', handler: async () => {} }); }\n");
      return "installed";
    },
  };
}

test("npm 包名接受 scoped、版本和标签，拒绝路径、命令及范围", () => {
  assert.deepEqual(parseSpec(" npm:@scope/pi-demo@1.2.3-beta.2 "), { name: "@scope/pi-demo", version: "1.2.3-beta.2", spec: "@scope/pi-demo@1.2.3-beta.2" });
  assert.equal(parseSpec("pi-demo").spec, "pi-demo@latest");
  assert.equal(parseSpec("pi-demo@next").version, "next");
  for (const input of ["", null, "../demo", "file:demo", "git:https://a", "--global", "foo;touch bar", "foo bar", "@scope", "foo@^1", "foo@1.2", "foo@1.0.0 --global", "foo\nbar", "foo@a/b"]) assert.throws(() => parseSpec(input), undefined, String(input));
});

test("自动识别 pi install npm 命令并保留包名、版本和标签", () => {
  for (const [input, expected] of [
    ["pi install npm:pi-demo", "pi-demo@latest"],
    ["  pi   install\tnpm:@scope/pi-demo@1.2.3-beta.2  ", "@scope/pi-demo@1.2.3-beta.2"],
    ["pi install npm:pi-demo@next", "pi-demo@next"],
    ["pi install npm:pi-demo@1.2.3", "pi-demo@1.2.3"],
  ]) assert.equal(parseSpec(input).spec, expected);
  for (const input of ["pi install npm:", "pi install npm:*", "pi install npm:pi-demo --global", "pi install npm:pi-demo npm:other", "pi install npm:pi-demo && touch marker", "pi install npm:pi-demo;touch marker", "pi install npm:pi-demo\nwhoami", "pi\ninstall npm:pi-demo", "pi install npm:$(whoami)", "pi install npm:pi-demo@1.2.3 && whoami"]) assert.throws(() => parseSpec(input), undefined, input);
});

test("语义版本比较避免降级，正确处理预发布和构建信息", () => {
  const order = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.1.0", "2.0.0"];
  for (let i = 1; i < order.length; i++) { assert.equal(compareVersions(order[i], order[i - 1]), 1); assert.equal(compareVersions(order[i - 1], order[i]), -1); }
  assert.equal(compareVersions("1.0.0+build.2", "1.0.0+build.1"), 0);
  assert.equal(compareVersions("2.0.0-beta", "1.9.9"), 1);
});

test("入口支持目录与 glob，拒绝目录逃逸和外部符号链接", async t => {
  const { root } = await fixture(t);
  await put(path.join(root, "package/extensions/a.ts"), "export default () => {};");
  await put(path.join(root, "package/extensions/types.d.ts"), "export {};");
  await put(path.join(root, "package/extensions/b/index.js"), "module.exports = () => {};");
  assert.deepEqual(await extensionEntries(path.join(root, "package"), ["./extensions"]), ["extensions/a.ts", "extensions/b/index.js"]);
  assert.deepEqual(await extensionEntries(path.join(root, "package"), ["./extensions/*.ts"]), ["extensions/a.ts"]);
  await assert.rejects(extensionEntries(path.join(root, "package"), ["../outside.ts"]), /无效路径/);
  await assert.rejects(extensionEntries(path.join(root, "package"), ["./missing.ts"]), /找不到/);
  await put(path.join(root, "outside.ts"), "export default () => {};");
  await fs.symlink(path.join(root, "outside.ts"), path.join(root, "package/escape.ts"));
  await assert.rejects(extensionEntries(path.join(root, "package"), ["./escape.ts"]), /越出/);
});

test("安装、检查、更新、重新初始化与真实 TypeScript 加载", async t => {
  const dirs = await fixture(t), npm = fakeNpm();
  const manager = createManager({ ...dirs, execNpm: npm.exec });
  await manager.initialize();
  assert.throws(() => manager.start("install", { spec: "pi-demo" }), /信任/);
  manager.start("install", { spec: "npm:pi-demo", trusted: true });
  assert.throws(() => manager.start("check"), /正在进行/);
  await manager.settled();
  assert.equal(manager.status().job.error, "");
  assert.equal(manager.status().packages[0].version, "1.0.0");
  assert.equal(manager.status().changed, true);
  assert.ok(npm.calls.find(args => args[0] === "install").includes("--ignore-scripts"));
  const commandNames = [];
  await fs.copyFile(path.join(__dirname, "../agent/loader.ts"), path.join(dirs.pluginDir, "agent/loader.ts"));
  const { default: load } = await import(pathToFileURL(path.join(dirs.pluginDir, "agent/loader.ts")).href);
  await load({ registerCommand: name => commandNames.push(name) });
  assert.deepEqual(commandNames, ["fixture-command"]);
  npm.version("1.1.0");
  manager.start("check");
  await manager.settled();
  assert.equal(manager.status().packages[0].available.update, true);
  assert.throws(() => manager.start("update", { spec: "pi-demo@2.0.0", trusted: true }), /先检查/);
  manager.start("update", { spec: "pi-demo@1.1.0", trusted: true });
  await manager.settled();
  assert.equal(manager.status().packages[0].version, "1.1.0");
  assert.equal((await fs.readdir(path.join(dirs.dataDir, "packages"))).length, 2);
  const restored = createManager({ ...dirs, execNpm: npm.exec });
  await restored.initialize();
  assert.equal(restored.status().packages[0].version, "1.1.0");
  assert.equal(restored.status().changed, true);
  npm.version("1.0.0");
  restored.start("check");
  await restored.settled();
  assert.equal(restored.status().packages[0].available.update, false);
});

test("安装失败保留记录和 catalog，并清理失败的安装目录", async t => {
  const dirs = await fixture(t), npm = fakeNpm();
  const manager = createManager({ ...dirs, execNpm: npm.exec });
  await manager.initialize();
  manager.start("install", { spec: "pi-demo", trusted: true });
  await manager.settled();
  const catalog = await fs.readFile(path.join(dirs.pluginDir, "agent/catalog.ts"), "utf8");
  const state = await fs.readFile(path.join(dirs.dataDir, "managed.json"), "utf8");
  const broken = createManager({ ...dirs, execNpm: async (args, cwd) => {
    if (args[0] === "view") return JSON.stringify({ name: "pi-demo", version: "2.0.0", pi: { extensions: ["main.ts"] } });
    await put(path.join(cwd, "partial"), "partial");
    throw new Error("模拟下载失败");
  } });
  await broken.initialize();
  broken.start("install", { spec: "pi-demo@2.0.0", trusted: true });
  await broken.settled();
  assert.match(broken.status().job.error, /下载失败/);
  assert.equal(broken.status().packages[0].version, "1.0.0");
  assert.equal(await fs.readFile(path.join(dirs.pluginDir, "agent/catalog.ts"), "utf8"), catalog);
  assert.equal(await fs.readFile(path.join(dirs.dataDir, "managed.json"), "utf8"), state);
  assert.equal((await fs.readdir(path.join(dirs.dataDir, "packages"))).length, 1);
});

test("拒绝普通 npm 包，不会启动安装", async t => {
  const dirs = await fixture(t);
  let calls = 0;
  const manager = createManager({ ...dirs, execNpm: async () => { calls++; return JSON.stringify({ name: "ordinary", version: "1.0.0" }); } });
  await manager.initialize();
  manager.start("install", { spec: "ordinary", trusted: true });
  await manager.settled();
  assert.match(manager.status().job.error, /pi.extensions/);
  assert.equal(calls, 1);
  assert.equal(manager.status().packages.length, 0);
});

test("损坏记录保留原件，状态内容不允许路径逃逸", async t => {
  const dirs = await fixture(t);
  const file = path.join(dirs.dataDir, "managed.json");
  await put(file, "{ broken");
  await assert.rejects(createManager({ ...dirs, execNpm: async () => "" }).initialize(), /原文件已保留/);
  assert.equal(await fs.readFile(file, "utf8"), "{ broken");
  for (const invalid of [null, { schemaVersion: 1, packages: [{ name: "a", version: "1.0.0", directory: "packages/00000000-0000-0000-0000-000000000000", extensions: ["../bad.ts"] }] }]) {
    await put(file, JSON.stringify(invalid));
    await assert.rejects(createManager({ ...dirs, execNpm: async () => "" }).initialize(), /格式无效/);
  }
});

test("错误输出隐藏 URL 凭据和查询参数", () => {
  const message = safeError("failed https://user:secret@registry.example/a?token=secret");
  assert.ok(!message.includes("secret"));
  assert.match(message, /registry.example\/a/);
});

test("自动检测本机 Node/npm，并通过真实子进程运行", async t => {
  const { root } = await fixture(t);
  const tools = await resolveToolchain();
  assert.ok(path.isAbsolute(tools.node));
  assert.match((await runNpm(tools, ["--version"], root)).trim(), /^\d+\.\d+\.\d+$/);
  await assert.rejects(resolveToolchain("relative/npm"), /绝对路径/);
});

test("记录写入失败和入口回滚失败都不会产生悬空引用", async t => {
  for (const failRollback of [false, true]) await t.test(`回滚失败 ${failRollback}`, async t => {
    const dirs = await fixture(t), npm = fakeNpm();
    const manager = createManager({ ...dirs, execNpm: npm.exec });
    await manager.initialize();
    manager.start("install", { spec: "pi-demo@1.0.0", trusted: true });
    await manager.settled();
    const catalogFile = path.join(dirs.pluginDir, "agent/catalog.ts");
    const stateFile = path.join(dirs.dataDir, "managed.json");
    const previousCatalog = await fs.readFile(catalogFile, "utf8");
    const previousState = await fs.readFile(stateFile, "utf8");
    const originalRename = fs.rename;
    let catalogWrites = 0;
    fs.rename = async (source, destination) => {
      if (destination === stateFile || (destination === catalogFile && ++catalogWrites > 1 && failRollback)) throw Object.assign(new Error("模拟磁盘写入失败"), { code: "EACCES" });
      return originalRename(source, destination);
    };
    try {
      manager.start("install", { spec: "pi-demo@2.0.0", trusted: true });
      await manager.settled();
    } finally { fs.rename = originalRename; }
    assert.equal(await fs.readFile(stateFile, "utf8"), previousState);
    assert.equal(manager.status().packages[0].version, "1.0.0");
    assert.match(manager.status().job.error, failRollback ? /相关安装目录已保留/ : /模拟磁盘写入失败/);
    assert.equal((await fs.readdir(path.join(dirs.dataDir, "packages"))).length, failRollback ? 2 : 1);
    const currentCatalog = await fs.readFile(catalogFile, "utf8");
    const imported = /import\((".*?")\)/.exec(currentCatalog);
    await fs.access(new URL(JSON.parse(imported[1])));
    const restored = createManager({ ...dirs, execNpm: npm.exec });
    await restored.initialize();
    assert.equal(await fs.readFile(catalogFile, "utf8"), previousCatalog);
  });
});

test("卸载需确认且不调用 npm，移除入口并在下次应用启动清理该包所有版本", async t => {
  const dirs = await fixture(t), npm = fakeNpm();
  const manager = createManager({ ...dirs, execNpm: npm.exec });
  await manager.initialize();
  for (const spec of ["@scope/pi-demo@1.0.0", "@scope/pi-demo@1.1.0", "pi-other@1.0.0"]) {
    manager.start("install", { spec, trusted: true });
    await manager.settled();
    assert.equal(manager.status().job.error, "");
  }
  const calls = npm.calls.length;
  assert.throws(() => manager.start("uninstall", { name: "@scope/pi-demo" }), /确认卸载/);
  for (const name of ["../outside", "npm:@scope/pi-demo", "pi-missing", "@scope/pi-demo@1.1.0"]) assert.throws(() => manager.start("uninstall", { name, confirmed: true }), /已安装/);
  manager.start("uninstall", { name: "@scope/pi-demo", confirmed: true });
  assert.throws(() => manager.start("check"), /正在进行/);
  await manager.settled();
  assert.equal(manager.status().job.error, "");
  assert.equal(npm.calls.length, calls);
  assert.deepEqual(manager.status().packages.map(item => item.name), ["pi-other"]);
  assert.equal(manager.status().pendingCleanup, 2);
  assert.equal(manager.status().changed, true);
  const catalogFile = path.join(dirs.pluginDir, "agent/catalog.ts");
  assert.ok(!(await fs.readFile(catalogFile, "utf8")).includes("@scope/pi-demo"));
  assert.ok((await fs.readFile(catalogFile, "utf8")).includes("pi-other"));
  assert.equal((await fs.readdir(path.join(dirs.dataDir, "packages"))).length, 3);
  const sameApp = createManager({ ...dirs, execNpm: npm.exec });
  await sameApp.initialize();
  assert.equal(sameApp.status().pendingCleanup, 2);
  manager.start("install", { spec: "@scope/pi-demo@2.0.0", trusted: true });
  await manager.settled();
  const stateFile = path.join(dirs.dataDir, "managed.json");
  const state = JSON.parse(await fs.readFile(stateFile, "utf8"));
  assert.equal(state.removals.length, 2);
  for (const removal of state.removals) removal.pid = -1;
  await fs.writeFile(stateFile, JSON.stringify(state));
  const restarted = createManager({ ...dirs, execNpm: async () => { throw new Error("npm 不可用"); } });
  await restarted.initialize();
  assert.equal(restarted.status().pendingCleanup, 0);
  assert.equal((await fs.readdir(path.join(dirs.dataDir, "packages"))).length, 2);
  assert.deepEqual(restarted.status().packages.map(item => [item.name, item.version]), [["@scope/pi-demo", "2.0.0"], ["pi-other", "1.0.0"]]);
  restarted.start("uninstall", { name: "@scope/pi-demo", confirmed: true });
  await restarted.settled();
  restarted.start("uninstall", { name: "pi-other", confirmed: true });
  await restarted.settled();
  assert.equal(restarted.status().packages.length, 0);
  assert.match(await fs.readFile(catalogFile, "utf8"), /\[\] ;|\[\];/);
});

test("卸载保存失败保留扩展和文件，重新初始化可恢复入口", async t => {
  for (const failRollback of [false, true]) await t.test(`回滚失败 ${failRollback}`, async t => {
    const dirs = await fixture(t), npm = fakeNpm();
    const manager = createManager({ ...dirs, execNpm: npm.exec });
    await manager.initialize();
    manager.start("install", { spec: "pi-demo", trusted: true });
    await manager.settled();
    const stateFile = path.join(dirs.dataDir, "managed.json"), catalogFile = path.join(dirs.pluginDir, "agent/catalog.ts");
    const before = await fs.readFile(stateFile, "utf8"), beforeCatalog = await fs.readFile(catalogFile, "utf8");
    const rename = fs.rename;
    let writes = 0;
    fs.rename = async (source, destination) => {
      if (destination === stateFile || (destination === catalogFile && ++writes > 1 && failRollback)) throw new Error("模拟卸载保存失败");
      return rename(source, destination);
    };
    try { manager.start("uninstall", { name: "pi-demo", confirmed: true }); await manager.settled(); }
    finally { fs.rename = rename; }
    assert.match(manager.status().job.error, /保存失败/);
    assert.equal(manager.status().packages[0].name, "pi-demo");
    assert.equal(manager.status().pendingCleanup, 0);
    assert.equal(await fs.readFile(stateFile, "utf8"), before);
    const state = JSON.parse(before);
    await fs.access(path.join(dirs.dataDir, state.packages[0].directory));
    await createManager({ ...dirs, execNpm: npm.exec }).initialize();
    assert.equal(await fs.readFile(catalogFile, "utf8"), beforeCatalog);
  });
});

test("清理失败保留队列重试，拒绝删除已安装目录或越界目录", async t => {
  const dirs = await fixture(t), npm = fakeNpm();
  const manager = createManager({ ...dirs, execNpm: npm.exec });
  await manager.initialize();
  manager.start("install", { spec: "pi-demo", trusted: true });
  await manager.settled();
  const stateFile = path.join(dirs.dataDir, "managed.json");
  const installed = JSON.parse(await fs.readFile(stateFile, "utf8"));
  for (const directory of ["../outside", installed.packages[0].directory]) {
    await fs.writeFile(stateFile, JSON.stringify({ ...installed, removals: [{ directory, pid: -1 }] }));
    await assert.rejects(createManager({ ...dirs, execNpm: npm.exec }).initialize(), /待清理记录格式无效/);
  }
  await fs.writeFile(stateFile, JSON.stringify(installed));
  manager.start("uninstall", { name: "pi-demo", confirmed: true });
  await manager.settled();
  const state = JSON.parse(await fs.readFile(stateFile, "utf8"));
  state.removals[0].pid = -1;
  await fs.writeFile(stateFile, JSON.stringify(state));
  const rm = fs.rm, target = path.join(dirs.dataDir, state.removals[0].directory);
  fs.rm = async (file, options) => { if (file === target) throw new Error("模拟目录占用"); return rm(file, options); };
  const retry = createManager({ ...dirs, execNpm: npm.exec });
  try { await retry.initialize(); } finally { fs.rm = rm; }
  assert.equal(retry.status().pendingCleanup, 1);
  assert.match(retry.status().job.error, /下次启动时重试/);
  const recovered = createManager({ ...dirs, execNpm: npm.exec });
  await recovered.initialize();
  assert.equal(recovered.status().pendingCleanup, 0);
  await assert.rejects(fs.access(target), { code: "ENOENT" });
});

test("包文件损坏或已删除时仍可卸载加载记录", async t => {
  for (const missing of [false, true]) await t.test(`文件缺失 ${missing}`, async t => {
    const dirs = await fixture(t), npm = fakeNpm();
    const manager = createManager({ ...dirs, execNpm: npm.exec });
    await manager.initialize();
    manager.start("install", { spec: "pi-demo", trusted: true });
    await manager.settled();
    const state = JSON.parse(await fs.readFile(path.join(dirs.dataDir, "managed.json"), "utf8"));
    if (missing) await fs.rm(path.join(dirs.dataDir, "packages"), { recursive: true, force: true });
    else await fs.writeFile(path.join(dirs.dataDir, state.packages[0].directory, "node_modules/pi-demo/package.json"), "{ broken");
    manager.start("uninstall", { name: "pi-demo", confirmed: true });
    await manager.settled();
    assert.equal(manager.status().job.error, "");
    assert.equal(manager.status().packages.length, 0);
  });
});
