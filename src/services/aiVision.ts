/**
 * v1.4.17：AI 图片输入能力判定。
 *
 * 用户口径：「同时支持给Agent发送图片（仅限模型接口接受图片输入时，
 * 如不接受则直接不允许发送，并说明理由）。」
 *
 * 为什么要在本地判定而不是「发过去让它报错」：
 * 不支持视觉的模型收到图片内容时，有的返回 400，有的**静默忽略**图片、
 * 只当纯文本回答——后者最糟：用户以为 AI 看图了，实际它没看。
 * 所以在发送前就把能力判定清楚，不支持就禁用入口并说明原因。
 *
 * 判定依据是**用户当前选中的模型**，不是「这个服务商可能支持」：
 * 同一个服务商不同模型的能力不同（gpt-4o 支持、gpt-3.5 不支持），
 * 按服务商一刀切会给出错误结论。
 */

/** 模型名的视觉能力判定规则：命中任一正则即视为支持图片输入 */
const VISION_MODEL_PATTERNS: RegExp[] = [
  // OpenAI 系
  /^gpt-4o/i,
  /^gpt-4\.1/i,
  /^gpt-4-turbo/i,
  /^gpt-4-vision/i,
  /^o[134](-mini)?$/i,
  /^chatgpt-4o/i,
  // Anthropic
  /^claude-3/i,
  /^claude-4/i,
  /^claude-sonnet/i,
  /^claude-opus/i,
  // Google
  /^gemini/i,
  // 国内常见多模态
  /qwen.*vl/i,
  /qwen2\.5-vl/i,
  /glm-4v/i,
  /glm-4\.1v/i,
  /vision/i,
  /vl-/i,
  /-vl$/i,
  /internvl/i,
  /cogvlm/i,
  /step-1v/i,
  /yi-vision/i,
  /doubao.*vision/i,
  /moonshot.*vision/i,
  /kimi.*vision/i,
]

/** 明确不支持视觉的模型（命中则直接判否，优先级高于上面的宽松匹配） */
const NON_VISION_PATTERNS: RegExp[] = [
  /^deepseek-(chat|reasoner|coder)/i,
  /^gpt-3\.5/i,
  /^text-/i,
  /^moonshot-v1-8k$/i,
  /^moonshot-v1-32k$/i,
  /^moonshot-v1-128k$/i,
  /embedding/i,
  /rerank/i,
]

export interface VisionCapability {
  /** 是否允许发送图片 */
  supported: boolean
  /** 不允许时的原因（直接展示给用户） */
  reason: string
}

/**
 * 判断当前配置能否接收图片。
 *
 * 判定顺序：先看明确的「不支持」清单，再看「支持」清单——
 * 这样 deepseek-chat 这类名字里带 chat 但确定不支持视觉的模型不会被误判。
 */
export function checkVisionCapability(model: string | undefined, source?: string): VisionCapability {
  const name = String(model || '').trim()

  if (source === 'workbuddy') {
    // WorkBuddy 的模型由账号侧决定，本地无法确知其多模态能力，
    // 按「不确定就不放行」处理，避免静默忽略图片
    return {
      supported: false,
      reason: 'WorkBuddy 的模型能力由账号侧决定，当前无法确认是否支持图片输入，因此不开放发送。'
        + '如需发送图片，请改用支持视觉的 AI 直连模型（如 gpt-4o、qwen-vl 系列）。',
    }
  }

  if (source === 'trae') {
    // Trae 中国版走本机客户端登录态的 agent-v3 通道，模型多模态能力由账号侧决定，
    // 本地无法确认；按「不确定就不放行」保守禁用，避免图片被静默忽略
    return {
      supported: false,
      reason: 'Trae 中国版当前按纯文本通道接入，无法确认所选模型是否支持图片输入，因此不开放发送。'
        + '如需发送图片，请改用支持视觉的 AI 直连模型（如 gpt-4o、qwen-vl 系列）。',
    }
  }

  if (!name) {
    return { supported: false, reason: '还没有选择模型，无法判断是否支持图片输入。请先在「连接设置」里配置模型。' }
  }

  for (const re of NON_VISION_PATTERNS) {
    if (re.test(name)) {
      return {
        supported: false,
        reason: `当前模型「${name}」不接受图片输入。`
          + '要发送图片，请在「连接设置」里换成支持视觉的模型（如 gpt-4o、claude-3.5-sonnet、qwen-vl-max 等）。',
      }
    }
  }

  for (const re of VISION_MODEL_PATTERNS) {
    if (re.test(name)) return { supported: true, reason: '' }
  }

  return {
    supported: false,
    reason: `无法确认当前模型「${name}」是否支持图片输入，为避免图片被静默忽略，暂不开放发送。`
      + '如果你的模型确实支持视觉，可以改用已知支持的型号名（如 gpt-4o、qwen-vl-max）。',
  }
}

/** 一条图片附件 */
export interface ImageAttachment {
  /** data URL（data:image/...;base64,...） */
  dataUrl: string
  /** 原始文件名，仅用于展示 */
  name: string
  /** 字节数 */
  size: number
}

/** 单张图片大小上限：8MB，超过就别塞进上下文了 */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024
/** 单次最多几张图 */
export const MAX_IMAGE_COUNT = 4

/** 校验一组待发送图片，返回错误原因（空数组表示全部通过） */
export function validateImages(images: ImageAttachment[]): string[] {
  const errors: string[] = []
  if (images.length > MAX_IMAGE_COUNT) errors.push(`一次最多发送 ${MAX_IMAGE_COUNT} 张图片`)
  for (const img of images) {
    if (!img.dataUrl.startsWith('data:image/')) errors.push(`「${img.name}」不是有效的图片`)
    else if (img.size > MAX_IMAGE_BYTES) errors.push(`「${img.name}」超过 8MB，请先压缩`)
  }
  return errors
}

/**
 * 把图片拼进 OpenAI 兼容的多模态消息格式。
 *
 * 返回的是 content 数组（而非字符串），只有确认支持视觉后才会走到这里。
 */
export function buildVisionContent(text: string, images: ImageAttachment[]): unknown[] {
  const parts: unknown[] = []
  if (text.trim()) parts.push({ type: 'text', text })
  for (const img of images) {
    parts.push({ type: 'image_url', image_url: { url: img.dataUrl } })
  }
  return parts
}
