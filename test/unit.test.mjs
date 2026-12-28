// dsh-bilibili 单元测试（零依赖，不联网）：纯函数覆盖
// 运行：npm test（即 node --test；Node 24 下不要写成 node --test test/，目录会被当成模块路径）
// 网络相关（真实提取/ASR/ffmpeg）不在此套件内，保留为手动验证。

import { test } from "node:test";
import assert from "node:assert/strict";
import { selectKeyframeTimestamps, formatTime } from "../lib/keyframes.js";
import { parseSubtitleBody, nearestSubtitleText, guessStreamExt, parseWhisperTime, parseWhisperJson, resolveWhisperModel, parseSherpaText, resolveVisionModel, buildVisionRequest, parseChatCompletion, DEFAULT_VISION_PROMPT, resolveVisionBaseUrl, resolveVisionPrompt, parseCitationHint, VISION_PROMPT_SHORT, pickNearestPeak, parseBlurMetadata, normalizeRequestedTimestamps, collectStreamUrls } from "../lib/extractor.js";
import { formatExtraction, capTranscriptSmart, pickDanmakuPeaks, formatEnvironment, renderEnvReport, renderTranscript } from "../lib/format.js";
import { srtTime, clockTime, toSrt, toTimestampedText, toTranscriptMarkdown, writeTranscriptFiles } from "../lib/transcript-export.js";
import { summarizeChecks, ASR_PROVIDERS } from "../lib/envcheck.js";
import { resolveSectionOrder, LEGACY_SECTION_ORDER } from "../lib/prompt.js";
import { planGuidance, SKILL_NAME, SKILL_DESCRIPTION, GUIDANCE_MODES } from "../lib/guidance.js";

const SUBTITLE_SEGS = [
  { start: 0, end: 5, text: "大家好今天聊聊" },
  { start: 30, end: 35, text: "如图所示的界面" },
];

const SCENE_PEAKS = [
  { time: 12, reason: "scene change", text: "" },
  { time: 33, reason: "scene change", text: "" },
  { time: 60, reason: "scene change", text: "" },
];

test("自动选帧：场景峰保留 + 排序 + 封顶", () => {
  const plan = selectKeyframeTimestamps(SUBTITLE_SEGS, 120, 5, SCENE_PEAKS);
  assert.equal(plan.length, 5, "capped at maxFrames");
  assert.ok(plan.some((p) => p.reason === "scene change"), "scene peaks kept");
  for (let i = 1; i < plan.length; i++) {
    assert.ok(plan[i].time > plan[i - 1].time, "sorted ascending");
  }
});

test("自动选帧：均匀补齐", () => {
  const plan = selectKeyframeTimestamps(SUBTITLE_SEGS, 120, 5, SCENE_PEAKS);
  assert.ok(plan.some((p) => p.reason.includes("even")), "backfill present");
});

test("自动选帧：不做关键词猜测（语义判断交给主 Agent）", () => {
  const plan = selectKeyframeTimestamps(
    [{ start: 0, end: 5, text: "如图所示的界面展示对比数据，看这里，就是它" }],
    60, 3, [],
  );
  assert.ok(!plan.some((p) => p.reason.includes("subtitle")), "no keyword-based picks");
  assert.ok(plan.every((p) => p.reason === "even interval"), "only even backfill without scene signal");
});

test("无字幕：场景峰优先 + 均匀补齐", () => {
  const plan = selectKeyframeTimestamps([], 100, 3, SCENE_PEAKS);
  assert.equal(plan.length, 3, "capped");
  assert.ok(plan.some((p) => p.reason === "scene change"), "peaks kept");
});

test("全空输入不崩溃", () => {
  assert.deepEqual(selectKeyframeTimestamps([], 0, 6), []);
  assert.deepEqual(selectKeyframeTimestamps(undefined, 10, 3), []);
});

test("formatTime", () => {
  assert.equal(formatTime(75), "1:15");
  assert.equal(formatTime(0), "0:00");
  assert.equal(formatTime(3661), "61:01");
});

test("parseSubtitleBody：跳空段 + 拼文", () => {
  const parsed = parseSubtitleBody({
    body: [
      { from: 0, to: 4, content: "第一句" },
      { from: 5, to: 9, content: "   " },
      { from: 10, to: 14, content: "第二句" },
    ],
  });
  assert.equal(parsed.segments.length, 2, "blank skipped");
  assert.equal(parsed.text, "第一句\n第二句");
  assert.deepEqual(parsed.segments[1], { start: 10, end: 14, text: "第二句" });
});

