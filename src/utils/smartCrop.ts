/**
 * スマートクロップ: 被写体の位置に合わせて、出力比率の切り抜き範囲を決める。
 *
 * 被写体の位置は背景除去モデル（RMBG-1.4）のマスクから求めるので、
 * 専用のモデルは要らない。ここは純粋な計算だけを持ち、描画は imageProcessing.ts が行う。
 */
import type { CropRect, SmartCropStrategy } from '../types';

/** 被写体とみなすアルファ値の下限（0-255） */
const ALPHA_THRESHOLD = 128;
/** 被写体の画素がこの割合に満たなければ、ノイズとみなして未検出にする */
const MIN_FOREGROUND_RATIO = 0.001;
/** 位置の計算に使う格子の最大の細かさ。マスクが大きければ間引く */
const MAX_GRID_SIZE = 256;
/** 最大の塊に対してこの割合に満たない塊は、被写体ではなく推論のゴミとみなす */
const MIN_PART_RATIO = 0.01;
/** 被写体の周囲に残す余白（画像の短辺に対する比率） */
const MARGIN_RATIO = 0.05;

/** 画像座標で表した被写体の位置 */
export interface Subject {
  /** 重心 */
  centerX: number;
  centerY: number;
  /** 外接矩形 */
  bounds: CropRect;
}

export interface SmartCropOptions {
  strategy: SmartCropStrategy;
  targetWidth: number;
  targetHeight: number;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(value, max));

