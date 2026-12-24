const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const children = new Set();

function parseSpec(value) {
  if (typeof value !== "string" || value.length > 300) throw new Error("请输入有效的 npm 包名");
  const spec = value.trim().replace(/^pi[ \t]+install[ \t]+(?=npm:)/, "").replace(/^npm:/, "");
  const match = /^((?:@[^/]+\/)?[^@]+)(?:@([^@]+))?$/.exec(spec);
  if (!match || !NAME.test(match[1]) || match[1].length > 214) throw new Error("仅支持 npm 包名，可附带版本号或标签");
  const version = match[2] || "latest";
  if (!VERSION.test(version) && !/^[a-zA-Z][a-zA-Z0-9._-]*$/.test(version)) throw new Error("版本必须是完整版本号或 npm 标签，例如 latest、next");
  return { name: match[1], version, spec: `${match[1]}@${version}` };
}
function compareVersions(left, right) {
  const split = value => value.split("+")[0].split(/-(.*)/s);
  const [a, ap] = split(left), [b, bp] = split(right);
  const an = a.split(".").map(Number), bn = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (an[i] !== bn[i]) return an[i] > bn[i] ? 1 : -1;
  if (ap === bp) return 0;
  if (ap === undefined || bp === undefined) return ap === undefined ? 1 : -1;
  const ax = ap.split("."), bx = bp.split(".");
  for (let i = 0; i < Math.max(ax.length, bx.length); i++) {
    if (ax[i] === bx[i]) continue;
    if (ax[i] === undefined || bx[i] === undefined) return ax[i] === undefined ? -1 : 1;
    const ad = /^\d+$/.test(ax[i]), bd = /^\d+$/.test(bx[i]);
    if (ad !== bd) return ad ? -1 : 1;
    if (ad) { const x = BigInt(ax[i]), y = BigInt(bx[i]); if (x !== y) return x > y ? 1 : -1; }
    else return ax[i] > bx[i] ? 1 : -1;
  }
  return 0;
}


async function exists(file) {
  try { return (await fs.stat(file)).isFile(); }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes(error.code)) return false; throw error; }
}

