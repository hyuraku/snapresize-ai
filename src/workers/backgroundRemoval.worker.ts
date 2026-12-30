// 背景除去 Web Worker (Transformers.js v4 + RMBG-1.4)
import { AutoModel, AutoProcessor, RawImage, env } from '@huggingface/transformers';
// ONNX Runtime のランタイム本体。Vite にバンドルさせ、自分のオリジンから配信する。
// WebGPU を使う場合もカーネルの実体はこの wasm 側にあるため、必ず読み込まれる。
// パスは onnxruntime-web の exports に定義された専用サブパス（dist/ は含めない）
import ortWasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import ortMjsUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import { capabilityDetector, type ModelDtype } from '../lib/capabilityDetector';
import { cleanupStaleModelCache } from '../lib/modelCacheCleaner';
import type { InferenceOutput } from '../types';

// Hugging Face Hub からモデルをダウンロードするように設定
env.allowLocalModels = false;
env.useBrowserCache = true;

// ONNX Runtime の既定の wasmPaths は jsdelivr の CDN を指す。
// 放置すると Vite がバンドルした同じ 22.5MB の wasm が PWA に precache されたまま使われず、
// 実行時には CDN から同じものをもう一度取得することになる（合計 45MB）。
// 自分のオリジンの asset に向けることで、precache 済みのファイルがそのまま使われ、
// 外部 CDN への依存もなくなる。
// wasm フラグが無い環境（ORT の構造変更など）では既定の CDN 解決に任せる
if (env.backends.onnx.wasm) {
  env.backends.onnx.wasm.wasmPaths = {
    wasm: ortWasmUrl,
    mjs: ortMjsUrl,
  };
}
// 同一オリジンの asset は Service Worker が precache 済みなので、
// Transformers.js 側で Cache Storage に二重保存する必要はない。
env.useWasmCache = false;

let model: Awaited<ReturnType<typeof AutoModel.from_pretrained>> | null = null;
let processor: Awaited<ReturnType<typeof AutoProcessor.from_pretrained>> | null = null;
let device: 'webgpu' | 'wasm' = 'wasm';
let dtype: ModelDtype = 'q8';

// モデル初期化
const initModel = async () => {
  try {
    // バックエンドと量子化形式を検出（メインスレッドと同じロジックを共有）
    const capability = await capabilityDetector.detectBestBackend();
    device = capability.backend;
    dtype = capability.dtype;

    self.postMessage({
      type: 'progress',
      payload: {
        status: 'loading',
        progress: 0,
        message: capability.isWebGPUAvailable
          ? 'WebGPUモードで初期化中...'
          : 'WASMモードで初期化中（処理が遅くなります）...',
        device,
      },
    });

    const modelId = 'briaai/RMBG-1.4';

    // モデルとプロセッサを初期化
    model = await AutoModel.from_pretrained(modelId, {
      device: device,
      dtype: dtype,
      progress_callback: (progress: { status: string; progress?: number; file?: string }) => {
        if (progress.status === 'progress' && progress.progress !== undefined) {
          self.postMessage({
            type: 'progress',
            payload: {
              status: 'loading',
              progress: Math.round(progress.progress),
              message: `モデルをダウンロード中... ${progress.file || ''}`,
              device,
            },
          });
        }
      },
    });

    processor = await AutoProcessor.from_pretrained(modelId);

    self.postMessage({
      type: 'progress',
      payload: {
        status: 'ready',
        progress: 100,
        message: 'AI準備完了！',
        device,
      },
    });

    // ロードが成功してから、使わなくなった dtype の重みを捨てる。
    // 失敗しても利用者には影響しないので待たずに走らせる。
    void cleanupStaleModelCache(modelId, dtype);
  } catch (error) {
    self.postMessage({
      type: 'error',
      payload: {
        message: `モデルの初期化に失敗しました: ${error instanceof Error ? error.message : 'Unknown error'}`,
      },
    });
  }
};

/** モデルの出力値（0-1）をアルファ値（0-255）に変換する */
const toAlpha = (value: number): number => Math.round(Math.max(0, Math.min(1, value)) * 255);

/** ImageData を転送可能な形式に変換して結果を返す */
const postResult = (id: string, imageData: ImageData): void => {
  const buffer = imageData.data.buffer.slice(0);
  self.postMessage(
    {
      type: 'result',
      payload: { id, width: imageData.width, height: imageData.height, buffer },
    },
    [buffer]
  );
};

/**
 * 被写体を推論し、output に応じた画像を返す。
 * - cutout: 元画像に背景除去を適用したもの（元画像と同じ寸法）
 * - mask: 被写体のマスクだけ（モデルの出力寸法。アルファ値だけを使う）
 */