test("nearestSubtitleText：±2s 窗口", () => {
  assert.equal(nearestSubtitleText(32, SUBTITLE_SEGS), "如图所示的界面");
  assert.equal(nearestSubtitleText(70, SUBTITLE_SEGS), "", "far away -> empty");
  assert.equal(nearestSubtitleText(32, undefined), "", "no segments -> empty");
});

test("collectStreamUrls：主地址在前、备用镜像在后、去重", () => {
  const data = {
    code: 0,
    data: {
      dash: {
        video: [
          { id: 80, baseUrl: "https://cdn-hi/80.m4s", backupUrl: ["https://b1/80.m4s"] },
          { id: 32, base_url: "https://cdn/32.m4s", backup_url: ["https://b1/32.m4s", "https://cdn/32.m4s"] },
        ],
      },
    },
  };
  assert.deepEqual(collectStreamUrls(data, 32), ["https://cdn/32.m4s", "https://b1/32.m4s"], "按 qn 取对应那一路 + 备用镜像去重");
  assert.deepEqual(collectStreamUrls(data, 64), ["https://cdn-hi/80.m4s", "https://b1/80.m4s"], "qn 缺失退回最高一路");
  assert.deepEqual(collectStreamUrls({ code: -404, data: null }, 32), [], "无 dash 返回空数组");
});

test("collectStreamUrls：durl（progressive）分支也带 backup_url", () => {
  const data = { code: 0, data: { durl: [{ url: "https://p/1.flv", backup_url: ["https://p/1b.flv"] }] } };
  assert.deepEqual(collectStreamUrls(data, 32), ["https://p/1.flv", "https://p/1b.flv"]);
});

test("guessStreamExt", () => {
  assert.equal(guessStreamExt("https://x.com/a.m3u8?token=1"), ".m3u8");
  assert.equal(guessStreamExt("https://x.com/a.mp4"), ".mp4");
  assert.equal(guessStreamExt("https://x.com/a.m4s"), ".mp4");
  assert.equal(guessStreamExt("https://x.com/a.flv"), ".flv");
  assert.equal(guessStreamExt("https://x.com/unknown"), ".flv", "default flv");
});

test("formatExtraction：失败分支", () => {
  const text = formatExtraction({ success: false, error: "cannot parse" });
  assert.ok(text.includes("cannot parse"));
});

test("formatExtraction：成功摘要关键元素", () => {
  const value = {
    success: true, bvid: "BVTEST", elapsed_seconds: 1.2,
    metadata: { title: "测试视频", uploader: { name: "up" }, duration: 60, category: "科技", pages: 1, description: "-", stats: {} },
    transcript: { source: "subtitle", language: "zh", text: "你好", segments: [], total_segments: 1, note: "" },
    comments: { total: 0, fetched: 0, comments: [], note: "" },
    danmaku: { total: 0, top_messages: [], samples: [], note: "" },
    frames: { enabled: true, strategy: "requested timestamps", mode: "local", note: "cache", frames: [{ time: 12, reason: "requested timestamp", subtitle_text: "如图", has_image: true, path: "C:/t.jpg", error: null }], error: null },
  };
  const text = formatExtraction(value);
  assert.ok(text.includes("测试视频"), "title");
  assert.ok(text.includes("BVTEST"), "bvid");
  assert.ok(text.includes("read_image"), "read_image hint");
  assert.ok(text.includes("capture mode: local"), "mode line");
  assert.ok(text.includes("C:/t.jpg"), "frame path");
});

test("parseWhisperTime：MM:SS,mmm 与 HH:MM:SS,mmm", () => {
  assert.equal(parseWhisperTime("00:01:15,500"), 75.5);
  assert.equal(parseWhisperTime("01:15,500"), 75.5);
  assert.equal(parseWhisperTime("00:00:00,000"), 0);
  assert.equal(parseWhisperTime("bad"), undefined);
});

