/*
 * 声线实验室 · DSP 核心
 * 与 Python 参考实现 voicelab/tools/dsp.py 逐函数对齐。
 * 全部在浏览器本地运行，不发起任何网络请求。
 */

export const SR = 16000;
export const NOISE_SEC = 1.5;

/* ---------------------------------------------------------------- WAV */

export function parseWav(buffer) {
  const view = new DataView(buffer);
  const rd = (o) => String.fromCharCode(view.getUint8(o), view.getUint8(o + 1), view.getUint8(o + 2), view.getUint8(o + 3));
  if (rd(0) !== 'RIFF' || rd(8) !== 'WAVE') throw new Error('不是 WAV 文件');
  const fs = view.getUint32(24, true);
  let pos = 12, off = 44, len = buffer.byteLength - 44;
  while (pos + 8 <= buffer.byteLength) {
    const id = rd(pos);
    const sz = view.getUint32(pos + 4, true);
    if (id === 'data') { off = pos + 8; len = Math.min(sz, buffer.byteLength - off); break; }
    pos += 8 + sz + (sz & 1);
  }
  const n = len >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(off + i * 2, true) / 32768;
  return { x: out, fs };
}

export function resampleLinear(x, fsIn, fsOut) {
  if (fsIn === fsOut) return x;
  const nOut = Math.round(x.length * fsOut / fsIn);
  const out = new Float32Array(nOut);
  for (let i = 0; i < nOut; i++) {
    const t = i * fsIn / fsOut;
    const i0 = Math.floor(t), i1 = Math.min(i0 + 1, x.length - 1);
    out[i] = x[i0] + (x[i1] - x[i0]) * (t - i0);
  }
  return out;
}

/* ---------------------------------------------------------------- YIN */

export function yinTrack(x, fs = SR, fmin = 60, fmax = 500, winS = 0.04, hopS = 0.01, thresh = 0.15) {
  const W = Math.round(winS * fs);
  const H = Math.max(1, Math.round(hopS * fs));
  const tauMin = Math.max(2, Math.floor(fs / fmax));
  const tauMax = Math.ceil(fs / fmin);
  if (x.length < W + tauMax) return new Float32Array(0);

  const nFrames = Math.floor((x.length - W - tauMax) / H) + 1;
  const out = new Float32Array(nFrames).fill(NaN);
  const d = new Float64Array(tauMax + 1);
  const cm = new Float64Array(tauMax + 1);

  for (let fi = 0; fi < nFrames; fi++) {
    const s = fi * H;
    d[0] = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      let acc = 0;
      for (let j = 0; j < W; j++) {
        const diff = x[s + j] - x[s + j + tau];
        acc += diff * diff;
      }
      d[tau] = acc;
    }
    let cum = 0;
    cm[0] = 1;
    for (let tau = 1; tau <= tauMax; tau++) {
      cum += d[tau];
      cm[tau] = (tau < tauMin || cum <= 1e-12) ? 1 : (d[tau] * tau) / cum;
    }
    let cand = -1;
    for (let tau = tauMin; tau < tauMax; tau++) {
      if (cm[tau] < thresh) {
        while (tau + 1 <= tauMax && cm[tau + 1] < cm[tau]) tau++;
        cand = tau;
        break;
      }
    }
    if (cand < 0) {
      let best = tauMin;
      for (let t = tauMin; t <= tauMax; t++) if (cm[t] < cm[best]) best = t;
      if (cm[best] >= 0.30) continue;
      cand = best;
    }
    let delta = 0;
    if (cand >= 1 && cand < tauMax) {
      const a = cm[cand - 1], b = cm[cand], c = cm[cand + 1];
      const denom = a - 2 * b + c;
      if (Math.abs(denom) > 1e-12) delta = (0.5 * (a - c)) / denom;
    }
    const period = cand + Math.max(-1, Math.min(1, delta));
    if (period > 0) out[fi] = fs / period;
  }
  return out;
}

export function medianFilter(x, k = 5) {
  if (k < 3) return x;
  const half = Math.floor(k / 2);
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const vals = [];
    for (let j = Math.max(0, i - half); j < Math.min(x.length, i + half + 1); j++) {
      if (!Number.isNaN(x[j])) vals.push(x[j]);
    }
    if (vals.length) {
      vals.sort((a, b) => a - b);
      const m = vals.length >> 1;
      out[i] = vals.length % 2 ? vals[m] : (vals[m - 1] + vals[m]) / 2;
    } else out[i] = NaN;
  }
  return out;
}