const processImage = async (
  width: number,
  height: number,
  buffer: ArrayBuffer,
  id: string,
  output: InferenceOutput
) => {
  if (!model || !processor) {
    self.postMessage({
      type: 'error',
      payload: {
        id,
        message: 'モデルが初期化されていません',
      },
    });
    return;
  }

  try {
    // ArrayBuffer から ImageData を再構築
    const uint8Array = new Uint8ClampedArray(buffer);
    const imageData = new ImageData(uint8Array, width, height);

    self.postMessage({
      type: 'progress',
      payload: {
        status: 'processing',
        progress: 10,
        message: '背景を解析中...',
        id,
      },
    });

    // ImageData を Blob に変換
    const canvas = new OffscreenCanvas(imageData.width, imageData.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas context not available');
    ctx.putImageData(imageData, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });

    self.postMessage({
      type: 'progress',
      payload: {
        status: 'processing',
        progress: 30,
        message: 'AIで背景を検出中...',
        id,
      },
    });

    // RawImage に変換
    const image = await RawImage.fromBlob(blob);

    // プロセッサで前処理
    const { pixel_values } = await processor(image);

    self.postMessage({
      type: 'progress',
      payload: {
        status: 'processing',
        progress: 50,
        message: 'AIモデルで推論中...',
        id,
      },
    });

    // モデルで推論
    const { output: prediction } = await model({ input: pixel_values });

    self.postMessage({
      type: 'progress',
      payload: {
        status: 'processing',
        progress: 80,
        message: 'マスクを適用中...',
        id,
      },
    });

    // マスクを取得
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const maskData = (prediction as any).tolist()[0][0];
    const maskHeight = maskData.length;
    const maskWidth = maskData[0].length;

    if (output === 'mask') {
      // 位置を知るだけなら原寸は要らない。原寸に広げると 40MP の画像で 160MB になる
      const mask = new ImageData(maskWidth, maskHeight);
      for (let y = 0; y < maskHeight; y++) {
        for (let x = 0; x < maskWidth; x++) {
          mask.data[(y * maskWidth + x) * 4 + 3] = toAlpha(maskData[y][x]);
        }
      }
      postResult(id, mask);
      return;
    }

    // 元画像にマスクを適用
    const outputCanvas = new OffscreenCanvas(imageData.width, imageData.height);
    const outputCtx = outputCanvas.getContext('2d');
    if (!outputCtx) throw new Error('Output canvas context not available');

    // 元画像を描画
    outputCtx.putImageData(imageData, 0, 0);
    const outputImageData = outputCtx.getImageData(0, 0, imageData.width, imageData.height);

    // マスクをリサイズして適用
    const scaleX = imageData.width / maskWidth;
    const scaleY = imageData.height / maskHeight;

    for (let y = 0; y < imageData.height; y++) {
      for (let x = 0; x < imageData.width; x++) {
        const maskX = Math.min(Math.floor(x / scaleX), maskWidth - 1);
        const maskY = Math.min(Math.floor(y / scaleY), maskHeight - 1);
        const outputIndex = (y * imageData.width + x) * 4;

        outputImageData.data[outputIndex + 3] = toAlpha(maskData[maskY][maskX]);
      }
    }

    console.log('[Worker] 処理完了、結果送信:', {
      id,
      width: outputImageData.width,
      height: outputImageData.height,
    });
    postResult(id, outputImageData);
  } catch (error) {
    self.postMessage({
      type: 'error',
      payload: {
        id,
        message: `処理エラー: ${error instanceof Error ? error.message : 'Unknown error'}`,
      },
    });
  }
};

// メッセージハンドラ
self.onmessage = async (e: MessageEvent) => {
  const { type, payload } = e.data;
  console.log('[Worker] メッセージ受信:', type, {
    hasBuffer: !!payload?.buffer,
    id: payload?.id,
    width: payload?.width,
    height: payload?.height,
  });

  switch (type) {
    case 'init':
      await initModel();
      break;
    case 'process':
      if (payload?.buffer && payload?.id && payload?.width && payload?.height) {
        console.log('[Worker] processImage開始');
        await processImage(
          payload.width,
          payload.height,
          payload.buffer,
          payload.id,
          payload.output
        );
        console.log('[Worker] processImage完了');
      } else {
        console.error('[Worker] Invalid payload:', payload);
        self.postMessage({
          type: 'error',
          payload: {
            id: payload?.id,
            message: '無効なペイロードです',
          },
        });
      }
      break;
    default:
      console.warn('Unknown message type:', type);
  }
};

export {};
