import { prepareReference, type ReferenceQuality } from "@/lib/client/images";

export type RefQuality = ReferenceQuality;

export const MAX_REFERENCES = 8;
export const ACCEPTED_REFERENCE_TYPES = ["image/jpeg", "image/jpg", "image/png", "image/webp"] as const;
export const ORIGINAL_MAX_MB = Number(process.env.NEXT_PUBLIC_ORIGINAL_MAX_MB) || 4;

export type PreparedReference = {
  fileName: string;
  blob: Blob;
  mime: string;
  width: number;
  height: number;
  sha256: string;
};

export const REMOVAL_TOASTS = {
  shifted: {
    title: "提示词里的「图N」已跟着前移",
    description: "引用关系没变；被删那张本身的引用请核对",
  },
  dangling: {
    title: "提示词引用了刚删掉的那张图",
    description: "它现在指向后面的图了，请核对",
  },
} as const;

export type RemovalToast = keyof typeof REMOVAL_TOASTS;

export type PreparedReferencesResult = { references: PreparedReference[]; errors: string[] };

const DECODE_ERROR = "无法读取这张图片，请换一张 JPG / PNG / WEBP";
const TYPE_ERROR = "仅支持 JPG, PNG, WEBP";

function isAcceptedType(type: string): boolean {
  return (ACCEPTED_REFERENCE_TYPES as readonly string[]).includes(type);
}

export async function prepareReferences(
  files: File[],
  existingCount: number,
  quality: RefQuality,
  deps?: { prepare?: typeof prepareReference },
): Promise<PreparedReferencesResult> {
  const remaining = Math.max(0, MAX_REFERENCES - existingCount);
  const errors: string[] = [];
  const references: PreparedReference[] = [];
  if (remaining === 0 || files.length > remaining) errors.push(`最多上传 ${MAX_REFERENCES} 张`);
  const prepare = deps?.prepare ?? prepareReference;

  if (remaining === 0) return { references, errors };
  for (const file of files) {
    if (!file.type || !isAcceptedType(file.type)) {
      errors.push(TYPE_ERROR);
      continue;
    }
    if (quality === "original" && file.size > ORIGINAL_MAX_MB * 1024 * 1024) {
      errors.push(`原图超过 ${ORIGINAL_MAX_MB}MB，请改用「高清压缩」或「自动压缩」`);
      continue;
    }
    if (references.length >= remaining) continue;
    try {
      const prepared = await prepare(file, quality);
      references.push({
        fileName: file.name,
        blob: prepared.blob,
        mime: prepared.mime,
        width: prepared.width,
        height: prepared.height,
        sha256: prepared.sha256,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      errors.push(message.startsWith("仅支持") || message.startsWith("原图超过") ? message : DECODE_ERROR);
    }
  }
  return { references, errors };
}

export function rewritePromptAfterRemoval(
  prompt: string,
  removedIdx: number,
  nextCount: number,
): { prompt: string; toast: RemovalToast | null } {
  if (removedIdx < 0 || !/图\d+/.test(prompt)) return { prompt, toast: null };
  const rewritten = prompt.replace(/图(\d+)/g, (match, digits: string) => {
    const n = Number(digits);
    return n - 1 > removedIdx ? `图${n - 1}` : match;
  });
  if (rewritten !== prompt) return { prompt: rewritten, toast: "shifted" };
  if (removedIdx < nextCount) return { prompt, toast: "dangling" };
  return { prompt, toast: null };
}