export function f0Stats(f0) {
  const v = Array.from(f0).filter((t) => !Number.isNaN(t)).sort((a, b) => a - b);
  const pct = (p) => {
    const idx = (p / 100) * (v.length - 1);
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    return lo === hi ? v[lo] : v[lo] * (hi - idx) + v[hi] * (idx - lo);
  };
  if (v.length < 10) return { n: v.length, median: null, rangeSt: null };
  const p10 = pct(10), p90 = pct(90);
  return {
    n: v.length,
    median: pct(50),
    p10, p90,
    rangeSt: p10 > 0 ? 12 * Math.log2(p90 / p10) : null,
    voicedRatio: v.length / f0.length,
  };
}

/* ---------------------------------------------------------------- LPC */

function levinson(r, order) {
  const a = new Float64Array(order + 1);
  a[0] = 1;
  let e = r[0];
  if (e <= 0) return a;
  const tmp = new Float64Array(order + 1);
  for (let i = 1; i <= order; i++) {
    let acc = r[i];
    for (let j = 1; j < i; j++) acc += a[j] * r[i - j];
    const k = -acc / e;
    tmp.set(a);
    for (let j = 1; j < i; j++) tmp[j] = a[j] + k * a[i - j];
    tmp[i] = k;
    a.set(tmp);
    e *= 1 - k * k;
    if (e <= 1e-12) break;
  }
  return a;
}

export function lpcPeaks(frame, fs = SR, order = 16, nfft = 1024, preemph = 0.97, maxFormant = 5500) {
  const n = frame.length;
  if (n < order + 2) return [];
  let mean = 0;
  for (let i = 0; i < n; i++) mean += frame[i];
  mean /= n;
  const x = new Float64Array(n);
  x[0] = frame[0] - mean;
  for (let i = 1; i < n; i++) {
    const cur = frame[i] - mean, prev = frame[i - 1] - mean;
    x[i] = cur - preemph * prev;
  }
  for (let i = 0; i < n; i++) x[i] *= 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));

  const r = new Float64Array(order + 1);
  for (let lag = 0; lag <= order; lag++) {
    let s = 0;
    for (let i = 0; i < n - lag; i++) s += x[i] * x[i + lag];
    r[lag] = s;
  }
  if (r[0] <= 0) return [];
  const a = levinson(r, order);
  for (let i = 0; i <= order; i++) if (Number.isNaN(a[i])) return [];

  const env = new Float64Array(nfft);
  for (let bi = 0; bi < nfft; bi++) {
    const w = (Math.PI * bi) / (nfft - 1);
    let re = 0, im = 0;
    for (let k = 0; k <= order; k++) {
      re += a[k] * Math.cos(-w * k);
      im += a[k] * Math.sin(-w * k);
    }
    env[bi] = 1 / Math.max(Math.hypot(re, im), 1e-9);
  }
  const peaks = [];
  for (let i = 2; i < nfft - 2; i++) {
    const f = ((Math.PI * i) / (nfft - 1) * fs) / (2 * Math.PI);
    if (f <= 90 || f >= maxFormant) continue;
    if (env[i] > env[i - 1] && env[i] >= env[i + 1]) peaks.push([f, env[i]]);
  }
  peaks.sort((p, q) => q[1] - p[1]);
  const sel = [];
  for (const [f] of peaks) {
    if (sel.every((s) => Math.abs(s - f) > 60)) sel.push(f);
    if (sel.length === 4) break;
  }
  sel.sort((p, q) => p - q);
  return sel;
}

export function stableFormants(x, fs = SR) {
  const W = Math.round(0.025 * fs);
  const H = Math.max(1, Math.round(0.01 * fs));
  if (x.length <= W) return null;
  const rows = [];
  for (let s = 0; s < x.length - W; s += H) rows.push(lpcPeaks(x.subarray(s, s + W), fs));
  if (rows.length < 5) return null;
  const lo = Math.floor(rows.length * 0.2);
  const hi = Math.max(lo + 1, Math.floor(rows.length * 0.8));
  const sel = rows.slice(lo, hi);
  const minN = Math.min(...sel.map((r) => r.length));
  if (minN < 1) return null;
  const med = (i) => {
    const v = sel.map((r) => r[i]).sort((p, q) => p - q);
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
  };
  return {
    F1: med(0),
    F2: minN > 1 ? med(1) : null,
    F3: minN > 2 ? med(2) : null,
    nFormants: minN,
  };
}

/* ---------------------------------------------------------------- FFT / CPP */