test("parseWhisperJson：offsets(毫秒) → 秒 + 跳空段", () => {
  const segs = parseWhisperJson({
    transcription: [
      { text: " 第一句 ", offsets: { from: 0, to: 520 } },
      { text: "第二句", offsets: { from: 1000, to: 2500 } },
      { text: "   ", offsets: { from: 2500, to: 2600 } },
    ],
  });
  assert.equal(segs.length, 2, "blank skipped");
  assert.deepEqual(segs[0], { start: 0, end: 0.52, text: "第一句" });
  assert.deepEqual(segs[1], { start: 1, end: 2.5, text: "第二句" });
});

test("parseWhisperJson：无 offsets 时回退解析 timestamps", () => {
  const segs = parseWhisperJson({
    transcription: [{ text: "你好", timestamps: { from: "00:00:03,000", to: "00:00:05,000" } }],
  });
  assert.deepEqual(segs, [{ start: 3, end: 5, text: "你好" }]);
});

test("resolveWhisperModel：低中高三档映射", () => {
  assert.ok(resolveWhisperModel("low", "", "").endsWith("ggml-small.bin"), "low → small");
  assert.ok(resolveWhisperModel("medium", "", "").endsWith("ggml-medium.bin"), "medium → medium");
  assert.ok(resolveWhisperModel("high", "", "").endsWith("ggml-large-v3.bin"), "high → large-v3");
  assert.ok(resolveWhisperModel("large-v3", "", "").endsWith("ggml-large-v3.bin"), "large-v3 literal");
});

test("resolveWhisperModel：目录拼接与字面路径", () => {
  assert.equal(resolveWhisperModel("medium", "D:/models", "").replace(/\\/g, "/"), "D:/models/ggml-medium.bin");
  assert.equal(resolveWhisperModel("C:/x/my.bin", "", ""), "C:/x/my.bin", "literal path kept");
  assert.equal(resolveWhisperModel("small", "", "D:/whisper/whisper-cli.exe").replace(/\\/g, "/"), "D:/whisper/models/ggml-small.bin");
  assert.equal(resolveWhisperModel("", "", ""), undefined, "empty → undefined");
});

test("parseSherpaText：带时间戳行（--> / - / 方括号）", () => {
  const segs = parseSherpaText([
    "00:00:00.000 --> 00:00:02.400: 第一句",
    "00:00:02.400 - 00:00:05.000  第二句",
    "[00:00:05.000 --> 00:00:07.000] 第三句",
  ].join("\n"));
  assert.equal(segs.length, 3);
  assert.deepEqual(segs[0], { start: 0, end: 2.4, text: "第一句" });
  assert.deepEqual(segs[1], { start: 2.4, end: 5, text: "第二句" });
  assert.deepEqual(segs[2], { start: 5, end: 7, text: "第三句" });
});

test("parseSherpaText：无时间戳回退为单段", () => {
  assert.deepEqual(parseSherpaText("你好 世界"), [{ start: 0, end: 0, text: "你好 世界" }]);
  assert.deepEqual(parseSherpaText(""), []);
});

test("resolveVisionModel：低中高三档映射与显式名透传", () => {
  assert.equal(resolveVisionModel("low"), "qwen3-vl:2b");
  assert.equal(resolveVisionModel("medium"), "qwen3-vl:4b");
  assert.equal(resolveVisionModel("high"), "qwen3-vl:8b");
  assert.equal(resolveVisionModel("large"), "qwen3-vl:8b", "large alias -> 8b");
  assert.equal(resolveVisionModel("qwen3-vl:4b"), "qwen3-vl:4b", "explicit 4b tag kept");
  assert.equal(resolveVisionModel("minicpm-v"), "minicpm-v", "explicit name kept");
  assert.equal(resolveVisionModel("gpt-4o-mini"), "gpt-4o-mini", "cloud id kept");
  assert.equal(resolveVisionModel(""), undefined, "empty -> undefined");
});

