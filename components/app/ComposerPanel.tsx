"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { toast } from "sonner";
import { BananaOptions } from "@/components/input/BananaOptions";
import { GenerateOptions, type GenerateOptionsProps } from "@/components/input/GenerateOptions";
import { PromptEditor } from "@/components/input/PromptEditor";
import { PromptGuide } from "@/components/input/PromptGuide";
import { ReferenceStrip } from "@/components/input/ReferenceStrip";
import { ReferenceRepaintPicker } from "@/components/overlays/ReferenceRepaintPicker";
import { TaskList } from "@/components/results/TaskList";
import {
  capabilitySummary,
  probeMaxTier,
  readSizeCapabilities,
  type ProbeResult,
} from "@/lib/client/capabilities";
import type { GenerateRequest } from "@/lib/client/engine";
import {
  createOptimizeController,
  resolveOptimizeEndpoint,
  type OptimizeController,
  type OptimizeToast,
} from "@/lib/client/optimize";
import { REMOVAL_TOASTS, rewritePromptAfterRemoval } from "@/lib/client/reference-input";
import { catalogForActiveMode, catalogForNode, profileMatchesMode, reconcileSelectedModel, resolveActiveProfileForMode, resolveNodeB } from "@/lib/client/routing";
import type { BrowserRuntime } from "@/lib/client/runtime";
import { useConfigStore, useSettingsStore, useTaskStore } from "@/lib/client/state";
import { capabilityKey, type ApiProfile } from "@/lib/client/storage";
import { bananaModelTier, isBananaImageModel, isGptImageModel, SIZES, supportsOutputFormat } from "@/lib/core/rules";

type ModelItem = GenerateOptionsProps["models"][number];

function toNodeRef(profile: ApiProfile) {
  return {
    id: profile.id,
    name: profile.name || "未命名节点",
    baseUrl: profile.baseUrl,
    proxyUrl: profile.proxyUrl,
  };
}