function fft(re, im) {
  const n = re.length;
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j |= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

export function cppTrack(x, fs = SR, winS = 0.03, hopS = 0.01, qLoHz = 400, qHiHz = 60) {
  const W = Math.round(winS * fs);
  const H = Math.max(1, Math.round(hopS * fs));
  const qmin = Math.max(2, Math.floor(fs / qLoHz));
  const qmax = Math.floor(fs / qHiHz);
  const nfft = 512;
  const out = [];
  for (let s = 0; s < x.length - W; s += H) {
    let rms = 0;
    for (let i = 0; i < W; i++) rms += x[s + i] * x[s + i];
    rms = Math.sqrt(rms / W);
    if (rms < 1e-4) { out.push(NaN); continue; }

    const re = new Float64Array(nfft), im = new Float64Array(nfft);
    for (let i = 0; i < W; i++) re[i] = x[s + i] * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (W - 1)));
    fft(re, im);
    const logMag = new Float64Array(nfft);
    for (let i = 0; i < nfft; i++) logMag[i] = Math.log(Math.max(Math.hypot(re[i], im[i]), 1e-12));
    const zeroIm = new Float64Array(nfft);
    fft(logMag, zeroIm);
    const ceps = new Float64Array(nfft);
    for (let i = 0; i < nfft; i++) ceps[i] = logMag[i] / nfft;

    const hi = Math.min(qmax, nfft / 2);
    if (hi - qmin < 4) { out.push(NaN); continue; }
    const cnt = hi - qmin;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = qmin; i < hi; i++) { sx += i; sy += ceps[i]; sxx += i * i; sxy += i * ceps[i]; }
    const denom = cnt * sxx - sx * sx;
    const slope = Math.abs(denom) < 1e-12 ? 0 : (cnt * sxy - sx * sy) / denom;
    const intercept = (sy - slope * sx) / cnt;
    let best = -Infinity;
    for (let i = qmin; i < hi; i++) {
      const v = ceps[i] - (slope * i + intercept);
      if (v > best) best = v;
    }
    out.push((best * 20) / Math.LN10);
  }
  return new Float32Array(out);
}

export function cppMedian(cpp) {
  const v = Array.from(cpp).filter((t) => !Number.isNaN(t)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/* ---------------------------------------------------------------- 质量闸门 */

export function qualityGate(x, fs = SR) {
  const dur = x.length / fs;
  let peak = 0, clipped = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > peak) peak = a;
    if (a > 0.99) clipped++;
  }
  const reasons = [];
  if (dur < 2.0) reasons.push('时长不足');
  if (clipped > x.length * 1e-3) reasons.push('削波');
  if (peak < 0.02) reasons.push('音量过低');

  let snr = null;
  const rms = frameRms(x, fs);
  if (rms.length > 20) {
    const sorted = Array.from(rms).sort((a, b) => a - b);
    const noise = sorted[Math.floor(sorted.length * 0.1)] || 1e-9;
    const speech = sorted[Math.floor(sorted.length * 0.9)] || 0;
    if (noise > 1e-9 && speech > noise * 1.5) {
      snr = 20 * Math.log10(speech / noise);
      if (snr < 12) reasons.push(`信噪比偏低（${snr.toFixed(1)} dB）`);
    } else if (speech <= noise * 1.5) {
      reasons.push('没有明显发声');
    }
  }
  return { ok: reasons.length === 0, reasons, durationS: dur, peak, snrDb: snr };
}

/* ---------------------------------------------------------------- 声调 */

const TONE_NAMES = { 1: '阴平', 2: '阳平', 3: '上声', 4: '去声' };
const TEMPLATES = {
  1: [0, 0, 0, 0, 0],
  2: [-1, -0.5, 0, 0.5, 1],
  3: [0, -1.2, -1.6, -0.9, 0.6],
  4: [1.5, 0.6, -0.3, -1.3, -2],
};

function sampleContour(f0, points = 5) {
  const valid = [];
  for (let i = 0; i < f0.length; i++) if (!Number.isNaN(f0[i])) valid.push(i);
  if (valid.length < 3) return null;
  const x = new Float64Array(f0.length);
  for (let i = 0; i < f0.length; i++) if (!Number.isNaN(f0[i])) x[i] = f0[i];
  let last = valid[0];
  for (let i = 0; i < f0.length; i++) {
    if (Number.isNaN(f0[i])) {
      const next = valid.find((v) => v > i);
      if (next === undefined) x[i] = x[last];
      else {
        const t = (i - last) / (next - last);
        x[i] = x[last] * (1 - t) + x[next] * t;
      }
    } else last = i;
  }
  const out = new Float64Array(points);
  for (let p = 0; p < points; p++) {
    const lo = Math.floor((x.length * p) / points);
    const hi = Math.max(lo + 1, Math.floor((x.length * (p + 1)) / points));
    let s = 0, n = 0;
    for (let i = lo; i < Math.min(hi, x.length); i++) { s += x[i]; n++; }
    out[p] = n ? s / n : 0;
  }
  return out;
}

