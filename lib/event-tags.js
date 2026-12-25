// 🔴 权威来源：前端 E:\Desktop\项目2\青史\核心代码\pages\career\useCareerDisplay.js
// 所有 agent-v2 工具里的 eventTag 参数必须从这里选，不能自己想！
// 前端如果加了新 tag，这个文件也要同步更新。
//
// desc 字段是给 AI 看的「用途说明」，只在选标签容易混淆时才写：
// 尤其是历史/宏观类这 8 个，它们描述的是时代与公共事件，不是个人情绪，
// 不写清楚 AI 会把「安史之乱」记成 happy/sad，把「商鞅变法」记成工作。

export const EVENT_TAGS = [
  { value: 'record',          label: '记录' },
  { value: 'happy',           label: '开心' },
  { value: 'sad',             label: '伤心' },
  { value: 'memory',          label: '回忆' },
  { value: 'memorial',        label: '纪念' },
  { value: 'love',            label: '爱情' },
  { value: 'birthday',        label: '生日' },
  { value: 'family',          label: '家庭' },
  { value: 'friend',          label: '朋友' },
  { value: 'party',           label: '聚会' },
  { value: 'festival',        label: '节日' },
  { value: 'work',            label: '工作' },
  { value: 'study',           label: '学习' },
  { value: 'growth',          label: '成长' },
  { value: 'achievement',     label: '成就' },
  { value: 'challenge',       label: '挑战' },
  { value: 'turning_point',   label: '转折' },
  { value: 'idea',            label: '想法' },
  { value: 'summary',         label: '总结' },
  { value: 'travel',          label: '旅行' },
  { value: 'scenery',         label: '风景' },
  { value: 'food',            label: '美食' },
  { value: 'hobby',           label: '爱好' },
  { value: 'spending',        label: '消费' },
  { value: 'savings',         label: '储蓄' },
  // 历史 / 宏观类（家族成员所处的时代与公共事件，也用于历史人物档案）
  { value: 'era',             label: '时期',     desc: '王朝、历史时期、政权存续' },
  { value: 'politics',        label: '政治制度', desc: '建国、改革、政权更替、政策' },
  { value: 'war',             label: '战争军事', desc: '战争、战役、军事历史事件（兼容现有 31 条旧记录）' },
  { value: 'diplomacy',       label: '外交交流', desc: '和谈、盟约、使节、国际交流' },
  { value: 'science',         label: '科技工程', desc: '发明、发现、重大工程、科学研究' },
  { value: 'culture',         label: '文化思想', desc: '著书、文化艺术、思想及学术传播' },
  { value: 'economy',         label: '经济发展', desc: '商贸、农业、金融、产业发展' },
  { value: 'society',         label: '社会民生', desc: '社会变迁、教育、医疗、灾害、人口迁徙' },
  // 生命节点
  { value: 'death',           label: '逝世',     desc: '死亡、丧葬、追悼' }
]

// 标签 → 中文名映射（快速查表）
const TAG_VALUE_TO_LABEL = Object.fromEntries(EVENT_TAGS.map(t => [t.value, t.label]))
const TAG_LABEL_TO_VALUE = Object.fromEntries(EVENT_TAGS.map(t => [t.label, t.value]))

export function getTagLabel(value) {
  return TAG_VALUE_TO_LABEL[value] || '记录'
}

export function getTagValue(labelOrValue) {
  if (!labelOrValue) return 'record'
  const s = String(labelOrValue).trim().toLowerCase()
  if (TAG_VALUE_TO_LABEL[s]) return s
  return TAG_LABEL_TO_VALUE[labelOrValue] || 'record'
}

/**
 * 规范化 eventTag：大小写/空格归一，非法值返回 null。
 * @param {string} tag
 * @returns {string|null} 合法的 tag 值；非法返回 null
 */
export function normalizeEventTag(tag) {
  if (!tag) return null
  const s = String(tag).trim().toLowerCase()
  return TAG_VALUE_TO_LABEL[s] ? s : null
}

/**
 * 校验 eventTag 是否合法（必须是 EVENT_TAGS 里的值之一）。
 * 🔴 返回 boolean —— 调用方统一用 `if (!validateEventTag(x)) 拦截`
 * @param {string} tag
 * @returns {boolean}
 */
export function validateEventTag(tag) {
  return normalizeEventTag(tag) !== null
}

/**
 * 把 eventTag 完整列表格式化成一段文本，给 AI 看（工具 description 用）。
 * 带 desc 的标签会把用途一起写出来，没写 desc 的都是自我说明的日常标签。
 */
export function formatTagListForAI() {
  return EVENT_TAGS
    .map(t => `- \`${t.value}\`（${t.label}）${t.desc ? `：${t.desc}` : ''}`)
    .join('\n')
}

export const EVENT_TAG_VALUES = EVENT_TAGS.map(t => t.value)
export const EVENT_TAG_COUNT = EVENT_TAGS.length
