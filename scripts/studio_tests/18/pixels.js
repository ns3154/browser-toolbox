// SPDX-License-Identifier: GPL-3.0-or-later
// 基准来自当前订单网页原截图，两个矩形外包括紧邻边界的每个通道都必须不变。
export async function checkOrder(ctx, original, merged, received = "") {
  const result = await ctx.page.evaluate(
    async (raw, output, received) => {
      async function decode(bytes) {
        const image = await createImageBitmap(
          new Blob([new Uint8Array(bytes)], { type: "image/png" }),
        );
        const canvas = new OffscreenCanvas(image.width, image.height);
        canvas.getContext("2d").drawImage(image, 0, 0);
        image.close();
        return canvas;
      }
      const images = [await decode(raw), await decode(output)];
      if (received) {
        const selectors = {
          ocr: "#s21-image",
          compress: ".s20-before canvas",
          color: ".s19-image",
        };
        images.push(
          typeof received === "string"
            ? document.querySelector(selectors[received])
            : await decode(received),
        );
      }
      const width = 1120, height = 680;
      if (images.some((c) => c.width !== width || c.height !== height)) {
        throw new Error(
          "订单尺寸错误",
        );
      }
      const layers = images.map((c) => c.getContext("2d").getImageData(0, 0, width, height).data);
      const samples = [
        [80, 80],
        [20, 20],
        [876, 242],
        [595, 406],
        [596, 406],
        [1064, 450],
        [1065, 450],
        [741, 486],
        [742, 486],
        [1064, 530],
        [1065, 530],
      ].map(([x, y]) => {
        const i = (width * y + x) * 4;
        return { x, y, rgba: layers.map((a) => Array.from(a.subarray(i, i + 4))) };
      });
      const errors = layers.slice(1).map(() => ({ inside: 0, outside: 0 }));
      let masked = 0, changed = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const inside = x < 1065 &&
            ((x >= 596 && y >= 406 && y < 451) || (x >= 742 && y >= 486 && y < 531));
          if (inside) masked++;
          for (let c = 0; c < 4; c++) {
            const i = (y * width + x) * 4 + c;
            const expected = inside ? (c === 3 ? 255 : 0) : layers[0][i];
            if (expected !== layers[0][i]) changed++;
            for (let j = 1; j < layers.length; j++) {
              if (layers[j][i] !== expected) {
                errors[j - 1][inside ? "inside" : "outside"]++;
              }
            }
          }
        }
      }
      return { samples, masked, changed, errors };
    },
    Array.from(original),
    Array.from(merged),
    typeof received === "string" ? received : Array.from(received),
  );
  console.log("订单逐通道", JSON.stringify(result));
  ctx.equal(result.masked, 35640, "两块遮盖逐像素计数");
  ctx.assert(result.changed > 0, "确有原始内容被覆盖");
  ctx.equal(result.samples[1].rgba[0], [255, 255, 255, 255], "原截图空白处为不透明白色");
  ctx.equal(result.samples[2].rgba[0], [246, 251, 248, 255], "原截图订单底色");
  for (const sample of result.samples.slice(0, 3)) {
    for (const rgba of sample.rgba.slice(1)) {
      ctx.equal(rgba, sample.rgba[0], "原截图对照点各通道不变 " + sample.x + "," + sample.y);
    }
  }
  for (const counts of result.errors) {
    ctx.equal(
      counts,
      { inside: 0, outside: 0 },
      "合并或收到的全图黑区、边界和全部非遮盖像素逐通道一致",
    );
  }
  return [1120, 680, true, ...result.samples[1].rgba.at(-1)];
}