async function resolveToolchain(customPath = "") {
  if (typeof customPath !== "string" || customPath.includes("\0")) throw new Error("npm 路径无效");
  if (customPath && !path.isAbsolute(customPath)) throw new Error("请在插件设置中填写 npm 的绝对路径");
  const home = os.homedir();
  const dirs = [...(process.env.PATH || "").split(path.delimiter).filter(Boolean),
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", path.join(home, ".volta/bin"),
    path.join(home, ".local/share/fnm/aliases/default/bin"),
    path.join(home, "AppData/Roaming/npm"), "C:\\Program Files\\nodejs"];
  try {
    const root = path.join(home, ".nvm/versions/node");
    const versions = (await fs.readdir(root)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    dirs.push(...versions.map(version => path.join(root, version, "bin")));
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const candidates = customPath ? [customPath] : [...new Set(dirs)].map(dir => path.join(dir, process.platform === "win32" ? "npm.cmd" : "npm"));
  for (const candidate of candidates) {
    if (!await exists(candidate)) continue;
    const resolved = await fs.realpath(candidate);
    const cliCandidates = [resolved,
      path.join(path.dirname(candidate), "node_modules/npm/bin/npm-cli.js"),
      path.join(path.dirname(candidate), "../lib/node_modules/npm/bin/npm-cli.js")];
    const cli = await firstFile(cliCandidates.filter(file => path.basename(file) === "npm-cli.js"));
    if (!cli) continue;
    const nodeName = process.platform === "win32" ? "node.exe" : "node";
    const node = await firstFile([path.join(path.dirname(candidate), nodeName),
      path.resolve(path.dirname(cli), "../../../", nodeName), ...dirs.map(dir => path.join(dir, nodeName))]);
    if (node) return { node, npm: cli };
  }
  throw new Error("未找到可用的 Node.js 和 npm。请安装 Node.js 22.17+，或在插件设置中填写 npm 绝对路径");
}

async function firstFile(files) {
  for (const file of files) if (await exists(file)) return file;
}

function safeError(value) {
  return String(value).replace(/\u001b\[[0-9;]*m/g, "").replace(/https?:\/\/[^\s]+/g, text => {
    try { const url = new URL(text); url.username = ""; url.password = ""; url.search = ""; return url.href; }
    catch { return "[URL]"; }
  }).slice(-4000);
}

function runNpm(toolchain, args, cwd, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv, PATH: [path.dirname(toolchain.node), process.env.PATH || ""].join(path.delimiter),
      ELECTRON_RUN_AS_NODE: "1", npm_config_ignore_scripts: "true", npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" };
    const child = spawn(toolchain.node, [toolchain.npm, ...args], { cwd, env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    let stdout = "", stderr = "", problem;
    const timer = setTimeout(() => { problem = "npm 操作超时，请检查网络后重试"; child.kill(); }, 180000);
    const capture = (stream, isError) => stream.on("data", chunk => {
      if (isError) stderr = (stderr + chunk.toString()).slice(-16000);
      else if (stdout.length + chunk.length > 2 * 1024 * 1024) { problem = "npm 响应过大"; child.kill(); }
      else stdout += chunk.toString();
    });
    capture(child.stdout, false);
    capture(child.stderr, true);
    child.once("error", error => { clearTimeout(timer); children.delete(child); reject(new Error(safeError(error.message))); });
    child.once("close", code => {
      clearTimeout(timer);
      children.delete(child);
      if (problem || code !== 0) reject(new Error(safeError(problem || stderr || `npm 退出码 ${code}`)));
      else resolve(stdout);
    });
  });
}

function stopNpm() { for (const child of children) child.kill(); }

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function extensionEntries(root, declared) {
  if (!Array.isArray(declared) || !declared.length || declared.length > 128) throw new Error("该包没有有效的 pi.extensions 声明，无法作为 Pi 扩展安装");
  const base = await fs.realpath(root);
  const entries = new Set();
  async function add(file) {
    const real = await fs.realpath(file);
    if (!inside(base, real)) throw new Error("扩展入口越出了 npm 包目录");
    const stat = await fs.stat(real);
    if (stat.isDirectory()) {
      for (const name of ["index.ts", "index.js", "index.mjs", "index.mts"]) {
        const entry = path.join(real, name);
        if (await exists(entry)) { await add(entry); return; }
      }
      const children = await fs.readdir(real, { withFileTypes: true });
      for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
        if (child.name.startsWith(".") || child.name === "node_modules") continue;
        if (child.isFile() && /\.(?:ts|js|mjs|mts)$/.test(child.name)) await add(path.join(real, child.name));
        else if (child.isDirectory()) {
          for (const name of ["index.ts", "index.js", "index.mjs", "index.mts"]) {
            const entry = path.join(real, child.name, name);
            if (await exists(entry)) { await add(entry); break; }
          }
        }
      }
    } else if (/\.(?:ts|js|mjs|mts)$/.test(real) && !/\.d\.(?:ts|mts)$/.test(real)) {
      entries.add(path.relative(base, real).split(path.sep).join("/"));
      if (entries.size > 256) throw new Error("扩展入口过多，最多支持 256 个");
    }
  }
  for (const item of declared) {
    if (typeof item !== "string" || !item || item.includes("\\") || path.isAbsolute(item) || item.split("/").includes("..")) throw new Error("pi.extensions 含无效路径");
    let matched = false;
    for await (const entry of fs.glob(item, { cwd: base, exclude: ["**/node_modules/**", "**/.git/**"] })) {
      matched = true;
      await add(path.join(base, entry));
    }
    if (!matched) throw new Error(`找不到扩展入口 ${item}`);
  }
  if (!entries.size) throw new Error("包中没有可加载的扩展入口");
  return [...entries];
}

async function atomicWrite(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temporary, content, { flag: "wx", mode: 0o600 }); await fs.rename(temporary, file); }
  finally { await fs.rm(temporary, { force: true }); }
}