export function toneMatch(f0, expected, refHz) {
  const tpl = TEMPLATES[expected];
  const name = TONE_NAMES[expected];
  const c = sampleContour(f0);
  if (!c) return { tone: expected, name, ok: false, reason: '有效发声不足' };

  const st = Array.from(c).map((v) => 12 * Math.log2(Math.max(v, 1e-6) / refHz));
  const mean = st.reduce((a, b) => a + b, 0) / st.length;
  const centered = st.map((v) => v - mean);

  if (expected === 1) {
    const sd = Math.sqrt(centered.reduce((a, v) => a + v * v, 0) / centered.length);
    return {
      tone: 1, name, ok: true, score: Math.max(0, Math.min(1, 1 - sd / 2)),
      value: sd, detail: `轮廓标准差 ${sd.toFixed(2)} 半音`,
    };
  }
  const tm = tpl.reduce((a, b) => a + b, 0) / tpl.length;
  const tc = tpl.map((v) => v - tm);
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < centered.length; i++) {
    num += centered[i] * tc[i];
    da += centered[i] * centered[i];
    db += tc[i] * tc[i];
  }
  const denom = Math.sqrt(da * db);
  if (denom < 1e-9) return { tone: expected, name, ok: false, reason: '轮廓无变化' };
  const r = num / denom;
  return {
    tone: expected, name, ok: true, score: Math.max(0, Math.min(1, (r + 1) / 2)),
    value: r, detail: `与${name}模板相关系数 r=${r.toFixed(2)}`,
  };
}

/* ---------------------------------------------------------------- 报告 */

export const F0_MEAN = 274.0;
export const F0_SD = 21.0;

/* 人群参考区间（文献/常用范围，非诊断标准） */
export const F0_FEMALE_BAND = [180, 255];   // 成人女声说话范围 Hz，下界取女性化感知阈值
export const VTL_FEMALE_BAND = [13.0, 16.0]; // 成人女声声道长度 cm（校准后）
export const VTL_MALE_BAND = [16.5, 19.5];
export const CPP_REF_SAMPLE = 1.5;           // 同工具参考女声样本的 CPP（相对基准）
export const RATE_BAND = [4.0, 7.5];         // 普通话日常语速 音节/秒

/* 方向相关参照：mtf = 女性化，ftm = 男性化
   注意口径：mean/sd 来自「持续元音（阴平单元音）」研究，只用于百分位换算；
   band 是「日常说话」的常见范围。两者口径不同，不可混用。
   当前界面只展示 band，不展示百分位。

   ftm.band 依据：Cao & Lei (2017), J Forensic Sci Med 3(4):217-222。
   100 名普通话青年男性（均值 24.1 岁），朗读 F0 均值 128.4 Hz / 自由说话 122.4 Hz，
   77% 的说话人中位数落在 100–140 Hz。故取 100–150、中心 125、半宽 25。
   mtf.band 下界取女性化感知阈值 180 Hz（Kim 2020），上界 255 仍为通用范围。
   尚无同等级别的普通话女声说话统计可引。 */
export const F0_REF = {
  mtf: { mean: 274.0, sd: 21.0, label: '女声', band: [180, 255], center: 217.5, half: 37.5 },
  ftm: { mean: 162.0, sd: 21.0, label: '男声', band: [100, 150], center: 125, half: 25 },
};

export const VTL_REF = {
  mtf: { band: [13.0, 16.0], center: 14.5, half: 1.5, label: '女声' },
  ftm: { band: [16.5, 19.5], center: 18.0, half: 1.5, label: '男声' },
};

/* 女性化感知阈值：F0 低于 180 Hz 时，被听成女性的比例明显下降。
   来源：Kim HT. Vocal Feminization for Transgender Women: Current Strategies
   and Patient Perspectives. Int J Gen Med. 2020;13:43–52. doi:10.2147/IJGM.S205102
   （该综述引用 Gorham-Rowan & Morris 2000）。
   注意：这是「感知阈值」，不是女声分布的下界，两者含义不同。 */
export const F0_FEMININE_THRESHOLD = 180;

