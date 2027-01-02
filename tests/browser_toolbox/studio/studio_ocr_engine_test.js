// SPDX-License-Identifier: GPL-3.0-or-later
import { deepStrictEqual as equal, ok, rejects, throws } from "node:assert/strict";
import { samples, unpack } from "./studio_ocr_engine_pixels.js";
import { loadModel } from "../../../pages/tools/studio/image_ocr/engine/model.js";
import { MODEL_DATA } from "../../../pages/tools/studio/image_ocr/engine/model_data.js";
import { readPixels } from "../../../pages/tools/studio/image_ocr/engine/reader.js";
import {
  createOcrEngine,
  OCR_LIMITS,
  validateRegion,
} from "../../../pages/tools/studio/image_ocr/engine/index.js";
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";
const match = await loadModel();

Deno.test("离线识别：真实模型中心表、非汉字和汉字首尾原型与全部码点", () => {
  const raw = Uint8Array.from(atob(MODEL_DATA), (c) => c.charCodeAt(0));
  equal(raw.length, 1280 + 21649 * 69);
  const edge = new Map([[0, "!"], [656, "—"], [657, "一"], [21648, "鿿"]]);
  for (let i = 0; i < 21649; i++) {
    const start = 1280 + 69 * i;
    const cp = raw[start] + raw[start + 1] * 256;
    if (i >= 657) equal(cp, 0x4e00 + i - 657);
    else {ok(
        cp >= 33 && cp <= 126 ||
          "¥€£，。！？：；、（）【】《》“”‘’…—".includes(String.fromCharCode(cp)),
      );}
    if (!edge.has(i)) continue;
    equal(String.fromCharCode(cp), edge.get(i));
    const v = Float32Array.from(
      { length: 320 },
      (_, k) => raw[5 * raw[start + 5 + Math.floor(k / 5)] + k % 5] / 255,
    );
    const height = raw[start + 3];
    const box = {
      x: 0,
      y: 192 - height + raw[start + 4] - 128,
      width: height * Math.exp((raw[start + 2] - 128) / 40),
      height,
    };
    const line = { height: 192, scale: 1, y: 0, descent: 0 };
    const result = match(v, box, line, i >= 657 ? "zh" : "en");
    equal(result.text, edge.get(i));
    ok(result.cost < .001);
  }
});
Deno.test("离线识别：模型缺字节、同长篡改和坏编码拒绝加载", async () => {
  await rejects(loadModel(""), /OCR_UNAVAILABLE/);
  await rejects(loadModel(MODEL_DATA.replace(/A/, "B")), /OCR_UNAVAILABLE/);
  await rejects(loadModel("!"));
});
Deno.test("离线识别：独立简繁中文、英文、数字、混排像素逐字相符且原像素不变", async () => {
  for (const sample of samples) {
    const region = await unpack(sample);
    const before = region.data.slice(), progress = [];
    const result = readPixels(
      { ...region, language: sample.language },
      match,
      (p) => progress.push(p),
    );
    equal(region.data, before);
    equal(result.text, sample.text);
    equal(progress, [0, 100]);
    equal(result.lines.length, 1);
    equal(result.lines[0].symbols.map((s) => s.text).join(""), sample.text.replaceAll(" ", ""));
    for (const { box, confidence } of result.lines[0].symbols) {
      ok(confidence > 0 && confidence <= 1);
      ok(
        box.x >= 0 && box.y >= 0 && box.x + box.width <= region.width &&
          box.y + box.height <= region.height,
      );
    }
  }
});
Deno.test("离线识别：反色、透明底、多行与无字", async () => {
  const { data, width, height } = await unpack(samples[2]);
  const both = new Uint8ClampedArray(data.length * 2);
  both.set(data);
  both.set(data, data.length);
  const region = { width, height: height * 2, data: both, language: "digits" };
  const expected = [samples[2].text, samples[2].text].join("\n");
  equal(readPixels(region, match).text, expected);
  for (let j = 0; j < both.length; j++) if (j % 4 !== 3) both[j] = 255 - both[j];
  equal(readPixels(region, match).text, expected);
  for (let j = 0; j < both.length; j += 4) {
    both[j + 3] = both[j];
    both.fill(0, j, j + 3);
  }
  equal(readPixels(region, match).text, expected);
  for (let j = 0; j < both.length; j += 4) both.fill(255, j, j + 3);
  equal(readPixels(region, match).text, expected);
  for (const v of [0, 255]) {
    both.fill(v);
    equal(readPixels(region, match), { text: "", lines: [], confidence: 0 });
  }
});
Deno.test("离线识别：共享预算边界、无效输入、预取消和释放", async () => {
  equal(OCR_LIMITS.maxPixels, LIMITS.ocrPixels);
  equal(OCR_LIMITS.maxSide, LIMITS.imageSide);
  for (const [width, height] of [[2000, 2000], [LIMITS.imageSide, 1]]) {
    validateRegion({ width, height, data: new Uint8ClampedArray(width * height * 4) }, "en");
    throws(() => validateRegion({ width: width + 1, height }, "en"), { code: "LIMIT_EXCEEDED" });
  }
  const engine = createOcrEngine();
  const input = await unpack(samples[0]);
  await rejects(engine.recognize({ ...input, data: input.data.slice(4) }), {
    code: "INVALID_INPUT",
  });
  await rejects(engine.recognize(input, { language: "bad" }), { code: "INVALID_INPUT" });
  await rejects(engine.recognize(input, { signal: AbortSignal.abort() }), { code: "CANCELLED" });
  engine.dispose();
  engine.dispose();
  await rejects(engine.recognize(input), { code: "CANCELLED" });
});
Deno.test("离线识别：两种字号的分栏、遮盖和行框", async () => {
  const a = await unpack(samples[0]), b = await unpack(samples[4]);
  const width = a.width + b.width + 250, height = a.height + 50;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const [image, x] of [[a, 0], [b, a.width + 200]]) {
    for (let y = 0; y < image.height; y++) {
      data.set(
        image.data.subarray(y * image.width * 4, (y + 1) * image.width * 4),
        (y * width + x) * 4,
      );
    }
  }
  for (let y = a.height + 5; y < a.height + 34; y++) {
    for (let x = 100; x < width - 50; x++) {
      data.fill(0, 4 * (y * width + x), 4 * (y * width + x) + 3);
    }
  }
  const result = readPixels({ width, height, data, language: "mixed" }, match);
  equal(result.text, samples[0].text + " " + samples[4].text);
  equal(result.lines.length, 1);
  ok(result.lines[0].box.height < a.height);
});
Deno.test("离线识别：紧贴深色或浅色实心遮盖的窄边框不会被当成文字", () => {
  const width = 371, height = 44;
  for (const matte of [0, 255]) {
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const inside = x > 2 && x < width - 3 && y > 2 && y < height - 3;
        const p = (y * width + x) * 4;
        data.fill(inside ? 255 - matte : matte, p, p + 3);
      }
    }
    equal(readPixels({ width, height, data, language: "mixed" }, match), {
      text: "",
      lines: [],
      confidence: 0,
    });
  }
});

