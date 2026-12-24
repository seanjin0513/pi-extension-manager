const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createManager, resolveToolchain, runNpm } = require("../manager.js");

test("真实 npm 本地仓库完成安装和更新，生命周期脚本未执行", { timeout: 90000 }, async t => {
  const root = await fs.mkdtemp(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "pi-ext-registry-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const tools = await resolveToolchain();
  const config = path.join(root, "empty.npmrc");
  const globalConfig = path.join(root, "global.npmrc");
  await fs.writeFile(config, "");
  await fs.writeFile(globalConfig, "");
  const env = { npm_config_cache: path.join(root, "cache"), npm_config_userconfig: config, npm_config_globalconfig: globalConfig, npm_config_fetch_retries: "0" };
  const versions = {}, tarballs = {};
  for (const version of ["1.0.0", "1.1.0"]) {
    const directory = path.join(root, `source-${version}`);
    await fs.mkdir(directory);
    const pkg = { name: "pi-manager-test-extension", version, description: "Local integration fixture", pi: { extensions: ["./index.ts"] }, scripts: { install: "node -e \"require('node:fs').writeFileSync('SCRIPT_RAN','bad')\"" } };
    await fs.writeFile(path.join(directory, "package.json"), JSON.stringify(pkg));
    await fs.writeFile(path.join(directory, "index.ts"), "export default function(pi: any) { pi.registerCommand('registry-test', { handler: async () => {} }); }\n");
    const result = JSON.parse(await runNpm(tools, ["pack", "--ignore-scripts", "--json", "--pack-destination", root], directory, env));
    tarballs[version] = await fs.readFile(path.join(root, result[0].filename));
    versions[version] = pkg;
  }
  let latest = "1.0.0", origin;
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    const tarball = /^\/-\/([\d.]+)\.tgz$/.exec(request.url);
    if (tarball && tarballs[tarball[1]]) {
      response.writeHead(200, { "Content-Type": "application/octet-stream" });
      response.end(tarballs[tarball[1]]);
      return;
    }
    if (request.url.split("?")[0] !== "/pi-manager-test-extension") { response.writeHead(404); response.end("{}"); return; }
    const records = Object.fromEntries(Object.entries(versions).map(([version, pkg]) => [version, { ...pkg, dist: { tarball: `${origin}/-/${version}.tgz` } }]));
    response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify({ name: "pi-manager-test-extension", "dist-tags": { latest }, versions: records }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  origin = `http://127.0.0.1:${server.address().port}`;
  const dataDir = path.join(root, "data"), pluginDir = path.join(root, "plugin");
  const manager = createManager({ dataDir, pluginDir, execNpm: (args, cwd) => runNpm(tools, args, cwd, { ...env, npm_config_registry: origin, npm_config_prefer_online: "true" }) });
  await manager.initialize();
  manager.start("install", { spec: "pi install npm:pi-manager-test-extension", trusted: true });
  await manager.settled();
  assert.equal(manager.status().job.error, "", manager.status().job.error);
  assert.equal(manager.status().packages[0].version, "1.0.0");
  latest = "1.1.0";
  manager.start("check");
  await manager.settled();
  assert.equal(manager.status().job.error, "", manager.status().job.error);
  assert.deepEqual(manager.status().packages[0].available, { version: "1.1.0", update: true });
  manager.start("update", { spec: "pi-manager-test-extension@1.1.0", trusted: true });
  await manager.settled();
  assert.equal(manager.status().job.error, "", manager.status().job.error);
  assert.equal(manager.status().packages[0].version, "1.1.0");
  const state = JSON.parse(await fs.readFile(path.join(dataDir, "managed.json"), "utf8"));
  const packageRoot = path.join(dataDir, state.packages[0].directory, "node_modules/pi-manager-test-extension");
  await assert.rejects(fs.access(path.join(packageRoot, "SCRIPT_RAN")), { code: "ENOENT" });
  assert.ok(requests.some(url => url.includes("1.0.0.tgz")));
  assert.ok(requests.some(url => url.includes("1.1.0.tgz")));
  if (process.env.PI_AGENT_SDK_FILE) {
    const { pathToFileURL } = require("node:url");
    const { g: sdk } = await import(pathToFileURL(process.env.PI_AGENT_SDK_FILE).href);
    await fs.copyFile(path.join(__dirname, "../agent/loader.ts"), path.join(pluginDir, "agent/loader.ts"));
    const result = await sdk.discoverAndLoadExtensions([path.join(pluginDir, "agent/loader.ts")], root, path.join(root, "isolated-agent"));
    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 1);
    assert.ok(result.extensions[0].commands.has("registry-test"), "宿主 SDK 应成功加载 node_modules 内的 TS 入口并注册命令");
    const catalogFile = path.join(pluginDir, "agent/catalog.ts");
    const validCatalog = await fs.readFile(catalogFile, "utf8");
    const broken = path.join(root, "broken.ts");
    await fs.writeFile(broken, "throw new Error('fixture top-level failure'); export default () => {};\n");
    await fs.writeFile(catalogFile, validCatalog.replace("export const packages = [", `export const packages = [\n{ name: 'broken-fixture', load: () => import(${JSON.stringify(pathToFileURL(broken).href)}) },`));
    const errors = [];
    const originalError = console.error;
    console.error = message => errors.push(String(message));
    try {
      const isolated = await sdk.discoverAndLoadExtensions([path.join(pluginDir, "agent/loader.ts")], root, path.join(root, "isolated-agent"));
      assert.deepEqual(isolated.errors, []);
      assert.ok(isolated.extensions[0].commands.has("registry-test"), "一个入口导入失败不应阻止其他扩展注册");
      assert.ok(errors.some(message => message.includes("fixture top-level failure")));
    } finally { console.error = originalError; }
    manager.start("uninstall", { name: "pi-manager-test-extension", confirmed: true });
    await manager.settled();
    assert.equal(manager.status().job.error, "");
    const removed = await sdk.discoverAndLoadExtensions([path.join(pluginDir, "agent/loader.ts")], root, path.join(root, "isolated-agent"));
    assert.deepEqual(removed.errors, []);
    assert.equal(removed.extensions[0].commands.has("registry-test"), false);
    await fs.access(packageRoot);
  }
  if (manager.status().packages.length) {
    manager.start("uninstall", { name: "pi-manager-test-extension", confirmed: true });
    await manager.settled();
  }
  assert.equal(manager.status().job.error, "");
  assert.equal(manager.status().packages.length, 0);
  assert.equal(manager.status().pendingCleanup, 2);
});
