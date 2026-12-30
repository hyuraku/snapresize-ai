import { describe, it, expect, vi, afterEach } from 'vitest';
import { computeSmartCropRect, findSmartCropRect, locateSubject } from './smartCrop';
import { cropAndResize } from './imageProcessing';
import type { CropRect, SmartCropStrategy } from '../types';

const STRATEGIES: SmartCropStrategy[] = ['subject', 'rule-of-thirds'];

/** jsdom に ImageData は無い。実装は width / height / data しか読まない */
const makeMask = (
  width: number,
  height: number,
  isSubject: (x: number, y: number) => boolean,
  alpha = 255
): ImageData => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (isSubject(x, y)) data[(y * width + x) * 4 + 3] = alpha;
    }
  }
  return { width, height, data } as unknown as ImageData;
};

const inside =
  (left: number, top: number, right: number, bottom: number) =>
  (x: number, y: number): boolean =>
    x >= left && x < right && y >= top && y < bottom;

const contains = (outer: CropRect, inner: CropRect): boolean =>
  outer.x <= inner.x &&
  outer.y <= inner.y &&
  outer.x + outer.width >= inner.x + inner.width &&
  outer.y + outer.height >= inner.y + inner.height;

/** 切り抜き範囲の必須条件: 整数・画像内・出力と同じ縦横比 */
const expectValidRect = (
  rect: CropRect,
  imageWidth: number,
  imageHeight: number,
  targetWidth: number,
  targetHeight: number
): void => {
  for (const value of Object.values(rect)) expect(Number.isInteger(value)).toBe(true);
  expect(contains({ x: 0, y: 0, width: imageWidth, height: imageHeight }, rect)).toBe(true);
  expect(rect.width).toBeGreaterThan(0);
  expect(rect.height).toBeGreaterThan(0);
  // 丸めは各辺 0.5px まで
  const ratio = targetWidth / targetHeight;
  expect(Math.abs(rect.width - rect.height * ratio)).toBeLessThanOrEqual(0.5 + 0.5 * ratio);
};

describe('locateSubject', () => {
  it('returns the centroid and the bounding box', () => {
    const subject = locateSubject(makeMask(100, 100, inside(40, 20, 60, 50)), 100, 100);
    expect(subject).toEqual({
      centerX: 50,
      centerY: 35,
      bounds: { x: 40, y: 20, width: 20, height: 30 },
    });
  });

  it('converts a mask of a different size to image coordinates per axis', () => {
    // モデルのマスクは正方形で、元画像の縦横比を保たない
    const subject = locateSubject(makeMask(100, 100, inside(40, 20, 60, 50)), 400, 200);
    expect(subject).toEqual({
      centerX: 200,
      centerY: 70,
      bounds: { x: 160, y: 40, width: 80, height: 60 },
    });
  });

  it('returns null when nothing is opaque enough', () => {
    expect(
      locateSubject(
        makeMask(50, 50, () => false),
        50,
        50
      )
    ).toBeNull();
    expect(
      locateSubject(
        makeMask(50, 50, () => true, 127),
        50,
        50
      )
    ).toBeNull();
    expect(
      locateSubject(
        makeMask(50, 50, () => true, 128),
        50,
        50
      )
    ).not.toBeNull();
  });

  it('ignores a few stray pixels', () => {
    expect(locateSubject(makeMask(100, 100, inside(0, 0, 3, 3)), 100, 100)).toBeNull();
  });
});

