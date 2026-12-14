import { describe, expect, it } from 'vitest'
import {
  TELEGRAM_PROMPT_SECTION,
  installTelegramPrompt,
  registerTelegramSkills,
  telegramSkill,
  telegramSkillBody,
  telegramSkills,
  telegramWidgetSkill,
  telegramWidgetSkillBody,
} from '../src/telegram-prompt.js'

describe('Telegram prompt section', () => {
  it('has a stable identity and the formatting essentials', () => {
    expect(TELEGRAM_PROMPT_SECTION.name).toBe('telegram-surface')
    expect(TELEGRAM_PROMPT_SECTION.order).toBe(9000)
    expect(TELEGRAM_PROMPT_SECTION.interpolate).toBe(false)
    expect(TELEGRAM_PROMPT_SECTION.text).toContain('Telegram')
    expect(TELEGRAM_PROMPT_SECTION.text).toContain('table')
    expect(TELEGRAM_PROMPT_SECTION.text).toContain('tg-time')
    expect(TELEGRAM_PROMPT_SECTION.text).toContain('telegram-rich-text')
  })

  it('installs on the agent-scoped system prompt service', () => {
    const sections: unknown[] = []
    const ctx = {
      get: (name: string) => name === 'systemPrompt'
        ? { section: (section: unknown) => sections.push(section) }
        : undefined,
    } as never
    expect(installTelegramPrompt(ctx)).toBe(true)
    expect(sections).toEqual([TELEGRAM_PROMPT_SECTION])
  })

  it('no-ops when the system prompt service is absent', () => {
    expect(installTelegramPrompt({ get: () => undefined } as never)).toBe(false)
  })
})

describe('Telegram rich-text skill', () => {
  it('loads the packaged cheat sheet without frontmatter', () => {
    const body = telegramSkillBody()
    expect(body).toContain('## Quick reference')
    expect(body).toContain('## Rules')
    expect(body).not.toMatch(/^---\nname:/)
  })

  it('registers the packaged skills with metadata and content', () => {
    const skills: unknown[] = []
    const ctx = {
      get: (name: string) => name === 'skills'
        ? { register: (skill: unknown) => skills.push(skill) }
        : undefined,
    } as never
    expect(registerTelegramSkills(ctx)).toBe(true)
    expect(skills).toHaveLength(2)
    const rich = skills[0] as { name: string; content: string; whenToUse?: string }
    const widget = skills[1] as { name: string; content: string; whenToUse?: string }
    expect(rich.name).toBe('telegram-rich-text')
    expect(rich.content).toContain('## Quick reference')
    expect(rich.whenToUse).toContain('Telegram')
    expect(widget.name).toBe('telegram-widgets')
    expect(widget.content).toContain('You write Telegram widgets.')
    expect(widget.whenToUse).toContain('Telegram')
  })

  it('returns the skill definition for callers that only need metadata', () => {
    const skill = telegramSkill()
    expect(skill?.name).toBe('telegram-rich-text')
    expect(skill?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
    const widget = telegramWidgetSkill()
    expect(widget?.name).toBe('telegram-widgets')
    expect(widget?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
    expect(telegramSkills().map((entry) => entry.name)).toEqual(['telegram-rich-text', 'telegram-widgets'])
  })

  it('loads the official widget prompt without frontmatter', () => {
    const body = telegramWidgetSkillBody()
    expect(body).toContain('You write Telegram widgets.')
    expect(body).toContain('TELEGRAMWIDGET')
    expect(body).toContain('writing-widgets-with-an-llm')
    expect(body).not.toMatch(/^---\nname:/)
  })

  it('no-ops when the skills service is absent', () => {
    expect(registerTelegramSkills({ get: () => undefined } as never)).toBe(false)
  })
})