test("buildVisionRequest：base64 data URL + model/prompt + apiKey header", () => {
  const bytes = Buffer.from("fakejpeg");
  const req = buildVisionRequest(bytes, { model: "medium", prompt: "", apiKey: "" });
  assert.equal(req.body.model, "qwen3-vl:4b", "tier resolved (medium -> 4b)");
  assert.ok(req.body.messages[0].content[1].image_url.url.startsWith("data:image/jpeg;base64,"), "data url");
  assert.equal(req.body.messages[0].content[1].image_url.url, "data:image/jpeg;base64," + bytes.toString("base64"), "base64 correct");
  assert.equal(req.body.messages[0].content[0].text, DEFAULT_VISION_PROMPT, "default prompt used");
  assert.equal(req.headers.Authorization, undefined, "no key -> no auth header");

  const withKey = buildVisionRequest(bytes, { model: "gpt-4o-mini", prompt: "看图", apiKey: "sk-test" });
  assert.equal(withKey.body.model, "gpt-4o-mini", "explicit model kept");
  assert.equal(withKey.body.messages[0].content[0].text, "看图", "custom prompt used");
  assert.equal(withKey.headers.Authorization, "Bearer sk-test", "auth header present");
});

test("parseChatCompletion：OpenAI 格式解析与容错", () => {
  assert.equal(parseChatCompletion({ choices: [{ message: { content: " 画面描述 " } }] }), "画面描述");
  assert.equal(parseChatCompletion({ choices: [] }), "", "no choices -> empty");
  assert.equal(parseChatCompletion({}), "", "empty json -> empty");
  assert.equal(parseChatCompletion(null), "", "null -> empty");
});

test("resolveVisionBaseUrl：provider 默认地址与显式地址", () => {
  assert.equal(resolveVisionBaseUrl("ollama", ""), "http://localhost:11434/v1", "ollama default");
  assert.equal(resolveVisionBaseUrl("llama-cpp", ""), "http://localhost:8080/v1", "llama-cpp default");
  assert.equal(resolveVisionBaseUrl("openai-compatible", ""), "", "cloud needs explicit url");
  assert.equal(resolveVisionBaseUrl("ollama", "http://10.0.0.5:9999/v1/"), "http://10.0.0.5:9999/v1", "explicit url kept, trailing slash trimmed");
});

test("pickNearestPeak：取距离中心最近的场景峰", () => {
  const peaks = [{ time: 10 }, { time: 13.2 }, { time: 16 }];
  assert.equal(pickNearestPeak(peaks, 14).time, 13.2, "nearest peak picked");
  assert.equal(pickNearestPeak([], 14), null, "empty -> null");
  assert.equal(pickNearestPeak(peaks, NaN), null, "bad center -> null");
});

test("normalizeRequestedTimestamps：输出带 requested_time 原值", () => {
  const segs = [{ start: 0, end: 5, text: "第一句" }];
  const plan = normalizeRequestedTimestamps([3.2, 40], 120, 6, segs);
  assert.equal(plan.length, 2);
  assert.equal(plan[0].time, 3.2);
  assert.equal(plan[0].requested_time, 3.2, "requested_time keeps the original value");
  assert.equal(plan[0].reason, "requested timestamp");
  assert.equal(plan[0].text, "第一句", "subtitle caption still works");
  assert.equal(normalizeRequestedTimestamps([], 120, 6, segs), null);
  assert.equal(normalizeRequestedTimestamps([999], 120, 6, segs), null, "out of range -> null");
});

test("normalizeRequestedTimestamps：只合并几乎同一时刻（0.5 秒窗口）", () => {
  const plan = normalizeRequestedTimestamps([10.0, 10.2, 10.4, 40], 120, 6, []);
  assert.equal(plan.length, 2, "near duplicates dropped");
  assert.deepEqual(plan.map((p) => p.time), [10, 40], "keeps first of each cluster, sorted ascending");
  assert.deepEqual(plan.map((p) => p.requested_time), [10, 40], "requested_time survives dedupe");

  // 同一套的「全身 + 细节」经常只差 2–3 秒：必须两张都留住
  const pair = normalizeRequestedTimestamps([55, 53, 49], 120, 6, []);
  assert.deepEqual(pair.map((p) => p.requested_time), [49, 53, 55], "2 秒间隔不再被吃掉");
});

test("parseBlurMetadata：解析模糊分并选出最清晰帧", () => {
  const text = [
    "frame:0 pts:0 pts_time:0",
    "lavfi.blur=40.5",
    "frame:1 pts:33 pts_time:0.0333125",
    "lavfi.blur=8.2",
    "frame:2 pts:66 pts_time:0.0666875",
    "lavfi.blur=12.1",
  ].join("\n");
  const entries = parseBlurMetadata(text, 100);
  assert.equal(entries.length, 3, "3 frames parsed");
  assert.deepEqual(entries[0], { time: 100, blur: 40.5 }, "time offset applied");
  const sharpest = [...entries].sort((a, b) => a.blur - b.blur)[0];
  assert.equal(sharpest.blur, 8.2, "min blur = sharpest");
  assert.equal(parseBlurMetadata("", 0).length, 0, "empty input");
});