describe('findSmartCropRect', () => {
  it('centers the crop on an off-center subject', () => {
    const mask = makeMask(1000, 1000, inside(650, 450, 750, 550));
    const rect = findSmartCropRect(mask, 1000, 1000, {
      strategy: 'subject',
      targetWidth: 300,
      targetHeight: 300,
    });
    expect(rect).toEqual({ x: 550, y: 350, width: 300, height: 300 });
  });

  it('places the subject on the nearest third lines', () => {
    const mask = makeMask(1000, 1000, inside(250, 650, 350, 750));
    const rect = findSmartCropRect(mask, 1000, 1000, {
      strategy: 'rule-of-thirds',
      targetWidth: 300,
      targetHeight: 300,
    });
    // 重心 (300, 700) は左下寄りなので、窓の左 1/3・下 1/3 の交点に来る
    expect(rect).toEqual({ x: 200, y: 500, width: 300, height: 300 });
  });

  it('does not cut the subject when the window is large enough', () => {
    const shapes: Array<[string, (x: number, y: number) => boolean, CropRect]> = [
      [
        'small, near a corner',
        inside(700, 100, 800, 200),
        { x: 700, y: 100, width: 100, height: 100 },
      ],
      [
        'half of the image',
        inside(200, 300, 700, 800),
        { x: 200, y: 300, width: 500, height: 500 },
      ],
      [
        'body with one arm stretched out (centroid far from the box center)',
        (x, y) => inside(100, 200, 300, 800)(x, y) || inside(300, 300, 900, 340)(x, y),
        { x: 100, y: 200, width: 800, height: 600 },
      ],
    ];
    for (const [name, isSubject, bounds] of shapes) {
      const mask = makeMask(1000, 1000, isSubject);
      for (const strategy of STRATEGIES) {
        const rect = findSmartCropRect(mask, 1000, 1000, {
          strategy,
          targetWidth: 100,
          targetHeight: 100,
        });
        expect(contains(rect!, bounds), `${name} / ${strategy}: ${JSON.stringify(rect)}`).toBe(
          true
        );
      }
    }
  });

  it('does not enlarge pixels when the image is big enough for the output size', () => {
    const mask = makeMask(400, 300, inside(300, 100, 320, 120));
    const rect = findSmartCropRect(mask, 4000, 3000, {
      strategy: 'subject',
      targetWidth: 1080,
      targetHeight: 1080,
    });
    expect(rect).toMatchObject({ width: 1080, height: 1080 });
  });

  it('keeps the top of a subject that is too tall for the output', () => {
    // 縦長写真の立ち姿 → 横長プリセット。重心や画像中央に合わせると頭が切れる
    const mask = makeMask(1080, 1920, inside(600, 500, 900, 1800));
    for (const strategy of STRATEGIES) {
      const rect = findSmartCropRect(mask, 1080, 1920, {
        strategy,
        targetWidth: 1200,
        targetHeight: 630,
      });
      // 上端 500 に余白 54（短辺 1080 の 5%）
      expect(rect).toMatchObject({ x: 0, y: 446, width: 1080, height: 567 });
    }
  });

  it('centers horizontally on a subject that is too wide for the output', () => {
    const mask = makeMask(1920, 1080, inside(100, 400, 1500, 700));
    const rect = findSmartCropRect(mask, 1920, 1080, {
      strategy: 'subject',
      targetWidth: 1080,
      targetHeight: 1920,
    });
    expect(rect).toMatchObject({ y: 0, height: 1080, width: 608, x: 496 });
  });

  it('returns null when no subject is found', () => {
    const rect = findSmartCropRect(
      makeMask(100, 100, () => false),
      1000,
      1000,
      {
        strategy: 'subject',
        targetWidth: 300,
        targetHeight: 300,
      }
    );
    expect(rect).toBeNull();
  });
});

describe('computeSmartCropRect', () => {
  it('always returns an integer rect inside the image with the output aspect ratio', () => {
    const images = [
      [773, 491],
      [1080, 1920],
      [4001, 2999],
      [120, 90],
    ] as const;
    const targets = [
      [1080, 1080],
      [1080, 1920],
      [1584, 396],
      [820, 312],
      [101, 4096],
    ] as const;
    // 位置と大きさを画像に対する比率で振る（端に接するもの・画像いっぱいのものを含む）
    const boxes = [
      [0, 0, 0.1, 0.1],
      [0.9, 0.9, 0.1, 0.1],
      [0.33, 0.05, 0.3, 0.9],
      [0, 0, 1, 1],
    ] as const;

    for (const [w, h] of images) {
      for (const [tw, th] of targets) {
        for (const [bx, by, bw, bh] of boxes) {
          for (const strategy of STRATEGIES) {
            const bounds = { x: bx * w, y: by * h, width: bw * w, height: bh * h };
            // 重心を箱の中心からずらす
            const centerX = bounds.x + bounds.width * 0.3;
            const centerY = bounds.y + bounds.height * 0.8;
            const rect = computeSmartCropRect(
              w,
              h,
              { centerX, centerY, bounds },
              { strategy, targetWidth: tw, targetHeight: th }
            );
            expectValidRect(rect, w, h, tw, th);
          }
        }
      }
    }
  });
});

describe('cropAndResize', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('draws the crop rect onto the whole output canvas', () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as null);
    const source = document.createElement('canvas');

    const canvas = cropAndResize(source, { x: 10, y: 20, width: 300, height: 400 }, 1080, 1440);

    expect([canvas.width, canvas.height]).toEqual([1080, 1440]);
    expect(drawImage).toHaveBeenCalledWith(source, 10, 20, 300, 400, 0, 0, 1080, 1440);
  });
});