function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

export function f0Percentile(hz, direction = 'mtf') {
  const ref = F0_REF[direction] || F0_REF.mtf;
  return 0.5 * (1 + erf((hz - ref.mean) / ref.sd / Math.SQRT2)) * 100;
}

const FORMANT_REF = {
  i: { F1: [311, 28], F2: [2871, 172] },
  a: { F1: [952, 124], F2: [1371, 137] },
  u: { F1: [354, 46], F2: [762, 91] },
};

function interval(vowel, which, level = 0.9) {
  const [m, sd] = FORMANT_REF[vowel][which];
  const z = level === 0.9 ? 1.6449 : 1.96;
  return [m - z * sd, m + z * sd];
}

export function buildReport({ f0Median, f0RangeSt, formants, cppMedian, tones }) {
  const sections = [];
  const priority = [];

  if (f0Median != null) {
    const pct = f0Percentile(f0Median);
    const items = [{
      label: '阴平 F0 中位数', value: `${f0Median.toFixed(0)} Hz`, kind: 'percentile',
      text: `位于女声参照分布的第 ${pct.toFixed(0)} 百分位`,
    }];
    if (f0RangeSt != null) {
      items.push({
        label: 'F0 半音范围', value: `${f0RangeSt.toFixed(1)} 半音`, kind: 'self_only',
        text: '无人群参照，仅与自己的历史比较',
      });
    }
    sections.push({ title: '音高', items });
    const dev = Math.abs((f0Median - F0_MEAN) / F0_SD);
    if (dev > 0.5) priority.push(['音高（远离参照分布中心）', dev]);
  }

  const items = [];
  const i = formants.i;
  if (i && i.F2) {
    const [lo, hi] = interval('i', 'F2');
    const inside = i.F2 >= lo && i.F2 <= hi;
    items.push({
      label: '/i/ 的 F2', value: `${i.F2.toFixed(0)} Hz`, kind: 'interval',
      text: `参考区间 ${lo.toFixed(0)}–${hi.toFixed(0)} Hz（${inside ? '区间内' : '区间外'}）`,
    });
    if (!inside) priority.push(['共振（/i/ 的 F2）', Math.abs((i.F2 - 2871) / 172)]);
  }
  const a = formants.a;
  if (a && a.F1 != null && a.F2 != null && i && i.F1 != null && i.F2 != null) {
    items.push({
      label: '元音空间质心（/a/+/i/）',
      value: `F1 ${((a.F1 + i.F1) / 2).toFixed(0)} / F2 ${((a.F2 + i.F2) / 2).toFixed(0)} Hz`,
      kind: 'self_only', text: '弱参照，主要看自身随时间的变化',
    });
  }
  if (items.length) sections.push({ title: '共振', items });

  if (cppMedian != null) {
    sections.push({
      title: '音质',
      items: [{
        label: 'CPP', value: `${cppMedian.toFixed(1)} dB`, kind: 'self_only',
        text: '无人群参照（软件与设备差异大于性别差异），仅与同设备历史比较',
      }],
    });
  }

  const okTones = tones.filter((t) => t.ok);
  if (okTones.length) {
    sections.push({
      title: '自然性（声调轮廓）',
      items: okTones.map((t, idx) => ({
        label: `${t.name} #${idx + 1}`, value: t.score.toFixed(2), kind: 'absolute',
        text: t.detail + (t.score >= 0.7 ? '（吻合）' : '（偏离模板）'),
      })),
    });
    const worst = Math.min(...okTones.map((t) => t.score));
    if (worst < 0.7) priority.push(['声调轮廓（有音节偏离模板）', (1 - worst) * 3]);
  }

  priority.sort((p, q) => q[1] - p[1]);
  return {
    sections,
    priority: priority.slice(0, 2).map((p) => p[0]),
    disclaimer: '本报告表示与参考人群的统计距离，不代表他人对你的性别判断。所有数值不构成医疗建议。',
  };
}

/* ---------------------------------------------------------------- 任意语句 */

function median(arr) {
  if (!arr.length) return null;
  const v = arr.slice().sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

export function frameRms(x, fs = SR, winS = 0.025, hopS = 0.01) {
  const W = Math.round(winS * fs);
  const H = Math.max(1, Math.round(hopS * fs));
  const n = Math.max(0, Math.floor((x.length - W) / H) + 1);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < W; j++) { const v = x[i * H + j]; s += v * v; }
    out[i] = Math.sqrt(s / W);
  }
  return out;
}

