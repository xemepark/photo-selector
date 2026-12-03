// 舊版 macOS（10.15 Catalina 內建 Safari 14）的 WebKit 缺少的功能：補上簡易版本。新版 macOS 不受影響。

if (typeof globalThis.structuredClone !== "function") {
  (globalThis as { structuredClone: unknown }).structuredClone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
}

if (typeof globalThis.createImageBitmap !== "function") {
  // 用 <img> 解碼、畫到 canvas（canvas 一樣可以給 drawImage / texImage2D 使用）
  (globalThis as { createImageBitmap: unknown }).createImageBitmap = async (
    src: Blob,
    opts?: { resizeWidth?: number; resizeHeight?: number },
  ): Promise<HTMLCanvasElement & { close(): void }> => {
    const url = URL.createObjectURL(src);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      let w = img.naturalWidth;
      let h = img.naturalHeight;
      if (opts?.resizeWidth && !opts.resizeHeight) {
        h = Math.max(1, Math.round((h * opts.resizeWidth) / w));
        w = opts.resizeWidth;
      } else if (opts?.resizeHeight && !opts.resizeWidth) {
        w = Math.max(1, Math.round((w * opts.resizeHeight) / h));
        h = opts.resizeHeight;
      } else if (opts?.resizeWidth && opts.resizeHeight) {
        w = opts.resizeWidth;
        h = opts.resizeHeight;
      }
      const cv = document.createElement("canvas") as HTMLCanvasElement & { close(): void };
      cv.width = w;
      cv.height = h;
      cv.getContext("2d")!.drawImage(img, 0, 0, w, h);
      cv.close = () => {
        cv.width = 0;
        cv.height = 0;
      };
      return cv;
    } finally {
      URL.revokeObjectURL(url);
    }
  };
}

// Blob.arrayBuffer / text：Safari 14 才有，舊版用 FileReader
if (typeof Blob !== "undefined" && typeof Blob.prototype.arrayBuffer !== "function") {
  Blob.prototype.arrayBuffer = function (this: Blob) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as ArrayBuffer);
      r.onerror = () => reject(r.error);
      r.readAsArrayBuffer(this);
    });
  };
}
if (typeof Blob !== "undefined" && typeof Blob.prototype.text !== "function") {
  Blob.prototype.text = function (this: Blob) {
    return new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as string);
      r.onerror = () => reject(r.error);
      r.readAsText(this);
    });
  };
}

export {};
