"use client";

/**
 * ApiConfigContext - API 节点配置的单一数据源（支持多套配置手动切换）
 *
 * 数据结构（localStorage）：
 *  - image-gen-api-profiles: ApiProfile[]（多个节点：名称 + baseUrl + apiKey + proxyUrl）
 *  - image-gen-api-active:   当前激活 profile 的 id
 *
 * 迁移：老版本只有 image-gen-api-key/base-url/proxy-url 三个平铺键。
 * 首次加载时若存在旧键且无 profiles，自动迁移为一个 profile（保持向后兼容），
 * 旧键保留不删（防止旧版本代码回写丢失）。
 *
 * 对下游的兼容：useApiConfig() 仍然暴露 apiKey/baseUrl/proxyUrl 三个字段
 * （取自当前激活的 profile），useImageGeneration / useModels / buildApiHeaders
 * 的消费方式完全不变。
 *
 * 响应式机制：同标签页用自定义事件通知，跨标签页订阅原生 'storage' 事件。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

// ============================================================
// localStorage 存储 key
// ============================================================
const LEGACY_API_KEY = "image-gen-api-key";
const LEGACY_BASE_URL = "image-gen-base-url";
const LEGACY_PROXY_URL = "image-gen-proxy-url";
const PROFILES_STORAGE_KEY = "image-gen-api-profiles";
const ACTIVE_STORAGE_KEY = "image-gen-api-active";
/** 提示词优化接口（独立于生图节点：自己填 Base URL / Key / 模型） */
const OPTIMIZE_CONFIG_KEY = "image-gen-optimize-config";
/** 旧版：优化走某个节点 id（已废弃，仅用于一次性迁移） */
const LEGACY_OPTIMIZE_NODE_KEY = "image-gen-optimize-node";

// 自定义事件名：同标签页内多组件间通知（'storage' 事件只在跨标签页触发）
const CHANGE_EVENT = "image-gen-api-config-change";

/** 一个 API 节点配置 */
export interface ApiProfile {
  /** 稳定 id（生成后不变，用于切换/删除定位） */
  id: string;
  /** 节点显示名（如「快快API」「官方」），仅用于 UI 区分 */
  name: string;
  /** 该节点的上游 baseURL（对应 x-base-url） */
  baseUrl: string;
  /** 该节点的 API Key（对应 x-api-key） */
  apiKey: string;
  /** 可选代理（对应 x-proxy-url） */
  proxyUrl: string;
  /**
   * 中转站「系统访问令牌」（NewAPI 控制台的令牌，**不是**生图用的 sk- Key）。
   * 只有日志接口认它：用来查这次生图走了哪个令牌/分组、扣了多少钱。
   */
  accessToken?: string;
  /** 手动补充的模型 id（上游 /v1/models 未返回、或端点类型识别不到的模型） */
  customModels?: string[];
  /** @deprecated 旧版把优化模型存在节点上；现在改存 OptimizeConfig.model（仅迁移时读取） */
  optimizeModel?: string;
}

/** 提示词优化接口：独立于生图节点，由用户自己填写并保存 */
export interface OptimizeConfig {
  /** Base URL（含 /v1）；留空则回落到当前激活节点 */
  baseUrl: string;
  apiKey: string;
  proxyUrl: string;
  /** 钉死的对话模型（留空 = 服务端自动挑） */
  model: string;
}

export const EMPTY_OPTIMIZE_CONFIG: OptimizeConfig = {
  baseUrl: "",
  apiKey: "",
  proxyUrl: "",
  model: "",
};

export interface ApiConfig {
  /** 当前激活的 profile（无任何配置时为 null） */
  activeProfile: ApiProfile | null;
  /** 全部配置（顺序即 UI 展示顺序） */
  profiles: ApiProfile[];
  /** 当前激活 profile 的 id（无则为空串） */
  activeId: string;
  /** 新增/更新一个 profile（按 id 匹配；无 id 则生成新 profile 并激活），返回最终 id */
  saveProfile: (profile: Omit<ApiProfile, "id"> & { id?: string }) => string;
  /** 删除一个 profile；若删除的是激活项则顺延激活第一个 */
  removeProfile: (id: string) => void;
  /** 切换当前激活的 profile */
  setActiveId: (id: string) => void;
  /** 提示词优化接口（独立配置；未填写时回落到当前激活节点） */
  optimizeConfig: OptimizeConfig;
  /** 保存优化接口配置 */
  saveOptimizeConfig: (config: OptimizeConfig) => void;
  // ---- 兼容字段：下游 hooks 继续按单配置消费 ----
  /** 当前激活 profile 的 apiKey（等价 activeProfile?.apiKey） */
  apiKey: string;
  baseUrl: string;
  proxyUrl: string;
}

const ApiConfigContext = createContext<ApiConfig | null>(null);

// ============================================================
// localStorage 读写工具（内部使用，不导出）
// ============================================================

function readStorage(key: string): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function writeStorage(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    if (value) {
      window.localStorage.setItem(key, value);
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // 忽略写入失败（隐私模式/QuotaExceeded）
  }
}