function createManager({ dataDir, pluginDir, execNpm }) {
  const stateFile = path.join(dataDir, "managed.json");
  const catalogFile = path.join(pluginDir, "agent/catalog.ts");
  let installed = [], removals = [], available = {}, busy = false, changed = false, stopped = false;
  let job = { message: "准备就绪", error: "" };
  let pending = Promise.resolve();

  function catalog(items) {
    const rows = [];
    for (const item of items) for (const entry of item.extensions) {
      const file = path.join(dataDir, item.directory, "node_modules", item.name, entry);
      rows.push(`  { name: ${JSON.stringify(item.name)}, load: () => import(${JSON.stringify(pathToFileURL(file).href)}) }`);
    }
    return "// Generated by Pi 扩展管理器. Changes take effect after restarting PI-Desktop.\n" +
      (rows.length ? `export const packages = [\n${rows.join(",\n")}\n];\n` : "export const packages: { name: string; load: () => Promise<any> }[] = [];\n");
  }
  async function writeCatalog(items) {
    const source = catalog(items);
    let previous;
    try { previous = await fs.readFile(catalogFile, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (source !== previous) await atomicWrite(catalogFile, source);
  }
  async function initialize() {
    await fs.mkdir(dataDir, { recursive: true });
    let state = { schemaVersion: 1, packages: [] };
    try { state = JSON.parse(await fs.readFile(stateFile, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw new Error(`无法读取扩展记录，原文件已保留。${error.message}`); }
    {
      if (!state || state.schemaVersion !== 1 || !Array.isArray(state.packages) || state.packages.length > 128) throw new Error("扩展记录格式无效");
      const names = new Set();
      for (const item of state.packages) {
        if (!item || typeof item.name !== "string" || !NAME.test(item.name) || names.has(item.name) || typeof item.version !== "string" || !VERSION.test(item.version) ||
            typeof item.directory !== "string" || !/^packages\/[a-f0-9-]{36}$/.test(item.directory) ||
            !Array.isArray(item.extensions) || !item.extensions.length || item.extensions.length > 256 || item.extensions.some(entry => typeof entry !== "string" || !entry || path.isAbsolute(entry) || entry.includes("\\") || entry.split("/").includes(".."))) throw new Error("扩展记录格式无效");
        names.add(item.name);
      }
      installed = state.packages;
      changed = state.restartPid === process.ppid;
      removals = state.removals ?? [];
      if (!Array.isArray(removals) || removals.some(item => !item || typeof item.directory !== "string" || !/^packages\/[a-f0-9-]{36}$/.test(item.directory) || !Number.isInteger(item.pid) || installed.some(pkg => pkg.directory === item.directory))) throw new Error("待清理记录格式无效");
    }
    await writeCatalog(installed);
    const remaining = [];
    for (const item of removals) {
      if (item.pid === process.ppid) { remaining.push(item); continue; }
      try { await fs.rm(path.join(dataDir, item.directory), { recursive: true, force: true }); }
      catch (error) {
        remaining.push(item);
        job.error = `部分已卸载文件清理失败，下次启动时重试。${safeError(error.message)}`;
      }
    }
    if (remaining.length !== removals.length) {
      await atomicWrite(stateFile, JSON.stringify({ ...state, removals: remaining }, null, 2) + "\n");
      removals = remaining;
    }
  }
  async function metadata(spec) {
    const parsed = parseSpec(spec);
    const result = JSON.parse(await execNpm(["view", parsed.spec, "name", "version", "description", "pi", "--json", "--loglevel=error"], dataDir));
    if (result.name !== parsed.name || !VERSION.test(result.version) || !Array.isArray(result.pi?.extensions) || !result.pi.extensions.length) throw new Error("npm 包缺少有效的 pi.extensions，或返回的版本信息无效");
    return result;
  }
  async function install(spec) {
    const parsed = parseSpec(spec);
    job.message = `正在查询 ${parsed.spec}`;
    const meta = await metadata(parsed.spec);
    const previous = installed.find(item => item.name === parsed.name);
    if (!previous && installed.length >= 128) throw new Error("最多支持管理 128 个扩展包");
    if (previous?.version === meta.version) { job.message = `${parsed.name} 已安装 ${meta.version}`; return; }
    const directory = `packages/${randomUUID()}`;
    const target = path.join(dataDir, directory);
    await fs.mkdir(target, { recursive: true });
    let committed = false, retained = false;
    try {
      job.message = `正在下载并安装 ${parsed.name}@${meta.version}`;
      await execNpm(["install", `${parsed.name}@${meta.version}`, "--prefix", target, "--save-exact", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], target);
      const root = path.join(target, "node_modules", parsed.name);
      const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
      if (pkg.name !== parsed.name || pkg.version !== meta.version) throw new Error("安装结果与请求的包名或版本不一致");
      const extensions = await extensionEntries(root, pkg.pi?.extensions);
      if (stopped) throw new Error("插件正在卸载，安装未提交");
      const record = { name: pkg.name, version: pkg.version, description: typeof pkg.description === "string" ? pkg.description.slice(0, 500) : "", directory, extensions };
      const next = [...installed.filter(item => item.name !== record.name), record].sort((a, b) => a.name.localeCompare(b.name));
      await writeCatalog(next);
      try { await atomicWrite(stateFile, JSON.stringify({ schemaVersion: 1, restartPid: process.ppid, packages: next, removals }, null, 2) + "\n"); }
      catch (error) {
        try { await writeCatalog(installed); }
        catch (rollbackError) {
          retained = true;
          throw new Error(`保存失败，加载入口恢复也失败。相关安装目录已保留，请解决磁盘或权限问题后重启 PI-Desktop 恢复原版本。${error.message} / ${rollbackError.message}`);
        }
        throw error;
      }
      installed = next;
      committed = true;
      changed = true;
      delete available[pkg.name];
      job.message = `${pkg.name}@${pkg.version} 安装完成，重启 PI-Desktop 后生效`;
    } finally {
      // Existing generations stay available to extensions still running in the Agent.
      if (!committed && !retained) await fs.rm(target, { recursive: true, force: true });
    }
  }
  async function uninstall(name) {
    job.message = `正在卸载 ${name}`;
    const next = installed.filter(item => item.name !== name);
    const directories = new Set([installed.find(item => item.name === name).directory]);
    const entries = await fs.readdir(path.join(dataDir, "packages"), { withFileTypes: true }).catch(error => { if (error.code === "ENOENT") return []; throw error; });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
      const directory = `packages/${entry.name}`;
      if (directories.has(directory) || next.some(item => item.directory === directory)) continue;
      try {
        const pkg = JSON.parse(await fs.readFile(path.join(dataDir, directory, "node_modules", name, "package.json"), "utf8"));
        if (pkg.name === name) directories.add(directory);
      } catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
    }
    const pendingRemovals = [...removals.filter(item => !directories.has(item.directory)), ...[...directories].map(directory => ({ directory, pid: process.ppid }))];
    if (stopped) throw new Error("插件已停止，卸载未提交");
    await writeCatalog(next);
    try { await atomicWrite(stateFile, JSON.stringify({ schemaVersion: 1, restartPid: process.ppid, packages: next, removals: pendingRemovals }, null, 2) + "\n"); }
    catch (error) {
      try { await writeCatalog(installed); }
      catch (rollbackError) { throw new Error(`卸载保存失败，入口恢复也失败。包文件已保留，请解决磁盘或权限问题后重启 PI-Desktop。${error.message} / ${rollbackError.message}`); }
      throw error;
    }
    installed = next;
    removals = pendingRemovals;
    delete available[name];
    changed = true;
    job.message = `${name} 已卸载，重启 PI-Desktop 后停止加载并清理包文件`;
  }
  async function check() {
    const errors = [];
    for (const item of installed) {
      job.message = `正在检查 ${item.name}`;
      try { const meta = await metadata(`${item.name}@latest`); available[item.name] = { version: meta.version, update: compareVersions(meta.version, item.version) > 0 }; }
      catch (error) { available[item.name] = { error: safeError(error.message) }; errors.push(item.name); }
    }
    job.message = installed.length ? "更新检查完成" : "尚未安装扩展";
    if (errors.length) throw new Error(`${errors.join("、")} 检查失败，请查看对应扩展的错误信息`);
  }
  function start(action, payload = {}) {
    if (busy) throw new Error("已有操作正在进行，请稍候");
    if (stopped) throw new Error("插件已停止");
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("操作参数无效");
    if (!["install", "update", "check", "uninstall"].includes(action)) throw new Error("不支持的操作");
    let spec;
    if (action === "uninstall") {
      if (payload.confirmed !== true) throw new Error("请先确认卸载扩展");
      if (typeof payload.name !== "string" || !NAME.test(payload.name) || !installed.some(item => item.name === payload.name)) throw new Error("只能卸载本插件中已安装的扩展");
      spec = payload.name;
    } else if (action !== "check") {
      if (payload.trusted !== true) throw new Error("请先确认信任该扩展代码");
      const parsed = parseSpec(payload.spec);
      if (action === "update") {
        const current = installed.find(item => item.name === parsed.name);
        const latest = available[parsed.name]?.version;
        if (!current || !latest || !available[parsed.name].update || parsed.version !== latest) throw new Error("请先检查更新，再选择显示的版本");
      }
      spec = parsed.spec;
    }
    busy = true;
    job = { message: "正在准备", error: "", action };
    pending = Promise.resolve().then(() => action === "check" ? check() : action === "uninstall" ? uninstall(spec) : install(spec))
      .catch(error => { job.error = safeError(error.message); job.message = "操作失败，已安装版本仍保留"; })
      .finally(() => { busy = false; });
    return { started: true };
  }
  return {
    initialize, start,
    status: () => ({ packages: installed.map(item => ({ name: item.name, version: item.version, description: item.description, entries: item.extensions.length, available: available[item.name] })), busy, changed, pendingCleanup: removals.length, job: { ...job }, dataDir }),
    settled: () => pending,
    stop: () => { stopped = true; stopNpm(); },
  };
}

module.exports = { parseSpec, compareVersions, resolveToolchain, runNpm, stopNpm, extensionEntries, createManager, safeError };