/**
 * 在整句话里取「发声帧」的共振峰中位数。
 * 元音不固定，所以不给人群区间，只用于和自己比。
 */
export function speechFormants(x, f0, fs = SR) {
  const W = Math.round(0.04 * fs);
  const H = Math.max(1, Math.round(0.01 * fs));
  const F1 = [], F2 = [], F3 = [];
  const n = Math.min(f0.length, Math.floor((x.length - W) / H) + 1);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(f0[i])) continue;
    const s = i * H;
    const p = lpcPeaks(x.subarray(s, s + W), fs);
    if (p.length >= 2) { F1.push(p[0]); F2.push(p[1]); if (p[2]) F3.push(p[2]); }
  }
  return {
    F1: median(F1), F2: median(F2), F3: median(F3),
    nFrames: F1.length,
    spread: F2.length > 1 ? Math.max(...F2) - Math.min(...F2) : null,
  };
}

export function speechVTL(x, f0, fs = SR) {
  const W = Math.round(0.04 * fs);
  const H = Math.max(1, Math.round(0.01 * fs));
  const diffs = [];
  const n = Math.min(f0.length, Math.floor((x.length - W) / H) + 1);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(f0[i])) continue;
    const s = i * H;
    const p = lpcPeaks(x.subarray(s, s + W), fs);
    if (p.length < 2) continue;
    for (let j = 1; j < p.length; j++) {
      const d = p[j] - p[j - 1];
      if (d > 300 && d < 1800) diffs.push(d);
    }
  }
  if (diffs.length < 20) return null;
  const spacing = median(diffs);
  return {
    vtlCm: (34300 / (2 * spacing)) * 0.83,  // 校准系数：均匀管公式在高频段偏高
    spacingHz: spacing,
    n: diffs.length,
  };
}

/** 时长、有效发声占比、句中停顿次数、音节数/语速 */
export function speechRhythm(x, fs = SR) {
  const rms = frameRms(x, fs);
  if (!rms.length) return null;
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const noise = sorted[Math.floor(sorted.length * 0.1)] || 1e-9;
  const peak = sorted[sorted.length - 1] || 0;
  const th = Math.max(noise * 2.5, peak * 0.08, 1e-4);

  let first = -1, last = -1, activeCount = 0;
  for (let i = 0; i < rms.length; i++) {
    if (rms[i] > th) { if (first < 0) first = i; last = i; activeCount++; }
  }
  if (first < 0) return { durationS: 0, activeS: 0, activeRatio: 0, pauses: 0, pausesPerMin: 0, syllables: 0, rate: 0, noiseRms: noise, peakRms: peak };

  let pauses = 0, silentRun = 0;
  for (let i = first; i <= last; i++) {
    if (rms[i] <= th) {
      silentRun++;
    } else {
      if (silentRun >= 25) pauses++;   // ≥0.25 s 算一次停顿
      silentRun = 0;
    }
  }
  const frames = last - first + 1;
  const activeS = activeCount * 0.01;

  // 平滑后找能量峰，估音节数（每 120ms 最多一个）
  const sm = new Float32Array(rms.length);
  for (let i = 0; i < rms.length; i++) {
    let s = 0, n = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(rms.length - 1, i + 2); j++) { s += rms[j]; n++; }
    sm[i] = s / n;
  }
  const peaks = [];
  for (let i = first + 1; i < last; i++) {
    if (sm[i] <= th) continue;
    if (sm[i] >= sm[i - 1] && sm[i] > sm[i + 1]) {
      if (!peaks.length || i - peaks[peaks.length - 1] >= 12) peaks.push(i);
      else if (sm[i] > sm[peaks[peaks.length - 1]]) peaks[peaks.length - 1] = i;
    }
  }
  const syllables = peaks.length;
  const rate = activeS > 0 ? syllables / activeS : 0;

  return {
    durationS: frames * 0.01,
    activeS,
    activeRatio: activeCount / frames,
    pauses,
    pausesPerMin: frames > 0 ? pauses / (frames * 0.01 / 60) : 0,
    syllables,
    rate,
    noiseRms: noise,
    peakRms: peak,
  };
}

function makeViz(value, center, half, negWord, posWord) {
  const p = (value - center) / half;
  return {
    p: Math.max(-2, Math.min(2, p)),
    state: Math.abs(p) <= 1 ? 'in' : (Math.abs(p) <= 2 ? 'out' : 'far'),
    negWord, posWord,
    dev: Math.abs(p),
  };
}