test("capTranscriptSmart：长文稿保骨架（前部完整 + 时间索引）", () => {
  const segs = [];
  let text = "";
  for (let i = 0; i < 100; i++) {
    segs.push({ start: i * 60, end: i * 60 + 10, text: "第" + i + "段内容" });
    text += ("第" + i + "段内容").repeat(20);
  }
  const out = capTranscriptSmart(segs, text, 8000);
  assert.ok(out.length < text.length, "compressed");
  assert.ok(out.includes("全文时间索引"), "has time index");
  assert.ok(/\[0:00\]/.test(out), "index entries with timestamps");
  assert.ok(out.includes("[95:00]"), "late-section bucket head discoverable in index");
});

test("pickDanmakuPeaks：密度峰采样（片头弹幕不霸榜）", () => {
  const samples = [];
  for (let i = 0; i < 40; i++) samples.push({ time: i, text: "来了" + i });
  for (let i = 0; i < 10; i++) samples.push({ time: 300 + i, text: "高能" + i });
  const picked = pickDanmakuPeaks(samples, 60, 4, 30);
  assert.ok(picked.length <= 30, "capped");
  assert.ok(picked.some((s) => s.text.startsWith("高能")), "peak window included");
});

test("resolveVisionPrompt：优先级链与分模型选择", () => {
  assert.equal(resolveVisionPrompt("qwen3-vl:8b", "", {}), DEFAULT_VISION_PROMPT, "default family");
  assert.equal(resolveVisionPrompt("low", "", {}), VISION_PROMPT_SHORT, "low tier -> short");
  assert.equal(resolveVisionPrompt("qwen3-vl:2b", "", {}), VISION_PROMPT_SHORT, "2b model -> short");
  const mp = resolveVisionPrompt("minicpm-v:8b-2.6-q6_K", "", {});
  assert.ok(mp.includes("结论"), "minicpm family prompt used");
  const en = resolveVisionPrompt("moondream2", "", {});
  assert.ok(/citation: suitable/i.test(en), "moondream2 gets english prompt");
  // 用户覆盖优先级：显式模型名 > 档位 > 全局
  assert.equal(resolveVisionPrompt("qwen3-vl:4b", "全局覆盖", {}), "全局覆盖");
  assert.equal(resolveVisionPrompt("qwen3-vl:4b", "全局覆盖", { medium: "档位覆盖" }), "档位覆盖");
  assert.equal(resolveVisionPrompt("qwen3-vl:8b", "全局覆盖", { "qwen3-vl:8b": "精确覆盖" }), "精确覆盖");
  // 数字边界回归：32b 不得被 "2b" 子串误判为低档（不应拿到短提示词）
  assert.equal(resolveVisionPrompt("qwen3-vl:32b", "", {}), DEFAULT_VISION_PROMPT, "32b -> detailed prompt, not short");
  assert.equal(resolveVisionPrompt("medium", "", {}), DEFAULT_VISION_PROMPT, "4b medium -> detailed prompt");
});

test("resolveVisionPrompt：内容理解而非逐字转录（无 OCR 指令）", () => {
  const p8 = resolveVisionPrompt("qwen3-vl:8b", "", {});
  assert.ok(p8.includes("不要逐字转录"), "default prompt forbids transcription");
  const mp = resolveVisionPrompt("minicpm-v:8b-2.6-q6_K", "", {});
  assert.ok(mp.includes("不要逐字转录"), "minicpm prompt forbids transcription");
  const sh = resolveVisionPrompt("low", "", {});
  assert.ok(!/转录|转写/.test(sh), "short prompt has no transcription demand at all");
  const en = resolveVisionPrompt("moondream2", "", {});
  assert.ok(/do not transcribe/i.test(en), "english prompt forbids transcription");
});

