// byUS小序 · 全能通话与拉线助手 (Browser Call Studio)
// 音频拉线预设、麦克风错误解释与多帧状态汇总引擎
"use strict";

(() => {
  const AUDIO_PRESETS = Object.freeze({
    "line-in": Object.freeze({
      id: "line-in",
      label: "专业拉线模式",
      badge: "推荐",
      summary: "启用远端回声抑制 (remote-only)，关闭自动增益与降噪，适合 VoiceMeeter / 立体声混音",
      desired: Object.freeze({
        echoCancellation: "remote-only",
        autoGainControl: false,
        noiseSuppression: false
      }),
      verifiedText: "远端回声抑制已启用 (拉线模式)",
      verifiedHint: "浏览器已确认回传 remote-only 且已关闭自动增益与降噪；伴奏与通话互听效果以实际通话为准。"
    }),
    "studio-raw": Object.freeze({
      id: "studio-raw",
      label: "纯净原声模式",
      badge: "无损",
      summary: "彻底关闭回声消除、自动增益与降噪，适合佩戴监听耳机与专业声卡高保真传输",
      desired: Object.freeze({
        echoCancellation: false,
        autoGainControl: false,
        noiseSuppression: false
      }),
      verifiedText: "纯净原声模式已启用",
      verifiedHint: "已关闭全部三项浏览器音频加工；请务必佩戴耳机，防止扬声器声音串入造成回声啸叫。"
    }),
    "voice-clear": Object.freeze({
      id: "voice-clear",
      label: "人声清晰模式",
      badge: "日常",
      summary: "开启回声消除、自动增益与降噪，适合不用虚拟声卡、直接用普通麦克风聊天",
      desired: Object.freeze({
        echoCancellation: true,
        autoGainControl: true,
        noiseSuppression: true
      }),
      verifiedText: "人声清晰模式已启用",
      verifiedHint: "已开启回声消除与降噪保护，适合普通麦克风日常语音通话。"
    })
  });

  const MICROPHONE_ERRORS = Object.freeze({
    NotAllowedError: "麦克风权限未允许。请点击浏览器地址栏左侧的锁头/设置图标开启网站麦克风权限。",
    NotFoundError: "未找到所选输入设备。请检查 VoiceMeeter 或麦克风是否正常运行、网页内设备是否选对。",
    NotReadableError: "输入设备无法读取。请检查声卡连接，或是否被其他软件独占占用。",
    OverconstrainedError: "当前浏览器或设备不支持远端回声抑制 (remote-only)。请升级 Chrome/Edge 至 151+，或切换为「纯净原声模式」后刷新重试。",
    AbortError: "音频采集中断。请检查音频设备状态后重新发起通话。",
    SecurityError: "当前页面安全策略不允许使用麦克风，请确认使用的是 HTTPS 加密网页。",
    InvalidStateError: "页面暂时无法采集音频，请刷新通话网页后重试。",
    TypeError: "网页发起了不兼容的音频请求参数，可尝试在此网站暂停拉线并刷新对比。",
    UnknownError: "麦克风请求失败，请点击下方「立即刷新当前网页」后重试。"
  });

  function isValidPresetId(value) {
    return typeof value === "string" && Object.hasOwn(AUDIO_PRESETS, value);
  }

  function getPreset(presetId) {
    return isValidPresetId(presetId) ? AUDIO_PRESETS[presetId] : AUDIO_PRESETS["line-in"];
  }

  function isValidDiagnostic(item) {
    if (!item || typeof item !== "object") return false;
    if (typeof item.version !== "string" || item.version.length > 32) return false;
    if (typeof item.preset !== "string" || !isValidPresetId(item.preset)) return false;
    if (typeof item.available !== "boolean" || typeof item.hooked !== "boolean") return false;
    const counters = ["live", "processing", "unknown", "muted", "pending"];
    for (const key of counters) {
      if (!Number.isSafeInteger(item[key]) || item[key] < 0 || item[key] > 10000) return false;
    }
    if (item.processing > item.live || item.unknown > item.live || item.muted > item.live) return false;
    return item.error === null || Object.hasOwn(MICROPHONE_ERRORS, item.error);
  }

  function summarizeFrames(rawResults, options) {
    const {
      enabled = true,
      presetId = "line-in",
      siteExcluded = false,
      version = "3.0.1"
    } = options || {};
    const preset = getPreset(presetId);
    const frames = (Array.isArray(rawResults) ? rawResults : [])
      .map(entry => entry && entry.result)
      .filter(item => item && typeof item === "object" && item.version);

    if (!enabled) {
      return frames.length > 0
        ? {
            code: "reload-off",
            tone: "warn",
            needsReload: true,
            text: "已关闭 · 需刷新网页生效",
            hint: "点击右侧「立即刷新网页」，即可移除当前页面中的音频拉线拦截。"
          }
        : {
            code: "off",
            tone: "neutral",
            needsReload: false,
            text: "音频拉线已全局关闭",
            hint: "开启后并刷新通话网页，即可自动应用音频处理规则。"
          };
    }

    if (siteExcluded) {
      return frames.length > 0
        ? {
            code: "reload-excluded",
            tone: "warn",
            needsReload: true,
            text: "此网站已暂停 · 需刷新生效",
            hint: "已将当前网站加入例外名单，请刷新页面以恢复网站默认麦克风行为。"
          }
        : {
            code: "site-excluded",
            tone: "neutral",
            needsReload: false,
            text: "当前网站已暂停拉线",
            hint: "此网站使用浏览器默认音频设置，其他网站的拉线模式不受影响。"
          };
    }

    if (frames.length === 0 || frames.some(f => f.version !== version || f.preset !== preset.id)) {
      return {
        code: "reload-needed",
        tone: "warn",
        needsReload: true,
        text: "设置已更新 · 请刷新当前网页",
        hint: "当前页面尚未加载最新的「" + preset.label + "」配置，请刷新网页后再发起通话。"
      };
    }

    if (frames.some(f => !isValidDiagnostic(f))) {
      return {
        code: "invalid-diag",
        tone: "warn",
        needsReload: true,
        text: "页面返回状态异常",
        hint: "网页可能篡改或中断了状态检测，请刷新网页后重试。"
      };
    }

    const sum = key => frames.reduce((acc, item) => acc + Math.min(10000, Math.max(0, item[key])), 0);
    const errFrame = frames.find(item => item.error && Object.hasOwn(MICROPHONE_ERRORS, item.error));
    if (errFrame) {
      return {
        code: "capture-error",
        tone: "bad",
        needsReload: false,
        text: "麦克风采集请求失败",
        hint: MICROPHONE_ERRORS[errFrame.error]
      };
    }

    if (sum("processing") > 0) {
      return {
        code: "mismatch",
        tone: "warn",
        needsReload: true,
        text: "当前音轨参数未完全匹配",
        hint: "网页中已有在插件生效前创建的旧音轨，请刷新网页并重新接通通话。"
      };
    }

    if (sum("live") > 0) {
      if (frames.some(f => f.available && !f.hooked)) {
        return {
          code: "hook-overridden",
          tone: "warn",
          needsReload: true,
          text: "网页音频接口被其他脚本覆盖",
          hint: "检测到页面改写了采集接口，后续新通话可能无法保持预设，建议刷新重试。"
        };
      }
      if (sum("unknown") > 0) {
        return {
          code: "partial-unknown",
          tone: "warn",
          needsReload: false,
          text: "正在采集 · 浏览器未完整回报参数",
          hint: "麦克风正在工作，但浏览器未返回全部三项设置详情，请以实际听感为准。"
        };
      }
      if (sum("muted") > 0) {
        return {
          code: "verified-muted",
          tone: "warn",
          needsReload: false,
          text: preset.label + "已就绪 · 音轨静音中",
          hint: "参数已生效，但当前麦克风处于静音或无输入状态，请检查通话页麦克风按钮。"
        };
      }
      return {
        code: "verified",
        tone: "good",
        needsReload: false,
        text: preset.verifiedText,
        hint: preset.verifiedHint
      };
    }

    if (sum("pending") > 0) {
      return {
        code: "pending",
        tone: "neutral",
        needsReload: false,
        text: "正在等待麦克风权限确认…",
        hint: "请在浏览器弹出的麦克风权限提示框中点击「允许」。"
      };
    }

    if (frames.some(f => f.available && f.hooked)) {
      return {
        code: "ready",
        tone: "good",
        needsReload: false,
        text: "已就绪 · 等待开始通话",
        hint: "「" + preset.label + "」已挂载！请在网页中选择输入设备并开始语音/视频通话。"
      };
    }

    return {
      code: "unavailable",
      tone: "neutral",
      needsReload: false,
      text: "当前页面暂不支持麦克风采集",
      hint: "仅支持安全加密网页 (HTTPS) 使用麦克风功能。"
    };
  }

  const api = Object.freeze({
    AUDIO_PRESETS,
    MICROPHONE_ERRORS,
    isValidPresetId,
    getPreset,
    isValidDiagnostic,
    summarizeFrames
  });

  globalThis.BCAudioPresets = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