function genProfileId(): string {
  return `profile-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 解析 profiles；坏数据返回空数组 */
function parseProfiles(raw: string): ApiProfile[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list
      .filter((p) => p && typeof p === "object" && typeof p.id === "string")
      .map((p: Partial<ApiProfile>) => ({
        id: p.id as string,
        name: typeof p.name === "string" ? p.name : "",
        baseUrl: typeof p.baseUrl === "string" ? p.baseUrl : "",
        apiKey: typeof p.apiKey === "string" ? p.apiKey : "",
        proxyUrl: typeof p.proxyUrl === "string" ? p.proxyUrl : "",
        accessToken: typeof p.accessToken === "string" ? p.accessToken : "",
        customModels: Array.isArray(p.customModels)
          ? p.customModels.filter((m): m is string => typeof m === "string")
          : [],
        optimizeModel: typeof p.optimizeModel === "string" ? p.optimizeModel : "",
      }));
  } catch {
    return [];
  }
}

/** 读取全部 profiles，并处理旧版本平铺键的一次性迁移 */
function loadProfiles(): ApiProfile[] {
  let profiles = parseProfiles(readStorage(PROFILES_STORAGE_KEY));
  if (profiles.length === 0) {
    const legacyKey = readStorage(LEGACY_API_KEY);
    const legacyBase = readStorage(LEGACY_BASE_URL);
    const legacyProxy = readStorage(LEGACY_PROXY_URL);
    if (legacyKey || legacyBase || legacyProxy) {
      // 老配置迁移为第一个 profile，激活之。迁移后必须删除旧键：
      // 否则用户删空所有 profile 时，这里的 legacy 检查会再次命中，
      // 已删除的"默认节点"被原样复活（删空操作永远不成功）。
      profiles = [
        {
          id: genProfileId(),
          name: "默认节点",
          baseUrl: legacyBase,
          apiKey: legacyKey,
          proxyUrl: legacyProxy,
        },
      ];
      writeStorage(PROFILES_STORAGE_KEY, JSON.stringify(profiles));
      writeStorage(ACTIVE_STORAGE_KEY, profiles[0].id);
      writeStorage(LEGACY_API_KEY, "");
      writeStorage(LEGACY_BASE_URL, "");
      writeStorage(LEGACY_PROXY_URL, "");
    }
  }
  return profiles;
}

function loadActiveId(profiles: ApiProfile[]): string {
  const active = readStorage(ACTIVE_STORAGE_KEY);
  if (active && profiles.some((p) => p.id === active)) return active;
  return profiles[0]?.id ?? "";
}

/** 优化接口配置：存过就原样用，坏数据按"未配置"处理 */
function parseOptimizeConfig(raw: string): OptimizeConfig | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object") return null;
    return {
      baseUrl: typeof v.baseUrl === "string" ? v.baseUrl : "",
      apiKey: typeof v.apiKey === "string" ? v.apiKey : "",
      proxyUrl: typeof v.proxyUrl === "string" ? v.proxyUrl : "",
      model: typeof v.model === "string" ? v.model : "",
    };
  } catch {
    return null;
  }
}

/**
 * 读取优化接口配置。
 * 旧版本（优化走某个节点 id）做一次性迁移：把该节点的地址/Key/模型搬进独立配置，再删除旧键。
 */
function loadOptimizeConfig(profiles: ApiProfile[]): OptimizeConfig {
  const saved = parseOptimizeConfig(readStorage(OPTIMIZE_CONFIG_KEY));
  if (saved) return saved;

  const legacyNodeId = readStorage(LEGACY_OPTIMIZE_NODE_KEY);
  if (legacyNodeId) {
    const node = profiles.find((p) => p.id === legacyNodeId);
    if (node) {
      const migrated: OptimizeConfig = {
        baseUrl: node.baseUrl,
        apiKey: node.apiKey,
        proxyUrl: node.proxyUrl,
        model: node.optimizeModel ?? "",
      };
      writeStorage(OPTIMIZE_CONFIG_KEY, JSON.stringify(migrated));
      writeStorage(LEGACY_OPTIMIZE_NODE_KEY, "");
      return migrated;
    }
    writeStorage(LEGACY_OPTIMIZE_NODE_KEY, "");
  }
  return EMPTY_OPTIMIZE_CONFIG;
}

/** 序列化 + 广播（写入后所有消费方同步刷新） */
function persist(profiles: ApiProfile[], activeId: string): void {
  writeStorage(PROFILES_STORAGE_KEY, JSON.stringify(profiles));
  writeStorage(ACTIVE_STORAGE_KEY, activeId);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

// ============================================================
// Provider 实现
// ============================================================

export function ApiConfigProvider({ children }: { children: ReactNode }) {
  // 初始值为空：服务端与客户端首帧一致（hydration 安全），挂载后从 localStorage 同步
  const [state, setState] = useState<{
    profiles: ApiProfile[];
    activeId: string;
    optimizeConfig: OptimizeConfig;
  }>({
    profiles: [],
    activeId: "",
    optimizeConfig: EMPTY_OPTIMIZE_CONFIG,
  });

  useEffect(() => {
    const refresh = () => {
      const profiles = loadProfiles();
      setState({
        profiles,
        activeId: loadActiveId(profiles),
        optimizeConfig: loadOptimizeConfig(profiles),
      });
    };

    refresh();
    const handleStorage = (e: StorageEvent) => {
      if (
        e.key === PROFILES_STORAGE_KEY ||
        e.key === ACTIVE_STORAGE_KEY ||
        e.key === OPTIMIZE_CONFIG_KEY ||
        e.key === LEGACY_OPTIMIZE_NODE_KEY ||
        e.key === LEGACY_API_KEY ||
        e.key === LEGACY_BASE_URL ||
        e.key === LEGACY_PROXY_URL
      ) {
        refresh();
      }
    };
    window.addEventListener("storage", handleStorage);
    window.addEventListener(CHANGE_EVENT, refresh);
    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener(CHANGE_EVENT, refresh);
    };
  }, []);

  const saveProfile = useCallback(
    (profile: Omit<ApiProfile, "id"> & { id?: string }): string => {
      const profiles = loadProfiles();
      const activeId = loadActiveId(profiles);
      if (profile.id) {
        const idx = profiles.findIndex((p) => p.id === profile.id);
        if (idx >= 0) {
          const next = [...profiles];
          next[idx] = {
            ...next[idx],
            ...profile,
            id: profile.id,
            customModels: profile.customModels ?? next[idx].customModels ?? [],
            optimizeModel: profile.optimizeModel ?? next[idx].optimizeModel ?? "",
          };
          persist(next, activeId);
          return profile.id;
        }
        // id 未命中：该节点已被（可能是另一标签页）删除。
        // 不能沿用旧 id 走创建分支——那会以相同 id"复活"已删节点，
        // 且已持有该 id 引用的界面会与用户"已删除"的心智冲突。
      }
      const created: ApiProfile = {
        id: genProfileId(),
        name: profile.name,
        baseUrl: profile.baseUrl,
        apiKey: profile.apiKey,
        proxyUrl: profile.proxyUrl,
        accessToken: profile.accessToken ?? "",
        customModels: profile.customModels ?? [],
        optimizeModel: profile.optimizeModel ?? "",
      };
      // 新建即激活
      persist([...profiles, created], created.id);
      return created.id;
    },
    []
  );

  const removeProfile = useCallback((id: string) => {
    const profiles = loadProfiles();
    const next = profiles.filter((p) => p.id !== id);
    const activeId = loadActiveId(profiles);
    // 删除激活项则顺延到第一个；删空则清空激活
    const nextActive = activeId === id ? (next[0]?.id ?? "") : activeId;
    persist(next, nextActive);
  }, []);

  const setActiveId = useCallback((id: string) => {
    const profiles = loadProfiles();
    if (!profiles.some((p) => p.id === id)) return;
    persist(profiles, id);
  }, []);

  const saveOptimizeConfig = useCallback((config: OptimizeConfig) => {
    const normalized: OptimizeConfig = {
      baseUrl: config.baseUrl.trim(),
      apiKey: config.apiKey.trim(),
      proxyUrl: config.proxyUrl.trim(),
      model: config.model.trim(),
    };
    // 全空视为"未配置"，直接删键（回落到当前节点）
    const isEmpty =
      !normalized.baseUrl && !normalized.apiKey && !normalized.proxyUrl && !normalized.model;
    writeStorage(OPTIMIZE_CONFIG_KEY, isEmpty ? "" : JSON.stringify(normalized));
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }, []);

  const activeProfile = useMemo(
    () => state.profiles.find((p) => p.id === state.activeId) ?? null,
    [state.profiles, state.activeId]
  );

  const ctxValue = useMemo<ApiConfig>(
    () => ({
      activeProfile,
      profiles: state.profiles,
      activeId: state.activeId,
      saveProfile,
      removeProfile,
      setActiveId,
      optimizeConfig: state.optimizeConfig,
      saveOptimizeConfig,
      // 兼容字段（下游 hooks 按单配置消费，语义不变）
      apiKey: activeProfile?.apiKey ?? "",
      baseUrl: activeProfile?.baseUrl ?? "",
      proxyUrl: activeProfile?.proxyUrl ?? "",
    }),
    [
      activeProfile,
      state.profiles,
      state.activeId,
      state.optimizeConfig,
      saveProfile,
      removeProfile,
      setActiveId,
      saveOptimizeConfig,
    ]
  );

  return (
    <ApiConfigContext.Provider value={ctxValue}>
      {children}
    </ApiConfigContext.Provider>
  );
}

// ============================================================
// 消费 hook
// ============================================================

export function useApiConfig(): ApiConfig {
  const ctx = useContext(ApiConfigContext);
  if (!ctx) {
    throw new Error(
      "useApiConfig must be used within <ApiConfigProvider>. " +
        "Wrap your app root in <ApiConfigProvider> in app/layout.tsx."
    );
  }
  return ctx;
}
