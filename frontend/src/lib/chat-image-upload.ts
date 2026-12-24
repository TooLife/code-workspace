export const MAX_CHAT_IMAGES = 5;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const COMPRESS_TRIGGER_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_EDGE = 2048;

export const ACCEPTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export const ACCEPTED_IMAGE_INPUT = "image/png,image/jpeg,image/webp,image/gif";

const MIME_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

export function formatFileSize(bytes?: number): string {
  const safe = Math.max(0, Number(bytes) || 0);
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

export function isAcceptedImageFile(file: File): boolean {
  const mime = (file.type || "").toLowerCase();
  if (mime === "image/svg+xml") return false;
  if (ACCEPTED_IMAGE_MIMES.has(mime)) return true;
  if (!mime) {
    return /\.(?:png|jpe?g|webp|gif)$/i.test(file.name || "");
  }
  return false;
}

export function inferImageMime(file: File): string {
  const mime = (file.type || "").toLowerCase();
  if (ACCEPTED_IMAGE_MIMES.has(mime)) return mime;
  const lowerName = (file.name || "").toLowerCase();
  if (lowerName.endsWith(".jpg") || lowerName.endsWith(".jpeg")) return "image/jpeg";
  if (lowerName.endsWith(".webp")) return "image/webp";
  if (lowerName.endsWith(".gif")) return "image/gif";
  return "image/png";
}

function buildFallbackFilename(file: File, mimeType: string): string {
  const ext = MIME_EXT[mimeType] || ".png";
  const raw = (file.name || "").trim();
  if (!raw || raw.toLowerCase() === "image.png") {
    const stamp = new Date().toTimeString().slice(0, 8).replaceAll(":", "");
    return `screenshot-${stamp}${ext}`;
  }
  if (mimeType === "image/webp" && !raw.toLowerCase().endsWith(".webp")) {
    return raw.replace(/\.[^.]+$/, "") + ".webp";
  }
  return raw;
}

const handledPasteEvents = new WeakSet<Event>();

/**
 * 标记原生 ClipboardEvent 已被消费，防止输入框 onPaste 与 window 级 paste 监听器重复处理同一次粘贴。
 */
export function claimPasteEvent(event: Event | null | undefined): boolean {
  if (!event) return true;
  if (handledPasteEvents.has(event)) return false;
  handledPasteEvents.add(event);
  return true;
}

/**
 * 从剪贴板 DataTransfer 提取全部图片文件（兼容 macOS 截图、Windows Win+Shift+S、微信与 Finder/资源管理器文件复制）。
 * 优先从 `data.items` 单一来源提取（`data.files` 是其规范镜像，同时遍历且依赖易变的 `lastModified` 会把单张截图重复成 2 张）；
 * 仅当 `data.items` 未产出任何文件时再回退读取 `data.files`。
 * 当剪贴板包含图片文件且 `text/plain` 为空或仅为该图片文件名时，标记 `shouldPreventDefaultText = true` 防止误贴文件名。
 */
export function extractImagesFromClipboard(data: DataTransfer | null): {
  files: File[];
  rejectedCount: number;
  shouldPreventDefaultText: boolean;
} {
  if (!data) return { files: [], rejectedCount: 0, shouldPreventDefaultText: false };
  const rawFiles: File[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (file: File | null) => {
    if (!file) return;
    const key = `${file.name}:${file.size}:${file.type}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    rawFiles.push(file);
  };

  if (data.items && data.items.length > 0) {
    for (const item of Array.from(data.items)) {
      if (item.kind === "file") {
        pushUnique(item.getAsFile());
      }
    }
  }
  if (rawFiles.length === 0 && data.files && data.files.length > 0) {
    for (const file of Array.from(data.files)) {
      pushUnique(file);
    }
  }

  const files: File[] = [];
  let rejectedCount = 0;
  for (const file of rawFiles) {
    if (isAcceptedImageFile(file)) {
      files.push(file);
    } else {
      rejectedCount += 1;
    }
  }

  if (!files.length) {
    return { files: [], rejectedCount, shouldPreventDefaultText: false };
  }

  const plainText = (data.getData("text/plain") || "").trim();
  const namesSet = new Set(files.map((f) => f.name.trim()).filter(Boolean));
  const plainLines = plainText
    ? plainText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    : [];
  const isJustFilenames = plainLines.length > 0 && plainLines.every((line) => namesSet.has(line));

  return {
    files,
    rejectedCount,
    shouldPreventDefaultText: !plainText || isJustFilenames,
  };
}

function loadImageElement(blob: Blob): Promise<HTMLImageElement | null> {
  if (typeof Image === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(null);
    };
    img.src = objectUrl;
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== "function") {
      resolve(null);
      return;
    }
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

export type PreparedImageUpload = {
  blob: Blob;
  filename: string;
  mimeType: string;
  width: number;
  height: number;
  compressed: boolean;
};

/**
 * 上传前校验与原生 Canvas 无感优化：
 * - 严格拒绝非 PNG/JPEG/WebP/GIF 格式（含 SVG）；
 * - GIF 原样透传保留兼容性；
 * - 静态位图若长边 <= 2048px 且体积 <= 2MB 则原图像素级无损直传；
 * - 否则等比缩放到长边 <= 2048px（若仍 > 2MB 则自动转 WebP 0.88 保持文字锐利）；
 * - 最终仍超过 5MB 硬上限时抛出可读中文错误。
 */
export async function prepareImageForUpload(file: File): Promise<PreparedImageUpload> {
  if (!isAcceptedImageFile(file)) {
    throw new Error("仅支持 PNG、JPEG、WebP、GIF 格式图片");
  }
  const mimeType = inferImageMime(file);

  if (mimeType === "image/gif") {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error("GIF 图片超过 5MB 上限，请压缩后重试");
    }
    return {
      blob: file,
      filename: buildFallbackFilename(file, mimeType),
      mimeType,
      width: 0,
      height: 0,
      compressed: false,
    };
  }

  const img = await loadImageElement(file);
  const naturalW = img?.naturalWidth || 0;
  const naturalH = img?.naturalHeight || 0;
  const needsResize = naturalW > MAX_IMAGE_EDGE || naturalH > MAX_IMAGE_EDGE;
  const needsCompress = file.size > COMPRESS_TRIGGER_BYTES;

  if ((!needsResize && !needsCompress) || !img || typeof document === "undefined") {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error("图片超过 5MB 上限，请裁剪或压缩后重试");
    }
    return {
      blob: file,
      filename: buildFallbackFilename(file, mimeType),
      mimeType,
      width: naturalW,
      height: naturalH,
      compressed: false,
    };
  }

  const scale = needsResize ? MAX_IMAGE_EDGE / Math.max(naturalW, naturalH) : 1;
  const targetW = Math.max(1, Math.round(naturalW * scale));
  const targetH = Math.max(1, Math.round(naturalH * scale));

  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error("图片超过 5MB 上限，请裁剪或压缩后重试");
    }
    return {
      blob: file,
      filename: buildFallbackFilename(file, mimeType),
      mimeType,
      width: naturalW,
      height: naturalH,
      compressed: false,
    };
  }
  ctx.drawImage(img, 0, 0, targetW, targetH);

  let outMime = mimeType;
  let outBlob = await canvasToBlob(
    canvas,
    mimeType === "image/jpeg"
      ? "image/jpeg"
      : mimeType === "image/webp"
        ? "image/webp"
        : "image/png",
    mimeType === "image/png" ? undefined : 0.9,
  );

  // 若缩放后体积仍 > 2MB，自动转为 WebP(0.88) 大幅降体积同时保证代码/截图字迹清晰
  if (outBlob && outBlob.size > COMPRESS_TRIGGER_BYTES) {
    const webpBlob = await canvasToBlob(canvas, "image/webp", 0.88);
    if (webpBlob && webpBlob.size < outBlob.size) {
      outBlob = webpBlob;
      outMime = "image/webp";
    }
  }
  if (outBlob && outBlob.size > MAX_IMAGE_BYTES) {
    const smallerWebp = await canvasToBlob(canvas, "image/webp", 0.78);
    if (smallerWebp && smallerWebp.size < outBlob.size) {
      outBlob = smallerWebp;
      outMime = "image/webp";
    }
  }

  const finalBlob = outBlob && outBlob.size < file.size ? outBlob : file;
  const finalMime = finalBlob === file ? mimeType : outMime;
  if (finalBlob.size > MAX_IMAGE_BYTES) {
    throw new Error("图片压缩后仍超过 5MB 上限，请裁剪后重试");
  }
  return {
    blob: finalBlob,
    filename: buildFallbackFilename(file, finalMime),
    mimeType: finalMime,
    width: finalBlob === file ? naturalW : targetW,
    height: finalBlob === file ? naturalH : targetH,
    compressed: finalBlob !== file,
  };
}