test("parseCitationHint：中英标记解析与容错", () => {
  assert.equal(parseCitationHint("描述内容...\n配图建议：适合"), "suitable");
  assert.equal(parseCitationHint("描述...\n配图建议: 不适合"), "unsuitable");
  assert.equal(parseCitationHint("desc...\ncitation: suitable"), "suitable");
  assert.equal(parseCitationHint("desc...\ncitation: UNSUITABLE"), "unsuitable");
  assert.equal(parseCitationHint("没有标记"), "");
  assert.equal(parseCitationHint(""), "");
});

test("buildVisionRequest：分模型提示词进入请求体", () => {
  const bytes = Buffer.from("fakejpeg");
  const req = buildVisionRequest(bytes, { model: "moondream2", prompt: resolveVisionPrompt("moondream2", "", {}) });
  assert.ok(/citation: suitable/i.test(req.body.messages[0].content[0].text), "resolved prompt in body");
});

// —— 环境体检（envcheck / formatEnvironment / renderEnvReport）——

test("summarizeChecks：各状态计数，未知状态忽略", () => {
  const summary = summarizeChecks([
    { status: "ok" }, { status: "ok" }, { status: "warn" }, { status: "missing" },
    { status: "unreachable" }, { status: "info" }, { status: "error" }, { status: "bogus" },
  ]);
  assert.deepEqual(summary, { ok: 2, info: 1, warn: 1, missing: 1, unreachable: 1, error: 1 });
  assert.deepEqual(summarizeChecks(null), { ok: 0, info: 0, warn: 0, missing: 0, unreachable: 0, error: 0 });
});

test("formatEnvironment：只列需要行动的项目，全部通过时一行带过", () => {
  const env = {
    checked_at: "2026-01-01T00:00:00.000Z",
    summary: { ok: 1, warn: 1, missing: 1 },
    checks: [
      { id: "ffmpeg", label: "FFmpeg", status: "missing", detail: "未找到", hint: "安装指引" },
      { id: "bcut", label: "必剪 ASR", status: "warn", detail: "受限", hint: "" },
      { id: "bili-api", label: "B站主 API", status: "ok", detail: "可达", hint: "" },
      { id: "credentials", label: "登录凭证", status: "info", detail: "未登录", hint: "可扫码" },
    ],
  };
  const lines = formatEnvironment(env);
  assert.ok(lines[0].includes("2 issue(s)"), "header counts actionable issues only");
  assert.ok(lines.some((l) => l.includes("FFmpeg")), "missing listed");
  assert.ok(lines.some((l) => l.includes("必剪 ASR")), "warn listed");
  assert.ok(!lines.some((l) => l.includes("B站主 API")), "ok not listed");
  assert.ok(!lines.some((l) => l.includes("登录凭证")), "info not listed in extraction digest");

  const allOk = formatEnvironment({ checked_at: "x", checks: [{ id: "a", status: "ok" }] });
  assert.ok(allOk[0].includes("all pass"), "all-pass header");
  assert.ok(allOk[1].includes("全部通过"), "all-pass line");
  assert.deepEqual(formatEnvironment(null), [], "no env -> empty section");
});

test("renderEnvReport：doctor 面向用户输出，含处理建议与状态中文名", () => {
  const text = renderEnvReport({
    checked_at: "2026-01-01T00:00:00.000Z",
    summary: { ok: 1, missing: 1, info: 1 },
    checks: [
      { id: "ffmpeg", label: "FFmpeg", status: "missing", detail: "未找到", hint: "winget install Gyan.FFmpeg" },
      { id: "credentials", label: "登录凭证", status: "info", detail: "未登录", hint: "可扫码登录" },
      { id: "bili-api", label: "B站主 API", status: "ok", detail: "可达", hint: "" },
    ],
  });
  assert.ok(text.includes("缺失"), "status rendered in Chinese");
  assert.ok(text.includes("winget install Gyan.FFmpeg"), "hint shown");
  assert.ok(text.includes("通过 1 项"), "summary line");
  const allOk = renderEnvReport({ checked_at: "x", summary: { ok: 3 }, checks: [{ status: "ok" }] });
  assert.ok(allOk.includes("全部检查通过"), "all-ok message");
});

test("ASR_PROVIDERS：与 extractor 行为一致的枚举", () => {
  assert.deepEqual(ASR_PROVIDERS, ["bcut", "sherpa-onnx", "whisper-local", "auto", "none"]);
});

