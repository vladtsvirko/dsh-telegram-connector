/**
 * Telegram-specific agent context.
 *
 * Every Telegram session gets a small system-prompt section that says the user
 * is reading in Telegram and that replies are sent as Telegram rich messages.
 * The full formatting cheat sheet lives in
 * `skills/telegram-rich-text/SKILL.md`; widget authoring guidance from
 * Telegram's own LLM prompt lives in `skills/telegram-widgets/SKILL.md`. Both
 * are registered as runtime skills, so they are loadable on demand without
 * bloating every prompt.
 *
 * @module dsh-telegram-connector/telegram-prompt
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'

export interface SystemPromptSection {
  name: string
  order: number
  text: string
  interpolate?: boolean
}

export interface SystemPromptService {
  section(section: SystemPromptSection): unknown
}

export interface SkillRegistration {
  name: string
  description: string
  whenToUse?: string
  content: string
  /** Discovery source bucket; the registry rejects a registration without it. */
  source: string
  invocation?: { modelInvocable: boolean; userInvocable: boolean }
}

export interface SkillRegistryService {
  register(skill: SkillRegistration): unknown
}

/** Stable name/order so a later release can replace the section in place. */
export const TELEGRAM_PROMPT_SECTION: SystemPromptSection = {
  name: 'telegram-surface',
  order: 9000,
  interpolate: false,
  text: [
    '## Telegram replies',
    '',
    'This conversation is delivered through the Telegram connector. The user reads it in Telegram, and the connector sends your Markdown as a Telegram **rich message** (Bot API 10.1+). Prefer structure over long prose: short headings, bullet lists, and narrow tables.',
    '',
    'Use standard Markdown: `##` headings; `**bold**`, `*italic*`, `~~strike~~`, `==mark==`, `||spoiler||`; bullet/ordered/task lists; GFM tables (2–4 columns for phones); fenced code with a language; `> ` quotes; `<details>` for optional depth; `$inline$`/`$$block$$` math; `[links](https://…)`; footnotes; and `<tg-time unix="…" format="…">fallback</tg-time>` for times.',
    '',
    'Do not use MarkdownV2 escaping. Do not use HTML tables. Never wrap the whole answer in a code fence. If a rich construct is unsupported, plain Markdown is fine. Load the `telegram-rich-text` skill for the full cheat sheet.',
  ].join('\n'),
}

interface PackagedSkill {
  name: string
  description: string
  whenToUse: string
}

const PACKAGED_SKILLS: readonly PackagedSkill[] = [
  {
    name: 'telegram-rich-text',
    description: 'Format replies as Telegram rich Markdown — headings, tables, lists, details, math, footnotes, tg-time, spoilers and safe fallbacks.',
    whenToUse: 'Use when the user is reading through the Telegram connector, or when a reply benefits from structured rich Markdown (tables, headings, details, math, timestamps).',
  },
  {
    name: 'telegram-widgets',
    description: 'Build Telegram HTML widgets within the client sandbox — size, theme, supported HTML/CSS/JS, state, storage and lifecycle limits.',
    whenToUse: 'Use when writing, reviewing or debugging a Telegram HTML widget (Bot API 10.4+), including custom in-chat widgets and the connector\'s widget Home when Telegram allows it.',
  },
]

const cachedBodies = new Map<string, string>()

/** A packaged skill body without YAML frontmatter; empty when the file is missing. */
function skillBody(name: string): string {
  const cached = cachedBodies.get(name)
  if (cached !== undefined) return cached
  let body = ''
  try {
    const file = fileURLToPath(new URL(`../skills/${name}/SKILL.md`, import.meta.url))
    body = readFileSync(file, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()
  } catch {
    // A missing packaged skill is reported by the caller at registration time.
  }
  cachedBodies.set(name, body)
  return body
}

/** The rich-text skill body; kept as a named export for callers that only need it. */
export function telegramSkillBody(): string {
  return skillBody('telegram-rich-text')
}

/** The widgets skill body (Telegram's official LLM prompt). */
export function telegramWidgetSkillBody(): string {
  return skillBody('telegram-widgets')
}

function registrationOf(definition: PackagedSkill): SkillRegistration | undefined {
  const content = skillBody(definition.name)
  if (content.length === 0) return undefined
  return {
    name: definition.name,
    description: definition.description,
    whenToUse: definition.whenToUse,
    content,
    source: 'runtime',
    invocation: { modelInvocable: true, userInvocable: true },
  }
}

export function telegramSkill(): SkillRegistration | undefined {
  return registrationOf(PACKAGED_SKILLS[0]!)
}

export function telegramWidgetSkill(): SkillRegistration | undefined {
  return registrationOf(PACKAGED_SKILLS[1]!)
}

/** Every packaged skill that has a readable body. */
export function telegramSkills(): SkillRegistration[] {
  return PACKAGED_SKILLS.map(registrationOf).filter((skill): skill is SkillRegistration => skill !== undefined)
}

function serviceOf<T>(ctx: Context, name: string): T | undefined {
  try {
    const get = (ctx as unknown as { get?: (name: string) => unknown }).get
    return typeof get === 'function' ? (get.call(ctx, name) as T | undefined) : undefined
  } catch {
    return undefined
  }
}

/** Register the packaged skills once at plugin load; false when the service is absent or a skill fails. */
export function registerTelegramSkills(ctx: Context): boolean {
  const skills = serviceOf<SkillRegistryService>(ctx, 'skills')
  const registrations = telegramSkills()
  if (skills === undefined || registrations.length === 0) return false
  let registered = true
  for (const skill of registrations) {
    try {
      skills.register(skill)
    } catch {
      registered = false
    }
  }
  return registered
}

/** Add the Telegram section to one agent's scoped system prompt. */
export function installTelegramPrompt(agentCtx: Context): boolean {
  const prompt = serviceOf<SystemPromptService>(agentCtx, 'systemPrompt')
  if (prompt === undefined) return false
  try {
    prompt.section(TELEGRAM_PROMPT_SECTION)
    return true
  } catch {
    return false
  }
}
