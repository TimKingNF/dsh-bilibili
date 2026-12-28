/**
 * 模型侧使用说明的投递方式。
 *
 * 说明越长，放在 system prompt 里越贵：它随每个请求重发，哪怕用户这一轮根本不碰视频。
 * dsh 0.2.x 起插件可以注册 runtime skill（`ctx.skills.register`）：模型目录里只占
 * `name` + `description`（默认上限 500 字符），正文由模型在真要分析视频时用 skill
 * 工具按需加载，之后才作为工具结果进入会话历史。
 *
 * 因此默认把流程说明搬进 skill（`guidanceMode: "auto"`），只在宿主没有 skills 服务时
 * 退回 system prompt 段（0.1.x），或用户显式要求内联时（`guidanceMode: "inline"`）。
 *
 * 两处内容同源：`buildInstructions()` 是唯一正文，skill 与内联段都由它拼出，
 * 避免「skill 一套、段里又一套」。
 *
 * @module dsh-bilibili/guidance
 */

/** runtime skill 名称（kebab-case，需匹配宿主 `^[a-z0-9]+(?:-[a-z0-9]+)*$`）。 */
const SKILL_NAME = "bilibili-video-analyzer";

/**
 * 目录里只渲染 name + 规范化 description（默认 ≤500 字符），触发词必须写全：
 * 模型只凭这两行决定要不要加载正文。
 */
const SKILL_DESCRIPTION =
  "当用户给 B站视频（BV 号 / bilibili.com/video 链接 / b23.tv 短链）要做总结、逐句文稿、" +
  "按时刻抓帧或深读时加载：两段式「读文稿 → 定向抓帧」流程、五类信息缺失检查清单、" +
  "登录与环境体检处理、工具参数速查、输出模板。";

/** 内联模式段首句：说明这段是给哪个工具用的。 */
const INLINE_PREFIX = "Use the bilibili_extract tool to analyze Bilibili videos. ";

/** skill 模式下追加到工具描述末尾的一句路由提示（工具描述本身也在 system prompt 里，所以只写一句）。 */
const TOOL_HINT =
  "Before analyzing a Bilibili video, load the bilibili-video-analyzer skill (skill tool) " +
  "for the two-pass workflow, the missing-visual-information checklist, and the summary template.";

/** 可选的投递方式。 */
const GUIDANCE_MODES = ["auto", "skill", "inline"];

/**
 * 正文：两段式流程 + 登录 / 体检 / 模板。skill 与内联段共用。
 * @param {{template?: string}} options - summaryTemplate 的正文（用户可替换）。
 * @returns 说明正文（Markdown）。
 */
function buildInstructions(options = {}) {
  const template = String(options.template ?? "");
  return [
    "主路径是**提示词驱动的两段式分析**：不是靠自动抓帧，而是由你读完文稿后自己判断哪些位置必须看画面。",
    "",
    "## 第一段：读文稿 + 内容完整性检查",
    "",
    "先调用 bilibili_extract(url, extract_frames: false) 只拿文字（秒级、零下载）。然后逐段检查文稿哪些位置「离开画面就不完整」，重点找五类信息缺失：",
    "① 指代悬空——出现「这个/这样/如图/看这里/就是它/这个效果」等指代，但文稿没有说出它指的具体内容；",
    "② 结论先行——只给了评价（差距很明显/效果好/一目了然），没念出具体数据或依据；",
    "③ 操作无口述——「点这里/选这个/改成这样」但没说界面上的具体选项；",
    "④ 无声演示——相邻语句时间间隔数秒，画面可能承载了全部信息；",
    "⑤ 视觉对比——「对比一下这两款」但差异细节没展开。",
    "对每一处信息缺失，确定需要看画面的时间点（取该句附近的时间戳）；纯口播内容不需要抓帧。",
    "",
    "## 第二段：定向抓帧",
    "",
    "在回复末尾用固定格式列出所有需要画面的时刻：[建议抓帧] mm:ss 理由（例：[建议抓帧] 03:20 此处说「如图所示」但文稿无图）。然后直接发起第二轮 bilibili_extract(url, timestamps: [...]) 定向抓帧。",
    "",
    "抓帧后判断报告里引用哪些图：若帧带 description 与 citation_hint（用户启用视觉功能时），只引用「配图建议=适合」且画面清晰的帧，每段至多 1-2 张；没有需要看的画面就不配图。若你的模型有图像输入能力，也可用 read_image 直接查看帧图。",
    "",
    "## 登录",
    "",
    "当字幕需要登录、用户要求登录 B 站账号、或提取需要登录态时，调用 bilibili_login 工具：先 action=start 生成二维码，把二维码以 Markdown 图片形式发给用户（渲染失败就给出链接），用户用手机 B 站 App 扫码确认后，再调 action=poll 等待结果；登录成功后 SESSDATA 自动保存，重新调用 bilibili_extract 即可拿到完整文稿。",
    "",
    "## 环境体检",
    "",
    "每次提取结果附带一次环境体检（本地依赖/配置/云端连通性，首次执行并缓存约 1 小时，失败只降级不阻塞）；体检出现 warn/missing/unreachable/error 项时，把对应的「处理建议」转达给用户；安装/更新依赖或改动配置后需要强制重检时，调用 bilibili_doctor(refresh=true)。",
    "",
    "## 输出模板",
    "",
    "按下面的模板组织最终回复（用户可通过 summaryTemplate 配置替换）：",
    "",
    template,
  ].join("\n");
}