export function buildSpeechReport({ f0Median, f0RangeSt, formants, cppMedian, rhythm, vtl, lowConf, durationS, voicedS, direction = 'mtf' }) {
  const sections = [];
  const priority = [];
  const notes = [];
  const dir = direction === 'ftm' ? 'ftm' : 'mtf';
  const f0Ref = F0_REF[dir];
  const vtlRef = VTL_REF[dir];
  const [fLo, fHi] = f0Ref.band;

  if (f0Median != null) {
    const inBand = f0Median >= fLo && f0Median <= fHi;
    const belowThreshold = dir === 'mtf' && f0Median < F0_FEMININE_THRESHOLD;
    const items = [{
      label: '说话 F0 中位数', value: `${f0Median.toFixed(0)} Hz`, kind: 'interval',
      viz: makeViz(f0Median, f0Ref.center, f0Ref.half, '偏低', '偏高'),
      text: `${f0Ref.label}说话参考 ${fLo}–${fHi} Hz（${inBand ? '区间内' : '区间外'}）`
        + (dir === 'mtf' ? `；女性化感知阈值 ${F0_FEMININE_THRESHOLD} Hz（Kim 2020）` : ''),
    }];
    if (f0RangeSt != null) {
      items.push({
        label: 'F0 半音范围（P10–P90）', value: `${f0RangeSt.toFixed(1)} 半音`, kind: 'self_only',
        text: '一整句话里的音高起伏，仅与自己的历史比较',
      });
    }
    sections.push({ title: '音高', items });
    notes.push(`音高 ${f0Median.toFixed(0)} Hz，${inBand ? '在' : '不在'}${f0Ref.label}常见范围内`
      + (belowThreshold ? `，且低于女性化感知阈值 ${F0_FEMININE_THRESHOLD} Hz` : ''));
    if (belowThreshold) {
      priority.push([`音高（低于女性化感知阈值 ${F0_FEMININE_THRESHOLD} Hz）`, 3]);
    } else if (!inBand) {
      priority.push(['音高（' + (f0Median < fLo ? '偏低' : '偏高') + '）', 2]);
    }
  }

  if (vtl || (formants && formants.F1 != null)) {
    const items = [];
    const [vLo, vHi] = vtlRef.band;
    if (vtl) {
      const inBand = vtl.vtlCm >= vLo && vtl.vtlCm <= vHi;
      const other = vtlRef === VTL_REF.mtf ? VTL_REF.ftm : VTL_REF.mtf;
      items.push({
        label: '声道长度（VTL 估算）', value: `${vtl.vtlCm.toFixed(1)} cm`, kind: 'interval',
        viz: makeViz(vtl.vtlCm, vtlRef.center, vtlRef.half, '偏短', '偏长'),
        text: `${vtlRef.label}参考 ${vLo}–${vHi} cm，${other.label} ${other.band[0]}–${other.band[1]} cm（${inBand ? '区间内' : '区间外'}）；由 ${vtl.n} 个共振峰间距估算，误差约 ±1.5 cm`,
      });
      notes.push(`声道长度 ${vtl.vtlCm.toFixed(1)} cm，${inBand ? '在' : '超出'}${vtlRef.label}参考范围`);
      if (!inBand) priority.push(['共振（VTL ' + (vtl.vtlCm > vHi ? '偏长' : '偏短') + '）', 3]);
    }
    if (formants && formants.F1 != null) {
      items.push({
        label: 'F1 中位数（发声帧）', value: `${formants.F1.toFixed(0)} Hz`, kind: 'self_only',
        text: `取自 ${formants.nFrames} 个有声帧；整句话元音不固定，只看自身变化`,
      });
      if (formants.F2 != null) {
        items.push({
          label: 'F2 中位数（发声帧）', value: `${formants.F2.toFixed(0)} Hz`, kind: 'self_only',
          text: '反映口腔前部的共鸣位置，仅与自己的历史比较',
        });
      }
    }
    if (items.length) sections.push({ title: '共振', items });
  }

  // 音高与共振是否同步——对 FTM 尤其关键，因为睾酮基本不改变声道长度
  if (f0Median != null && vtl && vtl.vtlCm) {
    const f0In = f0Median >= fLo && f0Median <= fHi;
    const vIn = vtl.vtlCm >= vtlRef.band[0] && vtl.vtlCm <= vtlRef.band[1];
    if (f0In !== vIn) {
      const text = f0In
        ? `音高已进入${f0Ref.label}参考范围，但声道长度估算 ${vtl.vtlCm.toFixed(1)} cm 还没有跟上。` +
          (dir === 'ftm'
            ? '睾酮会让声带变厚、音高下降，但基本不改变声道长度——所以"音低但共鸣还是偏小"是常见状态，共振需要单独练。'
            : '音高到位不等于共振到位，共鸣位置需要单独练。')
        : `声道长度估算 ${vtl.vtlCm.toFixed(1)} cm 已在${vtlRef.label}参考范围，但音高 ${f0Median.toFixed(0)} Hz 还偏${dir === 'ftm' ? '高' : '低'}。`;
      sections.push({
        title: '音高与共振是否同步',
        items: [{ label: '一致性', value: '不同步', kind: 'interval', text }],
      });
      notes.push('音高与共振不同步');
      priority.push(['共振（与音高不同步）', 3]);
    }
  }

  if (cppMedian != null) {
    const diff = cppMedian - CPP_REF_SAMPLE;
    sections.push({
      title: '音质',
      items: [{
        label: 'CPP', value: `${cppMedian.toFixed(1)} dB`, kind: 'self_only',
        viz: makeViz(cppMedian, CPP_REF_SAMPLE, 1.5, '偏低', '偏高'),
        text: `同工具参考样本 ${CPP_REF_SAMPLE} dB；与参考差值 ${diff >= 0 ? '+' : ''}${diff.toFixed(1)} dB（设备相关，只做相对比较）`,
      }],
    });
    notes.push(`CPP ${cppMedian.toFixed(1)} dB，相对参考 ${diff >= 0 ? '+' : ''}${diff.toFixed(1)} dB`);
  }

  if (rhythm && rhythm.durationS > 0) {
    const rate = rhythm.rate || 0;
    const inBand = rate >= RATE_BAND[0] && rate <= RATE_BAND[1];
    sections.push({
      title: '节奏',
      items: [
        {
          label: '语速（估算）', value: `${rate.toFixed(1)} 音节/秒`, kind: 'interval',
          viz: makeViz(rate, 5.75, 1.75, '偏慢', '偏快'),
          text: `普通话日常语速参考 ${RATE_BAND[0]}–${RATE_BAND[1]} 音节/秒（${inBand ? '区间内' : '区间外'}）；本句 ${rhythm.syllables} 个音节 / ${rhythm.activeS.toFixed(1)} 秒`,
        },
        {
          label: '句中停顿', value: `${rhythm.pauses} 次 · ${(rhythm.pausesPerMin || 0).toFixed(1)} 次/分钟`, kind: 'self_only',
          text: '≥0.25 秒的静音段；按分钟归一，说得久也不会天然变多',
        },
        {
          label: '有效发声', value: `${rhythm.activeS.toFixed(1)} 秒`, kind: 'self_only',
          text: `这句里真正出声的部分，发声占比 ${(rhythm.activeRatio * 100).toFixed(0)}%`,
        },
      ],
    });
    notes.push(`语速 ${rate.toFixed(1)} 音节/秒，${inBand ? '在' : '不在'}日常范围内`);
    if (!inBand) priority.push(['语速（' + (rate < RATE_BAND[0] ? '偏慢' : '偏快') + '）', 1]);
  }

  if (!sections.length) {
    sections.push({
      title: '没有测到有效声音',
      items: [{
        label: '结果', value: '—', kind: 'self_only',
        text: '这句话里没有检测到稳定的有声段。换个安静的地方，正常音量再说一次。',
      }],
    });
  }

  priority.sort((p, q) => q[1] - p[1]);
  const top = priority.slice(0, 3);
  const durationText = [
    durationS != null ? `本次 ${durationS.toFixed(1)} 秒` : '',
    voicedS != null ? `有效发声 ${voicedS.toFixed(1)} 秒` : '',
  ].filter(Boolean).join('，');
  const conclusion = {
    headline: lowConf
      ? '有效发声不足 3 秒 · 结论仅供参考'
      : (sections.length && sections[0].title !== '没有测到有效声音'
        ? (top.length ? `这次有 ${top.length} 项偏离参考范围` : '四项都在参考范围内')
        : '没有可用结论'),
    text: (notes.length ? notes.join('；') + '。' : '这句话里没有测到稳定的有声段。') + (durationText ? durationText + '。' : ''),
    points: top.map((p) => p[0]),
    lowConf: !!lowConf,
  };

  return {
    sections,
    conclusion,
    priority: top.slice(0, 2).map((p) => p[0]),
    disclaimer: `参考区间来自公开的成人${f0Ref.label}与嗓音研究，是人群统计范围，不是诊断标准。设备、语速、句子内容都会影响数值；VTL 为估算值。`,
  };
}