// 仅用于测试的 16 像素印刷样本。四个未参与训练的 OFL 1.1 字体家族各取首句，保留失败例。
const smallPrint = [{
  "language": "en",
  "text": "Jump right now",
  "font": "LiberationSans-Regular.ttf",
  "size": 16,
  "width": 148,
  "height": 40,
  "pixels":
    "H4sIAAAAAAACE+2WXUgUURTHr7hWuqm0YyurVuqaLS7momhfD1lgCIJUShmKH5WFgrpZgmkarVBZGJT5UiAZRCa1YWGmqOSD+SJIYaaoQaukoClWZFruvzMzYrsq4icVzP9h5twz53J/nHPuvQNIkiRJ0n+hHYwFLDyaK7AYuOeuElNb875FMBnfzcV0O2GlqaICljhxmilpVZjk18k4EQQoizOdFYYvMXKPUsCxKE3hcHBIDNtwK9J+lK9dX4S9241cX2LKN7g6RgxgL2OslQ9RlogO/DjnYbc5ewIqAzDAjtAn1bWlM7n7FXVlsfCyrvh1w1Bsyut+rogSw1x1ycYJninU87UpxkdLsZrszldcKsZD4sbMQuL8z3c2kgNJimf9T5z0iDsAPFKrgC4ReolM+4FBdhxoZc3gyAGD7JtYKX+xx3tZGfDdhWfaTZ7EENonU7Vz38U7gjFoe5WMLPn4PadJpF5w6kHpRvMymM4AZnYTMLGX4PTkrWRvxAVTRKZa9paMwzxTJhmZPhZMetFRzxrJqGBtvZQebU1YGRKPLaOfhL5ld0HpqAZ3kQb1lDBhwRyRycg+kHFaOxV7Vm3BNOV4KmDX0sRtxUOy0UsnoS5dHFPkTmA9z3R0FlOGkKe2PwsSU7Uwjp6PqUHIUzlrR2qMMRB1mk/MtGCcHO0kzFvjAA9Kwi/vWUx8wxSsHbNi6mblwJhyPqZhuytk6J1/wrglIx1fZSWahaeo3iahLp01AYe8Wt4n+8xiUhX2NbjEwooJOk2LKdbPkilc1z5syYRTXFX/QzlVfsTW+zEQ6Ju2iLo98LPXVtC7O9RBVZgXMJMpn86n6JEZTB171njeSQmyQHjBcTVWTONZbjKvy/xWC2Z0XKWxyhU7Ta1ut2l19NAjLPov3c9zM0Womz6W2FT9U0yf45UO2+9Lf1SSJEmSJEmSJEmSrPQbP/ybZyAXAAA=",
}, {
  "language": "en",
  "text": "Jump right now",
  "font": "LiberationSans-Italic.ttf",
  "size": 16,
  "width": 148,
  "height": 40,
  "pixels":
    "H4sIAAAAAAACE+1We0yNcRh+fSocO8lp6PQHKcMkwyi3xDFyiFLCXEbk1h/HliHHZS5pQtiQy+Zsbmu5HXUio1Bu5b7JJSqVs1Dm0nJpOI/3d77W2NjOscxs3/PHd573/T3nO+/3/p739x1AgQIFCv4PjCKSPjisXhjwQxDX8y/VdO/6iK6Oqy9d/iEYNL2BpI9u6qoCov/sezb1lgY2LKGJS/rilojz9JiZ53rcprNDWg603uyjCn2HC5Sva+VzRJbxSg/dXSoATgS06HkxbDKeUHqESrsPdRKRVpbk2xPAtVEenmFP8YAKgcO0HyiiO87UVEQWbFF9A6yUiTQal3fXO3L8rcuqzUglXU7JLNdyu+yIS7j54QGpDrnShld5/poUHCWduSTatdaWTUX1QpJGI80lU1xrkd/CaC3X+316RTlAYMetwAKdU31Ko0rMCGKSRRUwujwEwtq+5h01YL5bGVBM6XaZUbQonq03KJSjtXQRRukmYKYn2CqeSEhEwkLF6BUljEoXvkpmFPrErsHb1mecqsnYFug1j8kGD0A/TBhsNl88UhAYzp/PG2rSD+TLiGhUNTMx2UNvMSaYyV7pI2YGyXfSi8T+ZnX36RyTKjoIzUFMTV4UjxR/m1M1jQtBvWsqk0khgHYlOOJfraScr62SOHuV8u0y7xV8aZeIDLrPZLUvZ1YxMXQHes+V76QVifguOEDvhKcoG912vXB/vTL2m5/JOY97L+E25/EYeRlQTceBO8KPmVRTRMLeKS7206uaTohHt2AnvecwOAo1IoOhk3lIdqJRAt1EbJdEuLt5DQZvXB2D5Ogsbb3Dw9x3G1BIuVwAj106z8c5KgFMLp+Bdd48MDtY1D/CrrWvZLP1TGQFCiiRM6Vii5PwiL0lS0TCM5E9xmNh6z8WiFjmdRup+tAkx1s0x/NwRvehNu5TQqlpMN3AJjXvu0Gc1ZF6LO7gX2hd2lIe4k3uvJLM1itzW/DibDCdljNlTK7Q7opGSSVl4WOn8c8q4to8AmI7swsP+ajfOF5TbYym/YxqJss17rOPUi2mDeEgRBzPfgnQRZz0VQXmylL7ylQxAcd81RNS6aWcMXPXPvRTJzVKLKKNxaPbeIQ/EPcV23+KDE12mGrW/nZpet9/83Iu5134BSZEFZdtljL+TU1mqvrlO3u4Wj3AovyfUqBAgQIFChQoUPAzvgPsmPTzIBcAAA==",
}, {
  "language": "en",
  "text": "Jump right now",
  "font": "Carlito-Regular.ttf",
  "size": 16,
  "width": 140,
  "height": 40,
  "pixels":
    "H4sIAAAAAAACE/v/fxSMglFAXXCc4TSRKr8q5SM48vUQ+pTJgLjliyIWtyw1HhC3oACYW9qo7JbfDIv//3/PsP6/xoIwLssXEyQFk7///y+ztYhfZCJEEedaW9Zz/9XL//8/Y83BwMBw8L98eQav3Jz/kUwMDOJgJRKbU3jk5/3//71YlN3q7P/AwP//fwi0/v9/kfkeWW5RF15+1cHM6eJmru7//6XlZ9/sZNgJVsQuueHxf5Bb/slk35zNUPP1vzz31JvlzHffJ+g9fgZWIi4y62YZ893/ISo7LmVz3J3H/ev/dg5TYMDpkBcu6iX//29kOPn/f7Av0C2VQFmjaIhbykAk0C0PGe7+/y+5HhhHQNlfLAv/Z8PiSLwRLHAd7HqtpJdMB/9n57G9+u9QSaZbgJGwn+H+///J1kC3NANl460gbpkOdctPkbbfe5ivQtMLfz+SW9rBAqsYPgLpBL3/FjX/Fc7YLfrCdox4txxiuIbHLVEOqG75v42BkbP/PxFuaTW/IvWvO2Kz6F/i3bKE8dN/7in//7/C5pa/ynlobjHrevrrP5JbctDccp1hN5DWTvp/ibkq/f8NwdwEol3y6aqp5///7jpnTzgwortFZcflNLY7aG5JZGARMl+PcEsDz6mNyG75H6S2+0o+O1CbAu+W//9V+NcS7ZZYFtun///fteU0OKmM7pY4Wy7tw/9R3XJL7cLd85mcP+FueaTPF/sP2S3fikTZLUFFVg4fsGAoYftMjYIHnF7QQZctkDjJ/IXOFRVWt+xhm33roEXU/8Hglv/zdDgVSugdLKNgFIyCUTAKRsEoGAWjYBQMTQAAMdUszeAVAAA=",
}, {
  "language": "en",
  "text": "Jump right now",
  "font": "Carlito-Italic.ttf",
  "size": 16,
  "width": 139,
  "height": 40,
  "pixels":
    "H4sIAAAAAAACE+1WaUhUURQ+z5nQUaccxxZ1xMhWadM0txYrtEVbrExpsSyC0kzTSUiwIiM3EsOkwqhs0dTKsKjUiHJL3Egzs6HGbLESJFo0ddSvO2+iH9WPKYZ+vY/Hvefe+91zv3Pvefc9QIAAAQbDRZFGP2KtrPin/Y7u6oyjEQaUkqjQk1gju/PTrqYXOmNVkgGlhHn8w6Q8UT9fD1mfN6AU/3XwD2K1eziUOxo9zQ8gcYwN2/6oiLerpXM6eM6uqJpZR9LlwEDSRCMi8WCyvXqx+cpvDyVElM8zlCof84BeJnKmiWMuCiU9QKQjG1gSp7+UGTGYrmS1IglBfvPKMiTxkc0LFwFrQzyvVo0K5zkrQlySq6JnAqmKkmavKfcQNtm1qJQr0Nygyte9PCN49q0SrhAnjbNUaVxlGzXio5T7ApW4XX8plumQHWPxinLgafYSjRQI7HUG3CRVwHYvnuMkUwOBK4BZacBBT8BvWCObeRxXuD6dFyezp4BFZueITNZwiYAsDynLrCoQE6C/kq90jT3AKyqHXRhQyuJBCNsVm2A2GrqQJ8lDWeHGdshrY1+TXQwwdTOgEV1AmvUPN/JdQB934YSxdo+WrIH3oQH7Yp+MXqu7+kt5TE0tVMveaWofEOcBZ4yHgAWh0BgVak8vWsvpoQJW2iQD92ScQt4FSE8C7XQfUe46Lz1UBKjpQexEbWtsLPZsyHdE7LaLk/8ia7OGDz4kNboniTSviR3JIQfWOX4/W+gRUMI1aDmtVAf0G+Uws78jdyvQRbeACnqONYE6L61UD5SROk0+CNwWtyDbde4pXHaZn6G3kA+14+JYNKee+AYoUEVvWHZ4s26T02yhyJbrMt0FVkqdQBtV8I0zDt1ooMdALteL5R5NdTrGe+AS1//CRNl6VbYPaDKV90AlGf5ZXyV9FpY72eEqpdNunvNAnpiFtHQT0EnFyDVLGG2bMKhbXQJtzO1o2TBWKqfDKKRPQMpIoMjSNptnaKcms8QpdZZM0mauxiSe3ToWYYa4blIn/CHFLUOrn9X7bPnPn6bd3r/3dXBHVK1nrSv/s5SA9X/ovOJsauVbLvxCCBAgQIAAAQIECBDwK74DVB9197gVAAA=",
}, {
  "language": "en",
  "text": "Jump right now",
  "font": "LiberationSerif-Regular.ttf",
  "size": 16,
  "width": 139,
  "height": 40,
  "pixels":
    "H4sIAAAAAAACE+2WX0hTURzHjz34MimI1C3rzkkgFTJInIYwpwVpFzcTdeIqUxRnYIv0QaSgXJBks1KoRhQkFa1VVA9zOlJi5Uu2IkzoH0qJBUXMRfbHuW/nOlOXFlvZeuh8Hu4958fvcD/3d36cewEGg8H4P3A3LONMwaVeb5oetnO1f0MmmQ8ysUE1M86YUnnS8U9UvjN+5hky6vzjHW0LrHJ5aTOcmcnojNeWSlae35coqkZXTPZmieLRZIqdqzdKrblxwOOcii2x1bQq+WUJkk6cEK3TumnCLa6kUraiGxhS5xcUjKCJ5PcJC1/uTnGFWJXEZsCYDGwoHfusWTXss5DnkB/ARNFan38/snqOPDxJVZIagaxyGqjy+nQKQDpVlQz9hDdXCaTSfqpNBRRVwDkdYL6I31UxAKckwCi5DbkR6CP3Z1qDqoxHWAC90h8wS2ap0PkxGVxkkFaOuGASTyA76iMKPH+icjoW+EB6JlXek6sBKpDtB1QGf0BInK3SJoWVfBLew4pXEXfflIkujRWH1it5P1d5S24EqtyJ3q7dNvprFTe5AqTXHnfq1DfbQ1PZBaw+PL/KPTIQqLJz1qPnUXlAXgD9dIPQmlDos0WWuIP3KP/qFfcCG/N8X+rmUdFnIkDFl04IiUwfmlZZszdABWkHgT20bTGyqB7emFDOCUMKb6a37uWyoq3ia/Z4hd2lFrV4GknlO7miYhM/PJll49IscPBRzZ4Wk9PpSNLbuPW9TzWiC2hdkiM0toPOB/jFFgzymsLC18IaFT0Has4uzHkjPzQ31h8nXGt0Yf46CRv0I30xtC1HpF3hNbFGK61zo0ezS4t5G/uLYDAYDAaDwQg/3wBDmdwSuBUAAA==",
}, {
  "language": "en",
  "text": "Jump right now",
  "font": "LiberationSerif-Italic.ttf",
  "size": 16,
  "width": 140,
  "height": 40,
  "pixels":
    "H4sIAAAAAAACE+1VbUhTURg+WzkV76xIyjIzE4IK/yw1idB0EZpY9uksbIYLhSyUTDL6sA/RPuyLMsLU/kSj7APDNP2zLCQTtYGYk5qaHxG1NKdTmdvTu3uj/hi4MP90nx/3nOfcZ+99znve8w4QIUKEiP8Obaks/MEktUfX/Zo2Kzb8AzOv2bPJSh/n/Z4rs4WxuHwKvRSzrr/52bwyfhjxbZ1CLxlyDKhcrLB7aIdTJG3RXOF7pedDYD97EyHfZ3dIrBnMkODRXCS7BRjVmoRALT6zV9tmx9h641ziz5NiSCPp2EocKI9OUj6FzucSMDYE0/yzznjZEArkrwA6mR6lnNqUHqAZVMVSviRZX8tYBa95Iot/kWHpZ7Uw+NfD5laGGllibwNrRf5KIcptLvmTg5cu6kW7+wfs2gvknAAiK53xslADqLcDldIRZC0YxKHFFqh3A+kKejk3l9fkzTbSs459QTjFNzADCvxM0LNuJO4QohxaNujg3z1LiPheQ34QzF6bYAqyO2HlG7sMBNMXCgKAWPIVlQaEngbW084w5yov2rOVrywvvCMbeORuQxIptRywKkcIszGV51ppPxGfU6hwt51P98XJh86k5SXTAXItkBwDBNAp+xYCnnTLvQuAXlbHi0KO8XsPw52ZtM8zlDEFKY8HU5HdF8IsvcrzXG+a90vvopvpVe2sU+lMWnDTYww9VComv0yMSqtglujwkbXAxKopV4GCyPMuv/cUXJdRee5UY9ytCtimpiJrEa6TtJrnNxxeiuQDlNHIGjsX5cSFz+7D5iNAK2voU3PFdOBdqGefUTljDDrWh/dL3vCyHtbkGPyvoJaVmC/IL9JZUSNYfg4NPxvCWyodB+9wa4HRu4hWwlYDa4KdSMrhkC1po4AtelacUaIxazk77swFLnKluO4akaTSC7IayTA9LdKEJhyQhzS6Psd9Ulpd4jstiuWZDsU9Kh0HR3m4KoLvPGmUkv3PpqbtpP6xxzfKzNP8P7U2a6LV5HFY4/dOs5Ub8pgXEyzvCFaGHpzutIgQIUKECBEiRIiYCD8A41ZuAuAVAAA=",
}, {
  "language": "en",
  "text": "Jump right now",
  "font": "LiberationMono-Regular.ttf",
  "size": 16,
  "width": 180,
  "height": 40,
  "pixels":
    "H4sIAAAAAAACE/v/fxSMglEwCkYBKcBZG02gWJke1p5mYGDwJlfzwql43Kx6mlZu/nL8uLY31UxDcvMbhtM0DGpzb5htx4H2nOOeyeN1VkH67P//uYab1Nj0j6Eo/sa89pgxh+jN//9fA2MImja6JDl9jjCcApqivkOb0+g4UKiaAQSyUfTm2e7S49A7DGJuMWEXCH74/799HFjmJ/NSStx8mSliP4PZeb2k//+LRGyOXbAR+4qiWi1buGDl7Df///99/DgB4uYNDJ1PFqkxnAeaIm577JK5wp///z9uZdj6+PF71FiQAsnKAmX3M5U+OGek/vN/ujVY5jpIMwVuZtj8Xzrjf44TUIzh3P//lxg2oqi2Y5oFZ2dD3BxmACQywG5muP3//zqG++CMgpE2ELLeWkDuCYb1/ydIgGU2Mn2nzM2X/6s3/S+3AIpxA8X+snShqPaW+IPuZt04cGCDwxnIOsZwBoeb4bKiGSCTmWv/72D48oTR+3+P8n/K3Hz7v3r7/3JzoJgcSJq3HtXNDv/R3ayUCXbLeSRTsLsZLstZBeIL5v9/yHBpWpDAtzQ/Et1sEggkSpSAxG40NwuCw7kb1c3eGG7WjgcSW0lxs3I6kPWHqf7/P+4NnmvdtjpVEO/caZJf//8VKwCyWvj+AQk0NzPcA6XnrYTc7G8CJArR3HyO4QRuN4dpAlmHGLb//2/UJfR1SrbyIuLdfJk1eE8eIyj57WTovLvcGM3NfF7XbjlKfsfu5ufAckP98eOXwKqFYc7r1Tpobn7LnHD26Aocbj7PXP7olK4xMGdEmQb/f6zDdYaEdLFeh1MTYnC5OKf3WYbjKG5WWabMZogWxXA3y4NLYAbj////lQlxh+5guI7i5v8zZFnFvHG4+f9WIzah2FdARjPjsv//TRm/0qBWIwzWMXz9PwgAsW5+LFrx9IJh4P+h5Ob/q/Q5pOJfj7ZzR8EoGAWjYBSMglEwCkbBKBgFIwcAAHvEaM0gHAAA",
}, {
  "language": "en",
  "text": "Jump right now",
  "font": "LiberationMono-Italic.ttf",
  "size": 16,
  "width": 180,
  "height": 40,
  "pixels":
    "H4sIAAAAAAACE+1WfUxVZRh/7gfQvWzAjdShfMhdXCAsGymOzZuSYiOUjYZTtmbDkpZkojS1phkrlWxjxawUWH4wNJhZDicwq+VmgYiDWSn40cdOKjGQDQIueOHX8753fJzbP9ymza3398dzfuf5OO9znvd5n3MABQUFBQWf8Am16RU/UPN/sGwnEcX92+D6d0a8XsLsGufPHbtfOf/V0BC++p49LfeJcXrVcOP+VXrAVMQyIY/Fu6HAruW51j1HHonrA2IK3psVmN6tLy3d2RcTMIdZJe9QgdT15j4c9Ob+kFEgKac4yrKki3XzSeCkLjam8MNoy+JOZu4ih3/EFjdcVCkttcZbPuXcSHWAy1zKNCsFeCGsOiey4Bg1wWWKef/GCdMOnfdx2jSnpOo4sz6tjQ5L3dKEZi09NhUYscYVtlcbdrPuVppT07ThyaFDprnCukssZK//s4I+Ri+dkKacFN/qvJ86gGY6z/TRfODJTOwM6W+hdlygjaybl+nl/czgGG+gFnGpEwevlbYCl2kb34duFVpHvvdCrR4riy8MrcweX4kuqsU8v9FhW6lvOb8SxqLc2M+VM3yGYf9DyM5EVcBdlNJ1tiSu0XlvN/42zg+Yh8RlbbyoK/GRO2r4g3vNKBLoNx70Xuiwx1oGPLtI3C/I4Kiz5xYFdp3y6/Yt5wVpLDbEsvieC3aJriB+N95KBF6NZN1okL43VjgneF6CvDjWyZrz2NtiZ9bEbSU67qL3QpvHrKOWt8V9aD5+p6as6qif1iz3LeVhq3jA01ks9poGUWFxD5hOIz2HXyZVbmi9zj1y2wRfmC3kiGmvOL6BPPaWPc+szDQg98DlvdKSMWsnlTP7kb7CNaqzu5PqbZVTz3fZWqBGNmU4d9/QY7zJb8znUtxE+EdwWxezYWOY7hz10KSpG7JHzh0qBgajk5nOKGTxWrzcg38O/Wlj1n5DsejJyCH8TC99gIzXrX1TzzkjqOrzcNmv9qeuXMyevQpIXYfSaeim7/h5YTUd5eZDuoizdNlDejXtAh3UtLtARNIvbasj1gO35WxzynH/ou2b5hrdhL45YXU6Lt0uCjgDtBiie5A7c5UPfXHVaZ29Xe7h0VkByY0OLsT0fchbim+pBxX0daJ/dJk+ouQht4e8TB7cAU7ZLQsbg3js1ZI4n8FFcqbE+tmS2yeHnp6w/poeHJx2XnY3fxZ20pf36luzeaYPznXmbjwASMmYmt8526cdZ6J2PBA/bbbCqfmNbJpuSShxq79cBQUFBQUFBQUFBYX/Ef4G6bzbnyAcAAA=",
}];
Deno.test("离线识别：未训练字体小号英文正体与斜体的行框和字符误差", async () => {
  function distance(a, b) {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (const c of a) {
      const next = [row[0] + 1];
      for (let i = 0; i < b.length; i++) {
        next.push(Math.min(row[i + 1] + 1, next[i] + 1, row[i] + Number(c !== b[i])));
      }
      row = next;
    }
    return row[b.length];
  }
  let errors = 0;
  for (const sample of smallPrint) {
    const region = await unpack(sample);
    const result = readPixels({ ...region, language: "en" }, match);
    equal(result.lines.length, 1);
    for (const { box } of result.lines[0].symbols) {
      ok(
        box.width > 0 && box.height > 0 && box.x >= 0 && box.y >= 0 &&
          box.x + box.width <= region.width && box.y + box.height <= region.height,
      );
    }
    if (!sample.font.includes("Italic")) equal(result.text, sample.text);
    errors += distance(sample.text, result.text);
  }
  equal(smallPrint.length, 8);
  ok(errors <= 5, "小号英文八行共 112 字符，当前基线最多 5 个编辑错误");
});