/** skill 正文额外带工具参数速查：只有真要分析视频时才加载，多这几行不影响常驻开销。 */
function buildToolReference() {
  return [
    "## 工具参数速查",
    "",
    "- bilibili_extract(url, extract_frames, timestamps, comment_limit, max_frames)：url 支持 BV 号 / 完整链接 / b23.tv 短链；extract_frames=false 只取文字；timestamps 传秒数数组即跳过自动选帧。",
    "- 返回的 digest：transcript 逐句带 [M:SS] 时间戳；frames 每帧带 path、requested_time/actual_time、最近一句字幕，开启视觉描述时另有 description 与 citation_hint；另有热评、弹幕密度峰、环境体检块。",
    "- bilibili_login(action=start|poll|status|logout|save, qrcode_key?) 管理登录；bilibili_doctor(refresh?) 重跑环境体检。",
  ].join("\n");
}

/**
 * 构建 runtime skill 正文（name / description / content / invocation）。
 * @param {{template?: string}} options - summaryTemplate 的正文。
 * @returns runtime skill 注册对象，可直接传给 `ctx.skills.register()`。
 */
function buildSkill(options = {}) {
  const content = [
    "# B站视频分析（bilibili_extract）",
    "",
    buildInstructions(options),
    "",
    buildToolReference(),
    "",
    "需要学习笔记、时间线、Q&A 卡片等更深入的格式时，在上面模板的基础上扩展即可。",
  ].join("\n");
  return {
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    // SkillRegistration = SkillDefinition 去掉 invocation/provider，source 仍是必填字段
    // （省略时注册能成功，但模型加载正文会因 "source must be a string" 抛错）。
    source: "runtime",
    content,
    // 只给模型用：人在对话里不会直接敲这个 skill。
    invocation: { modelInvocable: true, userInvocable: false },
  };
}

/**
 * 决定这次把说明投到哪、投什么。
 *
 * - `auto`（默认）：宿主有 skills 注册表就注册 skill，否则退回 system prompt 段；
 * - `skill`：强制 skill；宿主没有 skills 服务时退回 system prompt 段（否则说明彻底丢失）；
 * - `inline`：始终写 system prompt 段（旧行为，供不支持按需加载的场景兜底）。
 *
 * @param {{mode?: string, hasSkills?: boolean, template?: string}} options
 * @returns {{mode: "skill"|"inline", skill: object|null, sectionText: string, toolHint: string}}
 */
function planGuidance(options = {}) {
  const requested = GUIDANCE_MODES.includes(options.mode) ? options.mode : "auto";
  const hasSkills = options.hasSkills === true;
  const useSkill = hasSkills && (requested === "skill" || requested === "auto");
  if (useSkill) {
    return { mode: "skill", skill: buildSkill(options), sectionText: "", toolHint: TOOL_HINT };
  }
  return {
    mode: "inline",
    skill: null,
    sectionText: INLINE_PREFIX + buildInstructions(options),
    toolHint: "",
  };
}

export {
  SKILL_NAME,
  SKILL_DESCRIPTION,
  INLINE_PREFIX,
  TOOL_HINT,
  GUIDANCE_MODES,
  buildInstructions,
  buildSkill,
  planGuidance,
};