test("resolveSectionOrder：dsh 0.2.x 按宿主中央分配的槽位计算", () => {
  const host = { getSectionOrder: (name) => ({ TOOL_WEB_FETCH: 2100 })[name] };
  // 2100 = TOOL_WEB_FETCH，落在 1000–3100 的工具区内，紧邻取网页内容的工具
  assert.equal(resolveSectionOrder(host), 2150);
});

test("resolveSectionOrder：dsh 0.1.x 无 getSectionOrder 时回退旧槽位", () => {
  assert.equal(resolveSectionOrder({ section: () => () => {} }), LEGACY_SECTION_ORDER);
  assert.equal(resolveSectionOrder({}), LEGACY_SECTION_ORDER);
  assert.equal(resolveSectionOrder(undefined), LEGACY_SECTION_ORDER);
});

test("resolveSectionOrder：宿主答不上来或抛错时仍回退，不让插件加载失败", () => {
  assert.equal(resolveSectionOrder({ getSectionOrder: (name) => ({})[name] }), LEGACY_SECTION_ORDER);
  assert.equal(resolveSectionOrder({ getSectionOrder: () => "2100" }), LEGACY_SECTION_ORDER);
  assert.equal(resolveSectionOrder({ getSectionOrder: () => { throw new Error("unknown section"); } }), LEGACY_SECTION_ORDER);
});


test("srtTime / clockTime：时间格式（毫秒与 H:MM:SS 边界）", () => {
  assert.equal(srtTime(0), "00:00:00,000");
  assert.equal(srtTime(13.819), "00:00:13,819");
  assert.equal(srtTime(3725.5), "01:02:05,500");
  assert.equal(clockTime(14), "0:14");
  assert.equal(clockTime(3725), "1:02:05");
});

test("toSrt：序号连续、结束时间不越过下一段起点", () => {
  const srt = toSrt([
    { start: 0, end: 0, text: "第一句" },
    { start: 2, end: 9, text: "第二句" },
    { start: 3, end: 4, text: "第三句" },
  ]);
  const blocks = srt.trim().split("\n\n");
  assert.equal(blocks.length, 3, "3 blocks");
  assert.ok(blocks[0].startsWith("1\n00:00:00,000 --> 00:00:00,300"), "缺 end 时给 0.3s 保底");
  assert.ok(blocks[1].includes("00:00:02,000 --> 00:00:03,000"), "end 被下一段 start 截断");
  assert.equal(toSrt([]), "", "空输入");
  assert.equal(toSrt([{ start: 1, end: 2, text: "   " }]), "", "空白段被丢弃");
});

test("toTimestampedText / toTranscriptMarkdown：逐句带时间戳", () => {
  const segs = [{ start: 14, end: 16, text: "今天十六换一套" }, { start: 61, end: 63, text: "第二条" }];
  assert.equal(toTimestampedText(segs), "[0:14] 今天十六换一套\n[1:01] 第二条");
  const md = toTranscriptMarkdown({ bvid: "BV1xx", title: "标题", uploader: "up", duration: 351, source: "subtitle", language: "ai-zh", segments: segs });
  assert.ok(md.startsWith("# 标题"), "标题行");
  assert.ok(md.includes("BV1xx / up"), "BV 与 UP");
  assert.ok(md.includes("**[0:14]** 今天十六换一套"), "逐句时间戳");
  assert.ok(md.includes("2 段"), "段数按实际传入");
});

test("renderTranscript：有 segments 就带时间戳，超长仍保骨架", () => {
  const out = renderTranscript(SUBTITLE_SEGS, "纯文本兜底");
  assert.ok(out.startsWith("[0:00] 大家好今天聊聊"), "首句带时间戳");
  assert.ok(out.includes("[0:30] 如图所示的界面"), "后续句带时间戳");
  assert.equal(renderTranscript([], "没有时间轴"), "没有时间轴", "无 segments 退回纯文本");
  const many = [];
  for (let i = 0; i < 400; i++) many.push({ start: i * 2, end: i * 2 + 1, text: "第" + i + "句内容，用来把长度顶到上限以上" });
  const capped = renderTranscript(many, "", 8000);
  assert.ok(capped.length < many.length * 20, "被压缩");
  assert.ok(capped.includes("全文时间索引"), "超长走时间索引");
});

