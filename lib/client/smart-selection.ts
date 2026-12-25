"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { MaskPoint } from "./mask";

export type SmartSelectionPhase = "idle" | "loading" | "ready" | "selecting" | "error";
export type SmartSelectionMask = { width: number; height: number; data: Uint8Array; point: MaskPoint };
type WorkerMessage =
  | { type: "progress"; progress?: number; file?: string }
  | { type: "ready" }
  | { type: "result"; requestId: number; width: number; height: number; data: ArrayBuffer; point: MaskPoint }
  | { type: "error"; requestId?: number; message: string };

/** Owns the opt-in segmentation worker; no model or runtime code is requested before start(). */
export function useSmartSelection(onMask: (mask: SmartSelectionMask) => void | Promise<void>) {
  const [phase, setPhase] = useState<SmartSelectionPhase>("idle");
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const requestRef = useRef(0);
  const onMaskRef = useRef(onMask);
  useEffect(() => { onMaskRef.current = onMask; }, [onMask]);
  useEffect(() => () => { workerRef.current?.terminate(); workerRef.current = null; }, []);
  const fail = useCallback((message: string) => {
    workerRef.current?.terminate(); workerRef.current = null; setPhase("error"); setProgress(null); setError(message);
  }, []);
  const start = useCallback(() => {
    setError(null);
    if (workerRef.current) return;
    setProgress(null);
    if (typeof Worker === "undefined") { setPhase("error"); setError("当前浏览器不支持本地智能点选，请继续用画笔或矩形"); return; }
    setPhase("loading");
    try {
      const worker = new Worker("/smart-select/worker.js", { type: "module" });
      workerRef.current = worker;
      worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
        const message = event.data;
        if (message.type === "progress") { if (typeof message.progress === "number") setProgress(message.progress); }
        else if (message.type === "ready") { setProgress(null); setPhase("ready"); }
        else if (message.type === "result") {
          if (message.requestId !== requestRef.current) return;
          void Promise.resolve(onMaskRef.current({ width: message.width, height: message.height, data: new Uint8Array(message.data), point: message.point }))
            .then(() => setPhase("ready"), (reason: unknown) => { setPhase("ready"); setError(reason instanceof Error ? reason.message : String(reason)); });
        } else if (message.requestId !== undefined) { setPhase("ready"); setError(message.message); }
        else fail(message.message);
      };
      worker.onerror = (event) => { event.preventDefault(); fail("智能选区模型加载失败，请继续用画笔或矩形"); };
      worker.postMessage({ type: "load" });
    } catch { fail("当前浏览器不支持本地智能点选，请继续用画笔或矩形"); }
  }, [fail]);
  const select = useCallback((image: Blob, imageKey: string, point: MaskPoint) => {
    const worker = workerRef.current;
    if (!worker || phase !== "ready") return;
    const requestId = ++requestRef.current;
    setError(null); setPhase("selecting");
    worker.postMessage({ type: "select", requestId, image, imageKey, point });
  }, [phase]);
  const cancel = useCallback(() => {
    workerRef.current?.terminate(); workerRef.current = null; setPhase("idle"); setProgress(null); setError(null);
  }, []);
  return { phase, progress, error, start, select, cancel };
}
