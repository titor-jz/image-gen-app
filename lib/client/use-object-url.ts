"use client";

import { useEffect, useState } from "react";

/**
 * 为一个 Blob 创建对象 URL 并在卸载 / blob 变化时撤销。
 * 只用 effect 生命周期，不跨 effect 复用 URL，因此 StrictMode 双调用后仍然只有一个有效 URL。
 */
export function useObjectUrl(blob?: Blob | null): string | undefined {
  const [entry, setEntry] = useState<{ blob: Blob; url: string } | null>(null);

  useEffect(() => {
    if (!blob) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 清除上一个 Blob 的 URL 状态
      setEntry(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    setEntry({ blob, url });
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [blob]);

  return blob && entry && entry.blob === blob ? entry.url : undefined;
}
