// byUS小序 · 全能通话与拉线助手 统一控制面板逻辑
(function () {
  "use strict";

  const audioPresets = globalThis.BCAudioPresets;

  // 顶部栏与分段导航
  const verText = document.getElementById("verText");
  const pillAudio = document.getElementById("pillAudio");
  const pillAudioDot = document.getElementById("pillAudioDot");
  const pillAudioText = document.getElementById("pillAudioText");
  const pillShare = document.getElementById("pillShare");
  const pillShareDot = document.getElementById("pillShareDot");
  const pillShareText = document.getElementById("pillShareText");
  const segBtns = Array.from(document.querySelectorAll(".seg-btn"));
  const panes = Array.from(document.querySelectorAll(".tab-pane"));

  // 多群共享页签元素
  const shareIdleCard = document.getElementById("shareIdleCard");
  const shareActiveCard = document.getElementById("shareActiveCard");
  const callCountDesc = document.getElementById("callCountDesc");
  const btnSelectAll = document.getElementById("btnSelectAll");
  const btnRefreshTabs = document.getElementById("btnRefreshTabs");
  const callList = document.getElementById("callList");
  const emptyCallBox = document.getElementById("emptyCallBox");
  const shareHintBox = document.getElementById("shareHintBox");
  const btnStartShare = document.getElementById("btnStartShare");
  const btnStopShare = document.getElementById("btnStopShare");
  const sharingDetailText = document.getElementById("sharingDetailText");
  const chkCamOnlySelected = document.getElementById("chkCamOnlySelected");
  const btnCamAllOn = document.getElementById("btnCamAllOn");
  const btnCamAllOff = document.getElementById("btnCamAllOff");

  // 音频拉线页签元素
  const btnAudioSwitch = document.getElementById("btnAudioSwitch");
  const audioGlobalStateText = document.getElementById("audioGlobalStateText");
  const audioPageBox = document.getElementById("audioPageBox");
  const audioPageTitle = document.getElementById("audioPageTitle");
  const audioPageHint = document.getElementById("audioPageHint");
  const btnReloadPage = document.getElementById("btnReloadPage");
  const presetRadios = Array.from(document.querySelectorAll('input[name="audioPreset"]'));
  const siteOriginText = document.getElementById("siteOriginText");
  const btnSiteExclude = document.getElementById("btnSiteExclude");

  // 诊断页签元素
  const btnRunDiag = document.getElementById("btnRunDiag");
  const btnExportDiag = document.getElementById("btnExportDiag");
  const btnClearLogs = document.getElementById("btnClearLogs");
  const diagOutput = document.getElementById("diagOutput");
  const toastBar = document.getElementById("toastBar");

  // 本地 UI 状态
  let callTabs = [];
  let selectedSet = null; // null 代表默认全选，Set 代表用户保存的选择
  let preferredSourceId = null;
  let shareState = { sharing: false, sourceTabId: null, receiverTabs: [] };
  let audioState = {
    enabled: true,
    presetId: "line-in",
    origin: null,
    siteExcluded: false,
    page: null
  };
  let audioBusy = false;
  let toastTimer = null;

  function showToast(message) {
    clearTimeout(toastTimer);
    toastBar.textContent = message;
    toastBar.classList.add("visible");
    toastTimer = setTimeout(() => {
      toastBar.classList.remove("visible");
    }, 2400);
  }

  function switchTab(targetId) {
    for (const btn of segBtns) {
      const active = btn.dataset.tab === targetId;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    for (const pane of panes) {
      const active = pane.id === targetId;
      pane.classList.toggle("active", active);
      pane.hidden = !active;
    }
  }

  for (const btn of segBtns) {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  }
  pillAudio.addEventListener("click", () => switchTab("tabAudio"));
  pillShare.addEventListener("click", () => switchTab("tabShare"));

  function cleanCallTitle(rawTitle) {
    if (!rawTitle) return "Messenger 群组通话";
    return (
      rawTitle
        .replace(/^\(\d+\)\s*/, "")
        .replace(/^(?:Messenger|Facebook)\s*[-–—|·]\s*/i, "")
        .trim() || rawTitle
    );
  }

  // ---- 渲染顶部双状态胶囊 ----
  function renderTopPills() {
    const preset = audioPresets.getPreset(audioState.presetId);
    if (!audioState.enabled) {
      pillAudioDot.className = "dot";
      pillAudioText.textContent = "拉线已关闭";
    } else if (audioState.siteExcluded) {
      pillAudioDot.className = "dot warn";
      pillAudioText.textContent = "此站已暂停拉线";
    } else if (audioState.page && audioState.page.needsReload) {
      pillAudioDot.className = "dot warn";
      pillAudioText.textContent = "拉线待刷新生效";
    } else {
      pillAudioDot.className = "dot good";
      pillAudioText.textContent = preset.label.replace("模式", "") + "开启";
    }

    if (shareState.sharing) {
      const total = 1 + (shareState.receiverTabs ? shareState.receiverTabs.length : 0);
      pillShareDot.className = "dot live";
      pillShareText.textContent = `共享中 (${total}群)`;
    } else if (callTabs.length > 0) {
      pillShareDot.className = "dot good";
      pillShareText.textContent = `已就绪 (${callTabs.length}个通话)`;
    } else {
      pillShareDot.className = "dot";
      pillShareText.textContent = "暂无群组通话";
    }
  }

  // ---- 渲染多群共享视图 ----
  function getEffectiveSelectedIds() {
    const validIds = callTabs.map(t => t.id);
    if (selectedSet === null) return validIds;
    return validIds.filter(id => selectedSet.has(id));
  }

  function getOrderedShareIds() {
    const checked = getEffectiveSelectedIds();
    if (checked.length === 0) return [];
    if (preferredSourceId !== null && checked.includes(preferredSourceId)) {
      return [preferredSourceId, ...checked.filter(id => id !== preferredSourceId)];
    }
    return checked;
  }

  function renderShareView() {
    if (shareState.sharing) {
      shareIdleCard.hidden = true;
      shareActiveCard.hidden = false;
      const total = 1 + (shareState.receiverTabs ? shareState.receiverTabs.length : 0);
      sharingDetailText.textContent =
        total > 1
          ? `主画面已实时同步至全部 ${total} 个群组通话窗口`
          : "当前正在单个主窗口中进行屏幕共享";
      renderTopPills();
      return;
    }

    shareActiveCard.hidden = true;
    shareIdleCard.hidden = false;
    callList.replaceChildren();

    if (callTabs.length === 0) {
      callCountDesc.textContent = "未发现正在通话的窗口";
      emptyCallBox.hidden = false;
      shareHintBox.hidden = true;
      btnStartShare.disabled = true;
      btnStartShare.textContent = "▶ 请先打开群组通话";
      btnSelectAll.textContent = "全选";
      renderTopPills();
      return;
    }

    emptyCallBox.hidden = true;
    shareHintBox.hidden = false;
    callCountDesc.textContent = `共检测到 ${callTabs.length} 个正在进行的群组通话`;

    const checkedIds = getEffectiveSelectedIds();
    const orderedIds = getOrderedShareIds();
    const currentSource = orderedIds[0] ?? null;

    for (const tab of callTabs) {
      const isChecked = checkedIds.includes(tab.id);
      const isSource = isChecked && tab.id === currentSource;

      const li = document.createElement("li");
      li.className = "call-item" + (isSource ? " is-source" : "");

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = isChecked;
      cb.addEventListener("change", () => {
        if (selectedSet === null) {
          selectedSet = new Set(callTabs.map(t => t.id));
        }
        if (cb.checked) selectedSet.add(tab.id);
        else selectedSet.delete(tab.id);
        syncSelectionToBg();
        renderShareView();
      });

      const titleEl = document.createElement("span");
      titleEl.className = "call-name";
      titleEl.textContent = cleanCallTitle(tab.title);
      titleEl.title = cleanCallTitle(tab.title);
      titleEl.addEventListener("click", () => { cb.click(); });

      const srcBtn = document.createElement("button");
      srcBtn.type = "button";
      srcBtn.className = "source-btn" + (isSource ? " active" : "");
      srcBtn.textContent = isSource ? "★ 主画面" : "设为主源";
      srcBtn.title = isSource
        ? "点击开始后将从此窗口弹出屏幕选择框"
        : "点击将此通话窗口设为屏幕捕获主源";
      srcBtn.addEventListener("click", () => {
        if (selectedSet === null) {
          selectedSet = new Set(callTabs.map(t => t.id));
        }
        selectedSet.add(tab.id);
        preferredSourceId = tab.id;
        chrome.runtime.sendMessage({ type: "SET_PREFERRED_SOURCE", tabId: tab.id }).catch(() => {});
        syncSelectionToBg();
        renderShareView();
      });

      li.append(cb, titleEl, srcBtn);
      callList.appendChild(li);
    }

    const allChecked = checkedIds.length === callTabs.length;
    btnSelectAll.textContent = allChecked ? "取消全选" : "全选";

    if (orderedIds.length === 0) {
      btnStartShare.disabled = true;
      btnStartShare.textContent = "▶ 请至少勾选 1 个通话";
    } else {
      btnStartShare.disabled = false;
      btnStartShare.textContent =
        orderedIds.length === 1
          ? "▶ 在所选 1 个通话中开启共享"
          : `▶ 一键同步共享到 ${orderedIds.length} 个通话`;
    }

    renderTopPills();
  }

  function syncSelectionToBg() {
    const ordered = getOrderedShareIds();
    chrome.runtime.sendMessage({ type: "UPDATE_SELECTION", tabIds: ordered }).catch(() => {});
  }

  // ---- 渲染音频拉线视图 ----
  function renderAudioView() {
    const preset = audioPresets.getPreset(audioState.presetId);
    btnAudioSwitch.setAttribute("aria-checked", String(audioState.enabled));
    audioGlobalStateText.textContent = audioState.enabled
      ? `全网站已开启 · 当前为「${preset.label}」`
      : "已全局关闭（网页将使用浏览器默认麦克风设置）";

    for (const radio of presetRadios) {
      radio.checked = radio.value === preset.id;
      radio.disabled = audioBusy;
    }

    const page = audioState.page || {
      tone: "neutral",
      needsReload: false,
      text: "正在读取网页状态…",
      hint: ""
    };
    audioPageBox.dataset.tone = page.tone || "neutral";
    audioPageTitle.textContent = page.text || "";
    audioPageHint.textContent = page.hint || "";
    btnReloadPage.hidden = !page.needsReload;

    if (audioState.origin) {
      siteOriginText.textContent = audioState.origin;
      btnSiteExclude.disabled = audioBusy || !audioState.enabled;
      if (audioState.siteExcluded) {
        btnSiteExclude.classList.add("excluded");
        btnSiteExclude.textContent = "恢复此网站拉线";
      } else {
        btnSiteExclude.classList.remove("excluded");
        btnSiteExclude.textContent = "暂停此网站";
      }
    } else {
      siteOriginText.textContent = "请打开普通网页后可单独设置站点例外";
      btnSiteExclude.disabled = true;
      btnSiteExclude.classList.remove("excluded");
      btnSiteExclude.textContent = "暂停此网站";
    }

    renderTopPills();
  }

  // ---- 初始化加载 ----
  async function loadDashboard() {
    verText.textContent = "v" + chrome.runtime.getManifest().version;
    try {
      const res = await chrome.runtime.sendMessage({ type: "GET_DASHBOARD" });
      if (!res || !res.ok) throw new Error("后台暂未就绪");
      callTabs = res.tabs || [];
      shareState = res.shareState || shareState;
      preferredSourceId = shareState.preferredSourceTabId ?? null;
      if (Array.isArray(shareState.selectedTabIds)) {
        selectedSet = new Set(shareState.selectedTabIds);
      } else {
        selectedSet = null;
      }
      if (res.audio && res.audio.ok) {
        audioState = res.audio;
      }
      // 智能默认页签：如果当前没有打开 Messenger 通话，且音频页需要刷新或用户正在普通语音网页，保持清晰提示
      renderShareView();
      renderAudioView();
    } catch {
      showToast("正在唤醒插件后台，请重新点击图标");
    }
  }

  // ---- 多群共享交互事件 ----
  btnSelectAll.addEventListener("click", () => {
    if (callTabs.length === 0) return;
    const currentlyAll = getEffectiveSelectedIds().length === callTabs.length;
    selectedSet = currentlyAll ? new Set() : new Set(callTabs.map(t => t.id));
    syncSelectionToBg();
    renderShareView();
  });

  btnRefreshTabs.addEventListener("click", async () => {
    btnRefreshTabs.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: "REFRESH_TABS" });
      if (res && res.ok) {
        callTabs = res.tabs || [];
        if (res.shareState) shareState = res.shareState;
        // 如果之前有保存勾选，保留已勾选且仍存在的通话，同时自动纳入新打开的通话避免遗漏
        if (selectedSet !== null && selectedSet.size > 0) {
          const validIds = new Set(callTabs.map(t => t.id));
          for (const oldId of [...selectedSet]) {
            if (!validIds.has(oldId)) selectedSet.delete(oldId);
          }
        }
        renderShareView();
        showToast(`已刷新，检测到 ${callTabs.length} 个群组通话`);
      }
    } finally {
      btnRefreshTabs.disabled = false;
    }
  });

  btnStartShare.addEventListener("click", async () => {
    const orderedIds = getOrderedShareIds();
    if (orderedIds.length < 1) return;
    btnStartShare.disabled = true;
    btnStartShare.textContent = "⏳ 正在唤醒主窗口屏幕选择框…";
    try {
      const res = await chrome.runtime.sendMessage({
        type: "START_SHARING",
        tabIds: orderedIds
      });
      if (res && res.ok) {
        shareState.sharing = true;
        shareState.sourceTabId = orderedIds[0];
        shareState.receiverTabs = orderedIds.slice(1);
        renderShareView();
      } else {
        shareHintBox.textContent = "⚠️ " + ((res && res.error) || "共享未启动，请刷新列表后重试");
        renderShareView();
      }
    } catch (err) {
      shareHintBox.textContent = "⚠️ 启动异常：" + (err.message || "请重试");
      renderShareView();
    }
  });

  btnStopShare.addEventListener("click", async () => {
    btnStopShare.disabled = true;
    btnStopShare.textContent = "⏳ 正在停止全部共享…";
    try {
      await chrome.runtime.sendMessage({ type: "STOP_SHARING" });
      shareState.sharing = false;
      shareState.sourceTabId = null;
      shareState.receiverTabs = [];
      const res = await chrome.runtime.sendMessage({ type: "REFRESH_TABS" }).catch(() => null);
      if (res && res.tabs) callTabs = res.tabs;
      renderShareView();
      showToast("已停止全部群组的屏幕共享");
    } finally {
      btnStopShare.disabled = false;
      btnStopShare.textContent = "⏹ 一键停止所有群共享";
    }
  });

  async function handleBatchCamera(enable) {
    const targetBtn = enable ? btnCamAllOn : btnCamAllOff;
    const origText = targetBtn.textContent;
    btnCamAllOn.disabled = true;
    btnCamAllOff.disabled = true;
    targetBtn.textContent = enable ? "⏳ 开启中…" : "⏳ 关闭中…";
    try {
      const res = await chrome.runtime.sendMessage({
        type: "TOGGLE_ALL_CAMERAS_FROM_POPUP",
        enable,
        onlySelected: chkCamOnlySelected.checked
      });
      const count = res && typeof res.succeeded === "number" ? res.succeeded : 0;
      showToast(
        count > 0
          ? `已在 ${count} 个通话窗口中${enable ? "开启" : "关闭"}摄像头`
          : "未检测到需要操作的通话窗口"
      );
    } finally {
      btnCamAllOn.disabled = false;
      btnCamAllOff.disabled = false;
      targetBtn.textContent = origText;
    }
  }

  btnCamAllOn.addEventListener("click", () => handleBatchCamera(true));
  btnCamAllOff.addEventListener("click", () => handleBatchCamera(false));

  // ---- 音频拉线交互事件 ----
  async function applyAudioPatch(patch, toastMsg) {
    if (audioBusy) return;
    audioBusy = true;
    btnAudioSwitch.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: "AUDIO_UPDATE", ...patch });
      if (res && res.ok) {
        audioState = res;
        if (toastMsg) showToast(toastMsg);
      }
    } finally {
      audioBusy = false;
      btnAudioSwitch.disabled = false;
      renderAudioView();
    }
  }

  btnAudioSwitch.addEventListener("click", () => {
    const next = !audioState.enabled;
    applyAudioPatch(
      { enabled: next },
      next ? "已开启网页音频拉线处理（刷新网页生效）" : "已关闭网页音频拉线处理"
    );
  });

  for (const radio of presetRadios) {
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      const preset = audioPresets.getPreset(radio.value);
      applyAudioPatch(
        { presetId: preset.id, enabled: true },
        `已切换为「${preset.label}」`
      );
    });
  }

  btnSiteExclude.addEventListener("click", () => {
    if (!audioState.origin) return;
    const nextExclude = !audioState.siteExcluded;
    applyAudioPatch(
      { toggleOrigin: audioState.origin, exclude: nextExclude },
      nextExclude ? "已在此网站暂停拉线" : "已在此网站恢复拉线"
    );
  });

  btnReloadPage.addEventListener("click", async () => {
    btnReloadPage.disabled = true;
    btnReloadPage.textContent = "⏳ 正在刷新网页…";
    try {
      const res = await chrome.runtime.sendMessage({ type: "RELOAD_ACTIVE_TAB" });
      if (res && res.reloaded) {
        showToast("正在刷新当前网页…");
        setTimeout(async () => {
          const fresh = await chrome.runtime.sendMessage({ type: "AUDIO_GET_STATUS" }).catch(() => null);
          if (fresh && fresh.ok) {
            audioState = fresh;
            renderAudioView();
          }
          btnReloadPage.disabled = false;
          btnReloadPage.textContent = "🔄 立即刷新当前网页使其生效";
        }, 1200);
        return;
      }
    } catch {}
    btnReloadPage.disabled = false;
    btnReloadPage.textContent = "🔄 立即刷新当前网页使其生效";
  });

  // ---- 诊断与工具页签（纯安全 DOM 节点渲染，零 HTML 拼接汇点，物理免疫 DOM XSS） ----
  function makeDiagRow(label, valueText, valueClass = "", isStrong = false) {
    const row = document.createElement("div");
    row.className = "diag-row";
    const left = document.createElement("span");
    left.textContent = label;
    const right = document.createElement(isStrong ? "strong" : "span");
    if (valueClass) right.className = valueClass;
    right.textContent = String(valueText ?? "");
    row.append(left, right);
    return row;
  }

  function makeDiagTitle(text) {
    const el = document.createElement("div");
    el.className = "diag-sec-title";
    el.textContent = text;
    return el;
  }

  function renderDiagReport(data) {
    diagOutput.replaceChildren();
    if (!data || !data.ok) {
      const errDiv = document.createElement("div");
      errDiv.className = "t-bad";
      errDiv.textContent = "读取诊断信息失败，请重试。";
      diagOutput.appendChild(errDiv);
      return;
    }

    const preset = audioPresets.getPreset(data.audio?.presetId);
    const tabs = data.tabs || [];
    const okScripts = tabs.filter(t => t.injected).length;
    const errTabs = tabs.filter(t => t.error).length;

    const frag = document.createDocumentFragment();
    frag.append(
      makeDiagRow("插件版本", `v${data.version || ""}`, "", true),
      makeDiagRow("音频拉线总开关", data.audio?.enabled ? "已开启" : "已关闭", data.audio?.enabled ? "t-ok" : "t-warn"),
      makeDiagRow("当前音频模式", preset.label),
      makeDiagRow("当前网页检测", data.audio?.currentPage?.text || "-"),
      makeDiagRow("例外暂停网站数", `${data.audio?.excludedCount || 0} 个`),
      makeDiagTitle("多群屏幕共享状态"),
      makeDiagRow("共享运行状态", data.sharing?.active ? "正在共享中" : "待命中", data.sharing?.active ? "t-ok" : ""),
      makeDiagRow("检测到的群组通话", `${data.sharing?.callTabCount || 0} 个`),
      makeDiagRow("通话脚本响应正常", `${okScripts}/${tabs.length}`, okScripts === tabs.length ? "t-ok" : "t-warn"),
      makeDiagRow("异常窗口数", `${errTabs} 个`, errTabs > 0 ? "t-bad" : "t-ok")
    );

    if (tabs.length > 0) {
      frag.appendChild(makeDiagTitle("各通话窗口明细"));
      for (const t of tabs) {
        const roleLabel = t.role === "source" ? "主源" : t.role === "receiver" ? "接收" : "待命";
        let statusText = "等待唤醒";
        let statusCls = "t-warn";
        if (t.error) {
          statusText = String(t.error);
          statusCls = "t-bad";
        } else if (t.consumed) {
          statusText = "画面已同步";
          statusCls = "t-ok";
        } else if (t.injected) {
          statusText = `正常 · 镜头${t.cameraOn ? "开" : "关"}`;
          statusCls = "t-ok";
        }
        frag.appendChild(makeDiagRow(`窗口 #${t.tabId} (${roleLabel})`, statusText, statusCls));
      }
    }

    diagOutput.appendChild(frag);
  }

  btnRunDiag.addEventListener("click", async () => {
    btnRunDiag.disabled = true;
    btnRunDiag.textContent = "⏳ 体检中…";
    try {
      const diag = await chrome.runtime.sendMessage({ type: "GET_DIAGNOSTICS" });
      renderDiagReport(diag);
      showToast("全面体检已完成");
    } finally {
      btnRunDiag.disabled = false;
      btnRunDiag.textContent = "🔍 一键全面体检";
    }
  });

  btnExportDiag.addEventListener("click", async () => {
    btnExportDiag.disabled = true;
    try {
      const diag = await chrome.runtime.sendMessage({ type: "GET_DIAGNOSTICS" });
      const blob = new Blob([JSON.stringify(diag || {}, null, 2)], {
        type: "application/json;charset=utf-8"
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      a.href = url;
      a.download = `browser-call-studio-diag-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("已导出脱敏诊断报告");
    } finally {
      btnExportDiag.disabled = false;
    }
  });

  btnClearLogs.addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "CLEAR_LOGS" });
    diagOutput.textContent = "内存诊断日志已清空。";
    showToast("已清空诊断缓存");
  });

  // 实时监听后台推送的状态更新
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (sender.id !== chrome.runtime.id || sender.tab || !msg) return;
    if (msg.type === "STATE_UPDATE" && msg.state) {
      shareState = msg.state;
      renderShareView();
    }
  });

  // 仅当打开「音频拉线」标签页时低频刷新音轨实时状态，关闭面板自动销毁，后台零常驻消耗
  const pollTimer = setInterval(async () => {
    if (document.getElementById("tabAudio").hidden || audioBusy) return;
    const res = await chrome.runtime.sendMessage({ type: "AUDIO_GET_STATUS" }).catch(() => null);
    if (res && res.ok) {
      audioState = res;
      renderAudioView();
    }
  }, 2500);

  window.addEventListener("pagehide", () => clearInterval(pollTimer), { once: true });

  loadDashboard();
})();