/** つながった画素の塊。座標は格子の添字 */
interface Part {
  count: number;
  sumX: number;
  sumY: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const mergeParts = (a: Part, b: Part): Part => ({
  count: a.count + b.count,
  sumX: a.sumX + b.sumX,
  sumY: a.sumY + b.sumY,
  minX: Math.min(a.minX, b.minX),
  minY: Math.min(a.minY, b.minY),
  maxX: Math.max(a.maxX, b.maxX),
  maxY: Math.max(a.maxY, b.maxY),
});

/** 上下左右につながったマスをまとめる。filled は処理済みのマスを消しながら使う */
const collectParts = (filled: Uint8Array, columns: number, rows: number): Part[] => {
  const parts: Part[] = [];
  const stack: number[] = [];
  const visit = (index: number): void => {
    if (!filled[index]) return;
    filled[index] = 0;
    stack.push(index);
  };

  for (let start = 0; start < filled.length; start++) {
    if (!filled[start]) continue;
    let part: Part | null = null;
    visit(start);
    while (stack.length > 0) {
      const index = stack.pop()!;
      const x = index % columns;
      const y = Math.floor(index / columns);
      const cell: Part = { count: 1, sumX: x, sumY: y, minX: x, minY: y, maxX: x, maxY: y };
      part = part ? mergeParts(part, cell) : cell;
      if (x > 0) visit(index - 1);
      if (x < columns - 1) visit(index + 1);
      if (y > 0) visit(index - columns);
      if (y < rows - 1) visit(index + columns);
    }
    if (part) parts.push(part);
  }
  return parts;
};

/**
 * マスクのアルファ値から被写体の重心と外接矩形を求める。
 * マスクの解像度は画像と違っていてよい（モデルは縦横を独立に伸縮するので、軸ごとに換算する）。
 * 被写体が見つからなければ null を返す。
 */
export const locateSubject = (
  mask: ImageData,
  imageWidth: number,
  imageHeight: number
): Subject | null => {
  const { width, height, data } = mask;
  const columns = Math.min(width, MAX_GRID_SIZE);
  const rows = Math.min(height, MAX_GRID_SIZE);
  const filled = new Uint8Array(columns * rows);
  for (let row = 0; row < rows; row++) {
    const y = Math.floor(((row + 0.5) * height) / rows);
    for (let column = 0; column < columns; column++) {
      const x = Math.floor(((column + 0.5) * width) / columns);
      if (data[(y * width + x) * 4 + 3]! >= ALPHA_THRESHOLD) filled[row * columns + column] = 1;
    }
  }

  // 推論結果には、離れた場所に数画素のゴミが混ざる。外接矩形は 1 画素でも広がるので先に除く
  const parts = collectParts(filled, columns, rows);
  const largest = parts.reduce((max, part) => Math.max(max, part.count), 0);
  const subjectParts = parts.filter((part) => part.count >= largest * MIN_PART_RATIO);
  if (subjectParts.length === 0) return null;
  const { count, sumX, sumY, minX, minY, maxX, maxY } = subjectParts.reduce(mergeParts);
  if (count < columns * rows * MIN_FOREGROUND_RATIO) return null;

  const scaleX = imageWidth / columns;
  const scaleY = imageHeight / rows;
  return {
    // マスの中心は添字 + 0.5
    centerX: (sumX / count + 0.5) * scaleX,
    centerY: (sumY / count + 0.5) * scaleY,
    bounds: {
      x: minX * scaleX,
      y: minY * scaleY,
      width: (maxX - minX + 1) * scaleX,
      height: (maxY - minY + 1) * scaleY,
    },
  };
};

/** 1 軸ぶんの配置条件。横と縦で同じ計算を使う */
interface Axis {
  imageLength: number;
  /** 余白を含めた被写体の範囲 */
  from: number;
  to: number;
  center: number;
  /** 重心を窓のどこに置くか（0-1） */
  anchor: number;
}

const createAxis = (
  imageLength: number,
  start: number,
  length: number,
  center: number,
  margin: number,
  strategy: SmartCropStrategy
): Axis => ({
  imageLength,
  from: Math.max(0, start - margin),
  to: Math.min(imageLength, start + length + margin),
  center,
  // 三分割では、被写体がもともと寄っている側の線に置く。元の構図に近く、画像端にも当たりにくい
  anchor: strategy === 'subject' ? 1 / 2 : center < imageLength / 2 ? 1 / 3 : 2 / 3,
});

/** 重心を anchor に置いたまま、被写体がすべて入る最小の窓の長さ */
const requiredLength = ({ from, to, center, anchor }: Axis): number =>
  Math.max((center - from) / anchor, (to - center) / (1 - anchor));

const placeWindow = (axis: Axis, windowLength: number, overflowStart: number): number => {
  const { imageLength, from, to, center, anchor } = axis;
  const start =
    to - from <= windowLength
      ? clamp(center - windowLength * anchor, to - windowLength, from)
      : overflowStart;
  return clamp(Math.round(start), 0, imageLength - windowLength);
};

/**
 * 被写体の位置から切り抜き範囲を計算する。
 * 返す範囲は必ず画像内に収まる整数で、縦横比は出力サイズに一致する（丸め誤差を除く）。
 */
export const computeSmartCropRect = (
  imageWidth: number,
  imageHeight: number,
  subject: Subject,
  { strategy, targetWidth, targetHeight }: SmartCropOptions
): CropRect => {
  const { bounds, centerX, centerY } = subject;
  const margin = Math.min(imageWidth, imageHeight) * MARGIN_RATIO;
  const xAxis = createAxis(imageWidth, bounds.x, bounds.width, centerX, margin, strategy);
  const yAxis = createAxis(imageHeight, bounds.y, bounds.height, centerY, margin, strategy);

  const ratio = targetWidth / targetHeight;
  // 出力より小さい範囲を切り抜くと引き伸ばされてぼけるので、画像が許すかぎり出力サイズを下限にする
  const desiredWidth = Math.max(requiredLength(xAxis), requiredLength(yAxis) * ratio, targetWidth);
  const maxWidth = Math.min(imageWidth, imageHeight * ratio);
  const cropWidth = Math.min(desiredWidth, maxWidth);

  const width = clamp(Math.round(cropWidth), 1, imageWidth);
  const height = clamp(Math.round(cropWidth / ratio), 1, imageHeight);

  // 縦に収まらないときは上端を優先する。人物の重心は胴体に寄るため、重心に合わせると頭が切れる。
  // ただし下端が画像の外へ続く縦長の被写体（バストアップなど）は頭が大きく、上端に揃えると
  // 目から上しか入らない。上端から幅と同じ高さまでを主役とみなし、その中央に合わせる
  const isCloseUp =
    bounds.height > bounds.width && bounds.y + bounds.height >= imageHeight - margin;
  const closeUpShift = isCloseUp ? Math.max(0, (bounds.width - height) / 2) : 0;

  return {
    x: placeWindow(xAxis, width, centerX - width / 2),
    y: placeWindow(yAxis, height, yAxis.from + closeUpShift),
    width,
    height,
  };
};

/**
 * マスクから切り抜き範囲を求める。
 * 被写体が見つからなければ null を返す（呼び出し側は通常の中央切り抜きを使う）。
 */
export const findSmartCropRect = (
  mask: ImageData,
  imageWidth: number,
  imageHeight: number,
  options: SmartCropOptions
): CropRect | null => {
  const subject = locateSubject(mask, imageWidth, imageHeight);
  return subject && computeSmartCropRect(imageWidth, imageHeight, subject, options);
};