function errorDescription(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
const REF_ACTION = "flex h-9 w-full items-center justify-center gap-1 rounded-md border text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:cursor-not-allowed disabled:border-border disabled:bg-muted disabled:text-muted-foreground disabled:opacity-60";
const REF_OUTLINE = REF_ACTION + " border-[color:var(--inst-accent)] bg-background text-[color:var(--inst-accent)] hover:bg-[color:var(--inst-accent-weak)]";
const REF_FILLED = REF_ACTION + " border-[color:var(--inst-accent)] bg-[color:var(--inst-accent)] text-[color:var(--inst-on-accent)] hover:opacity-90";

export function ComposerPanel({ runtime }: { runtime: BrowserRuntime }) {
  const prompt = useSettingsStore((s) => s.prompt);
  const references = useSettingsStore((s) => s.references);
  const primaryRefId = useSettingsStore((s) => s.primaryRefId);
  const refQuality = useSettingsStore((s) => s.refQuality);
  const model = useSettingsStore((s) => s.model);
  const size = useSettingsStore((s) => s.size);
  const quality = useSettingsStore((s) => s.quality);
  const n = useSettingsStore((s) => s.n);
  const outputFormat = useSettingsStore((s) => s.outputFormat);
  const compareMode = useSettingsStore((s) => s.compareMode);
  const modelB = useSettingsStore((s) => s.modelB);
  const nodeBId = useSettingsStore((s) => s.nodeBId);
  const mode = useSettingsStore((s) => s.mode);
  const bananaTransparent = useSettingsStore((s) => s.bananaTransparent);
  const bananaSvgLayer = useSettingsStore((s) => s.bananaSvgLayer);
  const bananaLayers = useSettingsStore((s) => s.bananaLayers);
  const bananaLayerCount = useSettingsStore((s) => s.bananaLayerCount);
  const bananaBrandColor = useSettingsStore((s) => s.bananaBrandColor);
  const bananaBrandFont = useSettingsStore((s) => s.bananaBrandFont);

  const setPrompt = useSettingsStore((s) => s.setPrompt);
  const setModel = useSettingsStore((s) => s.setModel);
  const setSize = useSettingsStore((s) => s.setSize);
  const setQuality = useSettingsStore((s) => s.setQuality);
  const setN = useSettingsStore((s) => s.setN);
  const setRefQuality = useSettingsStore((s) => s.setRefQuality);
  const setOutputFormat = useSettingsStore((s) => s.setOutputFormat);
  const setCompareMode = useSettingsStore((s) => s.setCompareMode);
  const setModelB = useSettingsStore((s) => s.setModelB);
  const setNodeBId = useSettingsStore((s) => s.setNodeBId);
  const setMode = useSettingsStore((s) => s.setMode);
  const setPrimaryRef = useSettingsStore((s) => s.setPrimaryRef);
  const setBananaTransparent = useSettingsStore((s) => s.setBananaTransparent);
  const setBananaSvgLayer = useSettingsStore((s) => s.setBananaSvgLayer);
  const setBananaLayers = useSettingsStore((s) => s.setBananaLayers);
  const setBananaLayerCount = useSettingsStore((s) => s.setBananaLayerCount);
  const setBananaBrandColor = useSettingsStore((s) => s.setBananaBrandColor);
  const setBananaBrandFont = useSettingsStore((s) => s.setBananaBrandFont);

  const catalog = useConfigStore((s) => s.catalog);
  const catalogLoading = useConfigStore((s) => s.catalogLoading);
  const catalogError = useConfigStore((s) => s.catalogError);
  const profiles = useConfigStore((s) => s.profiles);
  const activeId = useConfigStore((s) => s.activeId);

  const tasks = useTaskStore((s) => s.tasks);

  const activeProfile = useMemo(() => resolveActiveProfileForMode(profiles, activeId, mode), [profiles, activeId, mode]);
  const activeCatalog = useMemo(() => catalogForActiveMode(catalog, profiles, activeId, mode), [catalog, profiles, activeId, mode]);
  const effectiveModel = reconcileSelectedModel(activeCatalog, model, catalogLoading, mode, outputFormat);

  const models = useMemo<ModelItem[]>(
    () =>
      activeCatalog.map((entry) => ({
        id: entry.modelId,
        name: entry.name,
        supportedSizes: SIZES.map((s) => s.value),
      })),
    [activeCatalog],
  );

  const requestedB = resolveNodeB(profiles, nodeBId, activeId);
  const nodeBProfile = requestedB && profileMatchesMode(requestedB, mode) ? requestedB : activeProfile;
  const isCrossNode = Boolean(nodeBProfile && nodeBProfile.id !== activeProfile?.id);
  const modelsB = useMemo<ModelItem[]>(() => {
    if (!isCrossNode || !nodeBProfile) return models;
    return catalogForNode(catalog, nodeBProfile.id).map((entry) => ({
      id: entry.modelId, name: entry.name, supportedSizes: SIZES.map((s) => s.value),
    }));
  }, [isCrossNode, nodeBProfile, models, catalog]);

  const hasBananaModels = useMemo(() => activeCatalog.some((entry) => isBananaImageModel(entry.modelId)), [activeCatalog]);
  const bananaTier = bananaModelTier(effectiveModel);

  const [sizeCapability, setSizeCapability] = useState<ReturnType<typeof readSizeCapabilities>>({});
  const [capSummary, setCapSummary] = useState("");
  const [capVersion, setCapVersion] = useState(0);
  const [probeState, setProbeState] = useState<"idle" | "confirm" | "running">("idle");
  const [showGuide, setShowGuide] = useState(false);
  const [referencePicker, setReferencePicker] = useState<"repaint" | "layer" | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let cancelled = false;
    const profile = activeProfile;
    if (!profile) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSizeCapability({});
      setCapSummary("");
      return;
    }
    void capabilityKey(profile.id, profile.baseUrl, profile.apiKey)
      .then((baseKey) => {
        if (cancelled) return;
        const now = Date.now();
        setSizeCapability(readSizeCapabilities(runtime.storage, baseKey, now));
        setCapSummary(capabilitySummary(runtime.storage, baseKey, now));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    runtime.storage,
    activeProfile,
    effectiveModel,
    capVersion,
  ]);

  useEffect(() => {
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setProbeState("idle");
  }, [activeId, activeProfile]);

  useEffect(() => {
    return () => {
      probeAbortRef.current?.abort();
    };
  }, []);

  const handleProbeSize = useCallback(() => {
    if (!activeProfile || probeState === "running") return;
    if (probeState === "idle") {
      setProbeState("confirm");
      return;
    }
    const targetProfile = activeProfile;
    const targetId = targetProfile.id;
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbeState("running");
    void (async () => {
      try {
        const baseKey = await capabilityKey(targetProfile.id, targetProfile.baseUrl, targetProfile.apiKey);
        const best = await probeMaxTier({
          fetch: runtime.fetch,
          storage: runtime.storage,
          profile: targetProfile,
          baseKey,
          model: effectiveModel,
          now: Date.now,
          signal: controller.signal,
        });
        if (controller.signal.aborted || useConfigStore.getState().activeId !== targetId) return;
        setProbeState("idle");
        setCapVersion((v) => v + 1);
        if (best) {
          const withDims = best as ProbeResult & { width?: number; height?: number };
          const description =
            withDims.width && withDims.height
              ? `实测出图 ${withDims.width}×${withDims.height}`
              : undefined;
          toast.success(`该节点最高可用 ${best.tier.toUpperCase()}`, description ? { description } : undefined);
        } else {
          toast.error("三档都没跑通", { description: "该节点可能不可用，或模型不支持" });
        }
      } catch (error) {
        if (!controller.signal.aborted && useConfigStore.getState().activeId === targetId) {
          setProbeState("idle");
          toast.error("探测失败", { description: errorDescription(error) });
        }
      } finally {
        if (probeAbortRef.current === controller) probeAbortRef.current = null;
      }
    })();
  }, [activeProfile, probeState, effectiveModel, runtime]);

  const handleReloadModels = useCallback(() => {
    void runtime.refreshCatalog();
  }, [runtime]);

  const handleGenerate = useCallback(() => {
    const s = useSettingsStore.getState();
    const c = useConfigStore.getState();
    const effective = reconcileSelectedModel(catalogForActiveMode(c.catalog, c.profiles, c.activeId, s.mode), s.model, false, s.mode, s.outputFormat);
    const node = resolveActiveProfileForMode(c.profiles, c.activeId, s.mode);
    if (!node) {
      if (c.profiles.length === 0) toast.error("还没有配置生图节点", { description: "请先在「设置」里添加节点和 API Key" });
      else toast.error("当前模式没有可用节点", { description: "请选择对应类型的节点，或到设置里添加" });
      return;
    }
    if (!effective) {
      toast.error("当前节点没有可用模型", { description: "请检查节点配置或刷新模型列表后重试" });
      return;
    }
    if (s.mode === "banana" && !isBananaImageModel(effective)) {
      toast.error("当前没有可用的 Gemini 图像模型", {
        description: "请检查节点是否支持 Nano Banana 并填写正确的模型 id",
      });
      return;
    }
    const requestedB = resolveNodeB(c.profiles, s.nodeBId, c.activeId);
    const nodeBRaw = requestedB && profileMatchesMode(requestedB, s.mode) ? requestedB : node;
    const compare = s.mode === "standard" && s.compareMode;
    const modelB = compare ? s.modelB.trim() : "";
    if (compare && (!modelB || !isGptImageModel(modelB) || !supportsOutputFormat(modelB, s.outputFormat))) { toast.error("对比模型不可用", { description: "请为对比线路 B 选择支持当前格式的 GPT 模型" }); return; }
    const primary =
      s.references.length >= 2 && s.primaryRefId
        ? s.references.find((r) => r.id === s.primaryRefId) ?? null
        : null;
    const req: GenerateRequest = {
      mode: s.mode,
      prompt: s.prompt,
      model: effective,
      modelB: compare ? modelB : undefined,
      node: toNodeRef(node),
      nodeB: compare && nodeBRaw ? toNodeRef(nodeBRaw) : undefined,
      size: s.size,
      quality: s.quality,
      n: s.n,
      compareMode: compare,
      outputFormat: s.outputFormat,
      refQuality: s.refQuality,
      primaryRefLabel: primary ? primary.label : null,
      references: s.references.map(({ label, blob, mime, sha256 }) => ({
        label,
        blob,
        mime,
        sha256,
      })),
      banana: {
        transparent: s.bananaTransparent,
        svgLayer: s.bananaSvgLayer,
        layerCount: s.bananaLayers ? s.bananaLayerCount : undefined,
        brandColor: s.bananaBrandColor.trim() || undefined,
        brandFont: s.bananaBrandFont.trim() || undefined,
      },
    };
    void runtime.engine!.generate(req).catch((error) => {
      toast.error("生成失败", { description: errorDescription(error) });
    });
  }, [runtime]);

  const optimizeControllerRef = useRef<OptimizeController | null>(null);
  const [optimizeLoading, setOptimizeLoading] = useState(false);

  useEffect(() => {
    const controller = createOptimizeController({
      fetch: runtime.fetch,
      onToast: (t: OptimizeToast) => {
        const options = {
          id: t.id,
          description: t.description,
          duration: t.duration,
          action: t.action,
        };
        if (t.kind === "success") toast.success(t.message, options);
        else toast.error(t.message, options);
      },
    });
    optimizeControllerRef.current = controller;
    return () => {
      controller.dispose();
      if (optimizeControllerRef.current === controller) optimizeControllerRef.current = null;
    };
  }, [runtime.fetch]);

  const handleOptimize = useCallback(async () => {
    const cfg = useConfigStore.getState();
    const s = useSettingsStore.getState();
    const endpoint = resolveOptimizeEndpoint(cfg.optimizeConfig, cfg.profiles, cfg.activeId);
    if (!endpoint) {
      toast.error("还没有配置提示词优化接口", {
        description: "请在「设置 → 提示词优化」填写 Base URL 与 API Key，或先配置生图节点",
      });
      return;
    }
    const controller = optimizeControllerRef.current;
    if (!controller) return;
    const effective = reconcileSelectedModel(catalogForActiveMode(cfg.catalog, cfg.profiles, cfg.activeId, s.mode), s.model, cfg.catalogLoading, s.mode, s.outputFormat);
    setOptimizeLoading(true);
    try {
      await controller.optimize({
        prompt: s.prompt,
        size: s.size,
        hasReference: s.references.length > 0,
        endpoint,
        model: endpoint.optimizeModel || effective,
        getCurrentPrompt: () => useSettingsStore.getState().prompt,
        applyPrompt: (next) => useSettingsStore.getState().setPrompt(next),
      });
    } finally {
      setOptimizeLoading(false);
    }
  }, []);

  const handleAddFiles = useCallback(async (files: File[]) => {
    const { errors } = await useSettingsStore.getState().addReferences(files);
    for (const error of errors) toast.error(error);
  }, []);

  // 整个输入卡都是参考图放置区：提示词输入框、参考图条和空白处都可拖入。
  function handleFileDragOver(event: ReactDragEvent<HTMLDivElement>) {
    if (!event.dataTransfer || !Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
  }
  function handleFileDrop(event: ReactDragEvent<HTMLDivElement>) {
    if (event.defaultPrevented) return;
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    void handleAddFiles(files);
  }

  const handleRemoveReference = useCallback((id: string) => {
    const state = useSettingsStore.getState();
    const idx = state.references.findIndex((reference) => reference.id === id);
    if (idx < 0) return;
    const rewritten = rewritePromptAfterRemoval(state.prompt, idx, state.references.length - 1);
    if (rewritten.prompt !== state.prompt) state.setPrompt(rewritten.prompt);
    state.removeReference(id);
    if (rewritten.toast) {
      const copy = REMOVAL_TOASTS[rewritten.toast];
      toast.info(copy.title, { description: copy.description });
    }
  }, []);

  const bananaOptions = useMemo(
    () => (
      <BananaOptions
        tier={bananaTier}
        transparent={bananaTransparent}
        onTransparentChange={setBananaTransparent}
        svgLayer={bananaSvgLayer}
        onSvgLayerChange={setBananaSvgLayer}
        layers={bananaLayers}
        onLayersChange={setBananaLayers}
        layerCount={bananaLayerCount}
        onLayerCountChange={setBananaLayerCount}
        brandColor={bananaBrandColor}
        onBrandColorChange={setBananaBrandColor}
        brandFont={bananaBrandFont}
        onBrandFontChange={setBananaBrandFont}
        modelsLoading={catalogLoading}
        hasBananaModels={hasBananaModels}
      />
    ),
    [
      bananaTier,
      bananaTransparent,
      setBananaTransparent,
      bananaSvgLayer,
      setBananaSvgLayer,
      bananaLayers,
      bananaLayerCount,
      setBananaLayers,
      setBananaLayerCount,
      bananaBrandColor,
      setBananaBrandColor,
      bananaBrandFont,
      setBananaBrandFont,
      catalogLoading,
      hasBananaModels,
    ],
  );

  const editorReferences = useMemo(
    () => references.map(({ label, fileName, previewUrl }) => ({ label, fileName, previewUrl })),
    [references],
  );

  const handlePasteImage = useCallback(
    (file: File) => {
      void handleAddFiles([file]);
    },
    [handleAddFiles],
  );

  const sizeLabel = SIZES.find((item) => item.value === size)?.label ?? size;

  const summaryMeta = `${mode === "banana" && bananaSvgLayer ? "1K" : quality.toUpperCase()} · ${sizeLabel}`;
  const canEditReference = mode === "banana" && bananaTier === "full" && Boolean(activeProfile?.apiKey.trim());
  const singleReference = references.length === 1 ? references[0] : null;
  const referenceLimit = references.length !== 1;
  const referenceLimitMessage = references.length === 0 ? "重绘 / 分层一次只支持 1 张参考图，请先上传 1 张参考图。" : `重绘 / 分层一次只支持 1 张参考图（当前 ${references.length} 张），请先删除多余参考图。`;
  return (
    <div className="animate-fade-up">
      <div
        className="input-card relative overflow-hidden transition-slow"
        onDragOver={handleFileDragOver}
        onDrop={handleFileDrop}
      >
        {/* 三栏控制台：提示词 | 参数 | 生成。窄屏纵向堆叠。 */}
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_396px_190px]">
          {/* ── 1 · 提示词 ── */}
          <div className="min-w-0 p-5">
            <PromptEditor value={prompt} onChange={setPrompt} onSubmit={handleGenerate} references={editorReferences}
              onOptimize={() => void handleOptimize()} optimizeLoading={optimizeLoading} onPasteImage={handlePasteImage} />
            <ReferenceStrip references={references} primaryId={primaryRefId} refQuality={refQuality}
              onRefQualityChange={setRefQuality} onAddFiles={handleAddFiles} onRemove={handleRemoveReference} onSetPrimary={setPrimaryRef} refQualityHint={mode === "banana" ? "小提示：香蕉模式默认「原图直传」，保留原图像素，便于按原图质量分层；文件过大或上传较慢时，可改用「高清压缩」或「自动压缩」（会缩小参考图）。" : undefined} />
          </div>
          {/* ── 2 · 参数 ── */}
          <div className="min-w-0 border-t border-border/70 p-5 lg:border-t-0 lg:border-l">
            <GenerateOptions mode={mode} onModeChange={setMode} n={n} onNChange={setN}
              size={size} onSizeChange={setSize} quality={quality} onQualityChange={setQuality}
              outputFormat={outputFormat} onOutputFormatChange={setOutputFormat} model={effectiveModel} onModelChange={setModel}
              models={models} modelsLoading={catalogLoading} modelsError={catalogError ? "部分节点模型列表获取失败" : null}
              onReloadModels={handleReloadModels} modelsB={modelsB} isCrossNode={isCrossNode} compareMode={compareMode}
              onCompareModeChange={setCompareMode} modelB={modelB} onModelBChange={setModelB} nodeBId={nodeBId} onNodeBIdChange={setNodeBId}
              profiles={profiles} activeId={activeId} nodeBProfile={nodeBProfile} sizeCapability={sizeCapability}
              capSummary={capSummary} probeState={probeState} onProbeSize={handleProbeSize} bananaOptions={bananaOptions}
              promptEmpty={!prompt.trim()} onGenerate={handleGenerate} bananaSvgLayer={bananaSvgLayer} hideAction />
          </div>
          {/* ── 3 · 生成 ── */}
          <div data-slot="generate-column" className="flex flex-col justify-between gap-4 border-t border-border/70 bg-[color:var(--inst-sunken)] p-5 lg:border-t-0 lg:border-l">
            <div>
              <div className="inst-label">本次</div>
              <div className="mt-1.5 inst-mono text-[15px] leading-relaxed text-foreground">{compareMode && mode !== "banana" ? "2 张（对比）" : `${mode === "banana" ? 1 : n} 张`}</div>
              <div className="mt-0.5 inst-mono text-[12px] text-muted-foreground">{summaryMeta}</div>
            </div>
            <div>
              {canEditReference ? (
                <div className="mb-2 flex flex-col gap-1.5">
                  {referenceLimit ? <p id="reference-edit-limit" className="rounded-md border border-border bg-background px-2 py-1.5 text-[11px] leading-relaxed text-muted-foreground">{referenceLimitMessage}</p> : null}
                  <button type="button" aria-label="局部重绘参考图" aria-describedby={referenceLimit ? "reference-edit-limit" : undefined} disabled={!singleReference} onClick={() => { if (singleReference) useTaskStore.getState().openReferenceRepaint(singleReference.id); }} className={REF_OUTLINE}><span aria-hidden="true">🍌 </span>局部重绘…</button>
                  <button type="button" aria-label="参考图分层" aria-describedby={referenceLimit ? "reference-edit-limit" : undefined} disabled={!singleReference} onClick={() => setReferencePicker("layer")} className={REF_FILLED}><span aria-hidden="true">🍌 </span>分层…</button>
                </div>
              ) : null}
              <button type="button" onClick={handleGenerate} disabled={!prompt.trim()} className="btn-go">生成</button>
              <button type="button" onClick={() => setShowGuide((v) => !v)} aria-expanded={showGuide}
                className="inst-label mt-2 flex h-8 w-full items-center justify-center transition-colors hover:text-foreground">{showGuide ? "收起须知" : "创作须知"}</button>
            </div>
          </div>
        </div>
        {showGuide && <div className="animate-fade-in border-t border-border/70 px-5 py-4"><PromptGuide /></div>}
      </div>
      <ReferenceRepaintPicker open={referencePicker !== null} references={references} singleReference={singleReference} onClose={() => setReferencePicker(null)}
        onPick={(id) => { setReferencePicker(null); useTaskStore.getState().openReferenceRepaint(id); }} onAddFiles={handleAddFiles}
        layerTargetLabel={activeProfile ? `${activeProfile.name} · ${effectiveModel}` : ""}
        onLayer={referencePicker === "layer" ? (id, count, quality) => {
          const reference = references.find((item) => item.id === id);
          if (!reference) return;
          void runtime.engine!.layerReference({ reference, model: effectiveModel, count, quality }).catch((error) => {
            toast.error("分层失败，参考图已保留", { description: errorDescription(error) });
          });
        } : undefined} />
      <TaskList
        tasks={tasks}
        onCancelTask={(id) => runtime.engine!.cancelTask(id)}
        onResumeTask={(id) => {
          void runtime.engine!.resumeTask(id).catch((error) => {
            toast.error("继续任务失败", { description: errorDescription(error) });
          });
        }}
        onDismissTask={(id) => runtime.engine!.dismissTask(id)}
      />
    </div>
  );
}
