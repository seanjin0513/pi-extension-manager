const $ = id => document.getElementById(id);
let state, timer, submitting = false, confirmation;
const bridge = window.pluginBridge;

function applyAppearance(appearance) {
  document.documentElement.dataset.base = ["light", "dark"].includes(appearance?.base) ? appearance.base :
    (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
}
applyAppearance(null);
bridge?.on("appearance:changed", applyAppearance);
bridge?.invoke("app.getAppearance").then(applyAppearance).catch(() => {});

function error(message) {
  $("error").textContent = message || "";
  $("error").hidden = !message;
}
function controls() {
  const disabled = !state || state.busy || submitting || Boolean(state.runtime?.error);
  $("install").disabled = disabled || !$("spec").value.trim();
  $("spec").disabled = Boolean(state?.busy || submitting);
  $("check").disabled = disabled || !state.packages.length;
  for (const button of document.querySelectorAll("button[data-update]")) button.disabled = disabled;
  for (const button of document.querySelectorAll("button[data-uninstall]")) button.disabled = !state || state.busy || submitting;
}
function text(tag, value, className) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}
function render() {
  controls();
  $("count").textContent = state.packages.length;
  $("restart").textContent = state.pendingCleanup ? `扩展已变更。请在当前任务完成后完整退出并重新启动 PI-Desktop，停止加载已卸载扩展并清理 ${state.pendingCleanup} 个版本目录。` : "扩展已变更。请在当前任务完成后重启 PI-Desktop，使新版本生效。";
  $("restart").hidden = !state.changed;
  $("status").dataset.busy = String(state.busy);
  $("message").textContent = state.job.message;
  error(state.job.error || state.runtime?.error);
  $("node").textContent = state.runtime?.node || "未检测到";
  $("npm").textContent = state.runtime?.npm || "未检测到";
  $("data-dir").textContent = state.dataDir;
  const list = $("packages");
  list.replaceChildren();
  if (!state.packages.length) {
    const empty = text("div", "", "empty");
    const mark = text("span", "+", "empty-mark");
    mark.setAttribute("aria-hidden", "true");
    empty.append(mark, text("strong", "还没有安装扩展"), text("p", "输入 npm 包名，安装你的第一个 Pi 扩展。"));
    list.append(empty);
  }
  for (const item of state.packages) {
    const row = text("article", "", "package"), info = text("div", "", "package-info");
    info.append(text("div", item.name, "package-name"));
    if (item.description) info.append(text("p", item.description));
    const version = text("div", `v${item.version} · ${item.entries} 个入口`, "version");
    if (item.available?.update) version.append(text("span", ` → v${item.available.version}`, "new"));
    else if (item.available?.version) version.append(document.createTextNode(" · 无更新的 latest 版本"));
    info.append(version);
    if (item.available?.error) info.append(text("p", item.available.error, "error"));
    row.append(info);
    const actions = text("div", "", "package-actions");
    if (item.available?.update) {
      const button = text("button", "更新");
      button.type = "button";
      button.dataset.update = item.name;
      button.setAttribute("aria-label", `更新 ${item.name} 至 ${item.available.version}`);
      button.addEventListener("click", () => confirmOperation("update", `${item.name}@${item.available.version}`));
      actions.append(button);
    }
    const remove = text("button", "卸载", "danger");
    remove.type = "button";
    remove.dataset.uninstall = item.name;
    remove.setAttribute("aria-label", `卸载 ${item.name}`);
    remove.addEventListener("click", () => {
      if (state?.busy || submitting) return;
      confirmation = { action: "uninstall", name: item.name };
      $("remove-name").textContent = item.name;
      $("remove-dialog").showModal();
    });
    actions.append(remove);
    row.append(actions);
    list.append(row);
  }
  controls();
}
async function refresh() {
  clearTimeout(timer);
  try {
    if (!bridge?.invoke) throw new Error("请在 PI-Desktop 插件面板中打开此页面");
    state = await bridge.invoke("manager.status");
    $("retry").hidden = true;
    render();
    if (state.busy) timer = setTimeout(refresh, 800);
  } catch (failure) {
    state = undefined;
    controls();
    error(failure.message || String(failure));
    $("message").textContent = "未连接到插件";
    $("retry").hidden = false;
    $("status").dataset.busy = "false";
  }
}
function confirmOperation(action, spec) {
  if (state?.busy || submitting) return;
  confirmation = { action, spec };
  $("confirm-spec").textContent = spec;
  $("trust-dialog").showModal();
}
async function run(action, payload = {}) {
  submitting = true;
  controls();
  error("");
  try {
    await bridge.invoke(`manager.${action}`, payload);
    if (action === "install") $("spec").value = "";
    await refresh();
  } catch (failure) { error(failure.message || String(failure)); }
  finally { submitting = false; controls(); }
}
$("spec").addEventListener("input", controls);
$("install-form").addEventListener("submit", event => {
  event.preventDefault();
  if (!$("install").disabled) confirmOperation("install", $("spec").value.trim());
});
$("check").addEventListener("click", () => run("check"));
$("cancel").addEventListener("click", () => { confirmation = undefined; $("trust-dialog").close(); });
$("trust-dialog").addEventListener("cancel", () => { confirmation = undefined; });
$("approve").addEventListener("click", () => {
  const selected = confirmation;
  confirmation = undefined;
  $("trust-dialog").close();
  if (selected) run(selected.action, { spec: selected.spec, trusted: true });
});
$("remove-cancel").addEventListener("click", () => { confirmation = undefined; $("remove-dialog").close(); });
$("remove-dialog").addEventListener("cancel", () => { confirmation = undefined; });
$("remove-approve").addEventListener("click", () => {
  const selected = confirmation;
  confirmation = undefined;
  $("remove-dialog").close();
  if (selected?.action === "uninstall") run("uninstall", { name: selected.name, confirmed: true });
});
$("retry").addEventListener("click", refresh);
$("refresh").addEventListener("click", refresh);
window.addEventListener("beforeunload", () => clearTimeout(timer));
refresh();