test("writeTranscriptFiles：三件产物落盘且 json 形状可被缓存读取", async () => {
  const { mkdtemp, readFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "dsh-bili-test-"));
  const transcript = { source: "subtitle", language: "ai-zh", text: "两句", segments: SUBTITLE_SEGS, total_segments: 2 };
  const saved = await writeTranscriptFiles(dir, { bvid: "BVx", title: "t", uploader: "u", duration: 60, transcript });
  assert.ok(saved && saved.srt && saved.md && saved.json, "路径齐备");
  const srt = await readFile(saved.srt, "utf8");
  assert.ok(srt.includes("00:00:00,000 --> 00:00:05,000"), "srt 时间轴");
  const json = JSON.parse(await readFile(saved.json, "utf8"));
  assert.ok(typeof json.text === "string" && Array.isArray(json.segments), "缓存形状对齐 readTranscriptCache");
  assert.equal(json.total_segments, 2);
  assert.equal(await writeTranscriptFiles(dir, { transcript: { segments: [] } }), null, "空段落不落盘");
});

test("planGuidance：auto + 有 skills 注册表 → 只注册 skill，不占 system prompt 段", () => {
  const plan = planGuidance({ mode: "auto", hasSkills: true, template: "TEMPLATE" });
  assert.equal(plan.mode, "skill");
  assert.equal(plan.sectionText, "", "skill 模式不再写 system prompt 段");
  assert.ok(plan.toolHint.includes(SKILL_NAME), "工具描述里留一句路由提示");
  assert.match(plan.skill.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, "skill 名必须是 kebab-case");
  assert.ok(plan.skill.description.length > 0 && plan.skill.description.length <= 500, "目录 description ≤ 500 字符");
  assert.deepEqual(plan.skill.invocation, { modelInvocable: true, userInvocable: false }, "只给模型调用");
  assert.equal(typeof plan.skill.source, "string", "source 是 SkillDefinition 必填字段，缺了注册成功但加载正文会抛错");
  assert.ok(plan.skill.content.includes("① 指代悬空"), "五类检查清单进正文");
  assert.ok(plan.skill.content.includes("TEMPLATE"), "输出模板进正文");
  assert.ok(plan.skill.content.includes("timestamps"), "工具参数速查进正文");
});

test("planGuidance：没有 skills 服务 → 退回 system prompt 段（0.1.x 兼容）", () => {
  const plan = planGuidance({ mode: "auto", hasSkills: false, template: "T" });
  assert.equal(plan.mode, "inline");
  assert.equal(plan.skill, null);
  assert.equal(plan.toolHint, "");
  assert.ok(plan.sectionText.startsWith("Use the bilibili_extract tool"), "段首仍标明用途");
  assert.ok(plan.sectionText.includes("① 指代悬空"), "五类清单仍在段里");
  assert.ok(plan.sectionText.includes("T"), "模板仍在段里");
});

test("guidanceMode：cordis.patch.yml 与双语 README 都列了这个配置项（防文档/配置漂移）", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (name) => readFileSync(new URL("../" + name, import.meta.url), "utf8");
  assert.ok(/^\s{8}guidanceMode: 'auto'$/m.test(read("cordis.patch.yml")), "patch 层要能覆盖该键");
  assert.ok(read("README.zh.md").includes("guidanceMode: 'auto'"), "中文 README 配置块");
  assert.ok(read("README.md").includes("guidanceMode: 'auto'"), "英文 README 配置块");
  assert.ok(read("README.zh.md").includes("bilibili-video-analyzer"), "中文 README 说明 skill 名");
  assert.ok(read("README.md").includes("bilibili-video-analyzer"), "英文 README 说明 skill 名");
});

test("planGuidance：inline 强制内联；skill 在宿主没服务时回落而不是静默丢说明", () => {
  assert.equal(planGuidance({ mode: "inline", hasSkills: true, template: "T" }).mode, "inline");
  assert.equal(planGuidance({ mode: "skill", hasSkills: true, template: "T" }).mode, "skill");
  const forced = planGuidance({ mode: "skill", hasSkills: false, template: "T" });
  assert.equal(forced.mode, "inline", "没有 skills 服务时必须回落");
  assert.deepEqual(GUIDANCE_MODES, ["auto", "skill", "inline"]);
  assert.ok(Buffer.byteLength(SKILL_DESCRIPTION, "utf8") <= 1500, "目录描述别膨胀（500 字符上限下留余量）");
});
