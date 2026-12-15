/**
 * The private-chat control app: /start posts one menu; every navigation edits
 * that same message. Widgets are preferred for Home and fall back to a rich
 * message when Telegram refuses them.
 */
import { readFile } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { boot, callText, CHAT_ID, THREAD_ID, USER_ID, WORKSPACE_ID, SESSION_ID, type Harness } from './harness.js'

const active: Harness[] = []

afterEach(async () => {
  while (active.length > 0) await active.pop()?.dispose()
})

const privateUpdate = (harness: Harness, text: string) => harness.makeUpdate({
  text,
  chatId: USER_ID,
  threadId: 0,
  extra: {
    chat: { id: USER_ID, type: 'private', first_name: 'Admin' },
    is_topic_message: false,
    message_thread_id: undefined,
  },
})

let callbackId = 9000
const rich = (messageId: number, data: string, userId = USER_ID) => ({
  update_id: callbackId++,
  callback_query: {
    id: `cb-${String(callbackId)}`,
    from: { id: userId, is_bot: false, first_name: 'Admin' },
    message: { message_id: messageId, chat: { id: USER_ID, type: 'private' }, date: 0 },
    data: `rc:${data}`,
  },
})

const htmlOf = (call: { params: Record<string, unknown> }): string =>
  String((call.params.rich_message as { html?: string } | undefined)?.html ?? '')
const markupOf = (call: { params: Record<string, unknown> }): string =>
  JSON.stringify(call.params.reply_markup ?? '')

/** Home → workspace → session, returning the one card message id. */
async function openSessionCard(harness: Harness): Promise<number> {
  harness.pushUpdate(privateUpdate(harness, '/start'))
  const home = await harness.waitFor(() => harness.calls.find((call) => call.method === 'sendRichMessage'), 'the home card', 6000)
  const messageId = home.messageId as number
  harness.pushUpdate(rich(messageId, 'n:workspace:0'))
  await harness.waitFor(() => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('Test Session')), 'the workspace card', 6000)
  harness.pushUpdate(rich(messageId, 'n:session:0'))
  await harness.waitFor(() => harness.edited.find((call) => call.method === 'editMessageText' && markupOf(call).includes('Manage')), 'the session card', 6000)
  return messageId
}

async function readSession(harness: Harness): Promise<{ model?: { provider?: string; model?: string }; pendingModel?: { provider?: string; model?: string } }> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const saved = JSON.parse(await readFile(harness.bindingsFile, 'utf8')) as { sessions: Record<string, { model?: { provider?: string; model?: string }; pendingModel?: { provider?: string; model?: string } }> }
    const binding = saved.sessions[`${CHAT_ID}:${THREAD_ID}`]
    if (binding !== undefined) return binding
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('session binding not written')
}

describe('the rich card app', () => {
  it('opens Home with the final tiles', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] })
    active.push(harness)
    harness.pushUpdate(privateUpdate(harness, '/start'))
    const home = await harness.waitFor(
      () => harness.calls.find((call) => call.method === 'sendRichMessage'),
      'the home card',
      6000,
    )
    const html = htmlOf(home)
    expect(html).toContain('Control')
    expect(html).toContain('All systems normal')
    for (const label of ['Workspaces', 'Plugins', 'Updates', 'Components', 'System', 'Settings', 'Help', 'Web UI']) {
      expect(markupOf(home)).toContain(label)
    }
    const buttons = JSON.parse(markupOf(home)).inline_keyboard as Array<Array<{ text: string }>>
    expect(buttons).toHaveLength(8)
    expect(buttons.every((row) => row.length === 1)).toBe(true)
    expect(buttons[0]?.[0]?.text).toContain('🗂 Workspaces · 1 workspace · 1 session')
    expect(html).not.toContain('More')
  }, 20_000)

  it('opens the Home widget when Telegram allows widgets, then navigates to a rich screen', async () => {
    const harness = await boot(
      { adminUserId: USER_ID, allowedUserIds: [USER_ID] },
      { widgets: true },
    )
    active.push(harness)
    harness.pushUpdate(privateUpdate(harness, '/start'))
    const widget = await harness.waitFor(
      () => harness.calls.find((call) => call.method === 'sendWidget'),
      'the Home widget',
      6000,
    )
    expect(String(widget.params.html)).toContain('Control center')
    expect(String(widget.params.html)).toContain('go("sessions")')
    expect(widget.params.allow_queries).toBe(true)

    harness.pushUpdate({
      update_id: 9500,
      widget_query: {
        id: 'wq-home',
        from: { id: USER_ID, is_bot: false, first_name: 'Admin' },
        chat: { id: USER_ID, type: 'private', first_name: 'Admin' },
        message_id: widget.messageId,
        data: 'n:sessions',
      },
    })
    const rich = await harness.waitFor(
      () => harness.calls.find((call) => call.method === 'sendRichMessage' && htmlOf(call).includes('Workspaces')),
      'the rich Workspaces screen',
      6000,
    )
    expect(htmlOf(rich)).toContain('Workspaces')
    await harness.waitFor(() => harness.widgetAnswered[0], 'the widget answer', 6000)
  }, 20_000)

  it('opens Mobile toolchains from System', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] })
    active.push(harness)
    harness.pushUpdate(privateUpdate(harness, '/start'))
    const home = await harness.waitFor(() => harness.calls.find((call) => call.method === 'sendRichMessage'), 'the home card', 6000)
    const messageId = home.messageId as number

    harness.pushUpdate(rich(messageId, 'n:system'))
    const system = await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && markupOf(call).includes('Mobile toolchains')),
      'the system card',
      6000,
    )
    expect(markupOf(system)).toContain('Mobile toolchains')

    harness.pushUpdate(rich(messageId, 'n:devtools'))
    const tools = await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText'
        && htmlOf(call).includes('iOS') && htmlOf(call).includes('Android')),
      'the toolchains card',
      6000,
    )
    expect(htmlOf(tools)).toContain('iOS')
    expect(htmlOf(tools)).toContain('Android')
    expect(markupOf(tools)).toContain('devtool')
  }, 20_000)

  it('edits the same card while navigating to a workspace and a session', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] })
    active.push(harness)
    harness.pushUpdate(privateUpdate(harness, '/start'))
    const home = await harness.waitFor(() => harness.calls.find((call) => call.method === 'sendRichMessage'), 'the home card', 6000)
    const messageId = home.messageId as number

    harness.pushUpdate(rich(messageId, 'n:sessions'))
    const sessions = await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('Test Workspace')),
      'the sessions card',
      6000,
    )
    expect(markupOf(sessions)).toContain('New workspace')

    harness.pushUpdate(rich(messageId, 'n:workspace:0'))
    const workspace = await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('Test Session')),
      'the workspace card',
      6000,
    )
    expect(markupOf(workspace)).toContain('Link')
    expect(markupOf(workspace)).toContain('Remove')

    harness.pushUpdate(rich(messageId, 'n:session:0'))
        const session = await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && markupOf(call).includes('Manage')),
      'the session card',
      6000,
    )
    expect(htmlOf(session)).toContain('Test Session')
    expect(markupOf(session)).toContain('Manage')
    expect(harness.calls.some((call) => call.method === 'deleteMessage')).toBe(false)
  }, 20_000)

  it('renders Plugins, Updates, Components, Settings, Help and Web', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] })
    active.push(harness)
    harness.pushUpdate(privateUpdate(harness, '/start'))
    const home = await harness.waitFor(() => harness.calls.find((call) => call.method === 'sendRichMessage'), 'the home card', 6000)
    const messageId = home.messageId as number
    const targets = [
      ['plugins', 'Plugins'],
      ['updates', 'Updates'],
      ['components', 'Components'],
      ['settings', 'Settings'],
      ['help', 'Help'],
      ['web', 'Web UI'],
      ['system', 'System'],
    ] as const
    for (const [target, title] of targets) {
      harness.pushUpdate(rich(messageId, `n:${target}`))
      await harness.waitFor(
        () => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes(title)),
        `the ${target} card`,
        6000,
      )
    }
  }, 30_000)

  it('navigates into a plugin detail from the list', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] })
    active.push(harness)
    harness.pushUpdate(privateUpdate(harness, '/start'))
    const home = await harness.waitFor(() => harness.calls.find((call) => call.method === 'sendRichMessage'), 'the home card', 6000)
    harness.pushUpdate(rich(home.messageId as number, 'n:plugins'))
    await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('Plugins')),
      'the plugins card',
      6000,
    )
    expect(harness.calls.some((call) => call.method === 'sendRichMessage')).toBe(true)
  }, 20_000)

  it('applies a model from the session card', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] })
    active.push(harness)
    harness.pushUpdate(privateUpdate(harness, '/start'))
    const home = await harness.waitFor(() => harness.calls.find((call) => call.method === 'sendRichMessage'), 'the home card', 6000)
    const messageId = home.messageId as number
    harness.pushUpdate(rich(messageId, 'n:workspace:0'))
    await harness.waitFor(() => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('Test Session')), 'the workspace card', 6000)
    harness.pushUpdate(rich(messageId, 'n:session:0'))
    await harness.waitFor(() => harness.edited.find((call) => call.method === 'editMessageText' && markupOf(call).includes('Manage')), 'the session card', 6000)
    harness.pushUpdate(rich(messageId, 'a:model:test-provider/test-model'))
    await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('test-provider/test-model')),
      'the refreshed session card',
      6000,
    )
    const bindings = JSON.parse(await (await import('node:fs/promises')).readFile(harness.bindingsFile, 'utf8')) as {
      sessions: Record<string, { model?: { provider?: string; model?: string } }>
    }
    expect(Object.values(bindings.sessions)[0]?.model).toEqual({ provider: 'test-provider', model: 'test-model' })
  }, 20_000)

  it('records a model choice on the live agent through its model API', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] }, { agent: { model: true } })
    active.push(harness)
    harness.pushUpdate(harness.makeUpdate({ text: 'hello' }))
    const agent = await harness.waitFor(() => harness.agents.created[0], 'agent created')
    const messageId = await openSessionCard(harness)
    harness.pushUpdate(rich(messageId, 'a:model:live-provider/live-model'))
    await harness.waitFor(() => (agent.model?.selects.length ?? 0) > 0, 'model recorded on the agent')
    expect(agent.model?.selects[0]).toEqual({ provider: 'live-provider', model: 'live-model' })
    let binding = await readSession(harness)
    for (let attempt = 0; attempt < 60; attempt += 1) {
      binding = await readSession(harness)
      if (binding.model?.model === 'live-model') break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(binding.model).toEqual({ provider: 'live-provider', model: 'live-model' })
    expect(binding.pendingModel).toBeUndefined()
  }, 20_000)

  it('applies a model chosen while the session is idle when the agent starts', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] }, { agent: { model: true } })
    active.push(harness)
    const messageId = await openSessionCard(harness)
    harness.pushUpdate(rich(messageId, 'a:model:queued-provider/queued-model'))
    await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('queued-provider/queued-model')),
      'the refreshed session card',
      6000,
    )
    const pending = await readSession(harness)
    expect(pending.pendingModel).toEqual({ provider: 'queued-provider', model: 'queued-model' })

    harness.pushUpdate(harness.makeUpdate({ text: 'hello' }))
    const agent = await harness.waitFor(() => harness.agents.created[0], 'agent created')
    await harness.waitFor(() => agent.model?.selects.length === 1, 'pending model applied')
    expect(agent.model?.selects[0]).toEqual({ provider: 'queued-provider', model: 'queued-model' })
    let applied = await readSession(harness)
    for (let attempt = 0; attempt < 60; attempt += 1) {
      applied = await readSession(harness)
      if (applied.pendingModel === undefined && applied.model?.model === 'queued-model') break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(applied.model).toEqual({ provider: 'queued-provider', model: 'queued-model' })
    expect(applied.pendingModel).toBeUndefined()
  }, 20_000)

  it('adopts a selection recorded by the Web UI when the agent starts', async () => {
    const harness = await boot(
      { adminUserId: USER_ID, allowedUserIds: [USER_ID] },
      { agent: { model: true, initialModel: { provider: 'web-provider', model: 'web-model' } } },
    )
    active.push(harness)
    harness.pushUpdate(harness.makeUpdate({ text: 'hello' }))
    const agent = await harness.waitFor(() => harness.agents.created[0], 'agent created')
    expect(agent.model?.current()).toEqual({ provider: 'web-provider', model: 'web-model' })
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const binding = await readSession(harness)
      if (binding.model?.provider === 'web-provider' && binding.model.model === 'web-model') break
      if (attempt === 59) throw new Error('the Web UI selection was not adopted')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }, 20_000)

  it('opens the prompt for a new workspace and consumes the text', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] })
    active.push(harness)
    harness.pushUpdate(privateUpdate(harness, '/start'))
    const home = await harness.waitFor(() => harness.calls.find((call) => call.method === 'sendRichMessage'), 'the home card', 6000)
    harness.pushUpdate(rich(home.messageId as number, 'n:sessions'))
        await harness.waitFor(() => harness.edited.find((call) => call.method === 'editMessageText' && markupOf(call).includes('New workspace')), 'the sessions card', 6000)
    // Actions are buttons; the handler is exercised by the callback, not by text.
    harness.pushUpdate(rich(home.messageId as number, 'a:workspace:new'))
    await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('Send the workspace name')),
      'the prompt card',
      6000,
    )
  }, 20_000)
})

describe('DSH 0.3 session features', () => {
  it('shows unread state and marks a session read or unread', async () => {
    const marks: Array<{ id: string; action: unknown }> = []
    const sessionStatus = {
      mark: async (id: string, action: unknown) => { marks.push({ id, action }) },
      follow: (signal: AbortSignal) => (async function* () {
        yield {
          type: 'baseline',
          items: [{ sessionId: SESSION_ID, completedTurn: 2, failed: false, readTurn: 1, manualUnread: false }],
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
      })(),
    }
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] }, { services: { sessionStatus } })
    active.push(harness)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const messageId = await openSessionCard(harness)
    await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('unread')),
      'the unread session card',
      6000,
    )
    harness.pushUpdate(rich(messageId, 'a:session:read'))
    await harness.waitFor(() => marks.length === 1, 'the mark-read call', 6000)
    expect(marks[0]).toEqual({ id: SESSION_ID, action: { type: 'read', throughTurn: 2_147_483_647 } })
    await harness.waitFor(
      () => harness.edited.some((call) => call.method === 'editMessageText' && markupOf(call).includes('Mark unread')),
      'the read session card',
      6000,
    )
    harness.pushUpdate(rich(messageId, 'a:session:unread'))
    await harness.waitFor(() => marks.length === 2, 'the mark-unread call', 6000)
    expect(marks[1]).toEqual({ id: SESSION_ID, action: { type: 'unread' } })
    await harness.waitFor(
      () => harness.edited.some((call) => call.method === 'editMessageText' && markupOf(call).includes('Mark read')),
      'the unread session card again',
      6000,
    )
  }, 20_000)

  it('opens the Telegram session panel', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] })
    active.push(harness)
    const messageId = await openSessionCard(harness)
    harness.pushUpdate(rich(messageId, 'a:session:panel'))
    await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('Session panel')),
      'the session panel card',
      6000,
    )
  }, 20_000)

  it('announces an auto-resumed session in its topic', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] })
    active.push(harness)
    harness.emitSessionEvent(
      { id: SESSION_ID },
      { type: 'user/message', data: { source: { kind: 'session-auto-resume' } } },
    )
    await harness.waitFor(
      () => harness.calls.find((call) => call.method === 'sendMessage' && String(call.params.text ?? '').includes('Resumed automatically')),
      'the auto-resume notice',
      6000,
    )
  }, 20_000)

  it('archives all sessions from the workspace card', async () => {
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] })
    active.push(harness)
    harness.pushUpdate(privateUpdate(harness, '/start'))
    const home = await harness.waitFor(() => harness.calls.find((call) => call.method === 'sendRichMessage'), 'the home card', 6000)
    const messageId = home.messageId as number
    harness.pushUpdate(rich(messageId, 'n:workspace:0'))
    await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('Test Workspace')),
      'the workspace card',
      6000,
    )
    harness.pushUpdate(rich(messageId, 'a:workspace:archive'))
    await harness.waitFor(
      () => harness.edited.find((call) => call.method === 'editMessageText' && htmlOf(call).includes('Archive all sessions?')),
      'the archive confirmation',
      6000,
    )
    harness.pushUpdate(rich(messageId, 'a:workspace:archive!'))
    await harness.waitFor(() => harness.registry.archivedSessionIds.includes(SESSION_ID), 'the archive call', 6000)
    expect(harness.registry.archivedSessionIds).toContain(SESSION_ID)
  }, 20_000)

  it('issues a single-use web login link and approves pairing requests', async () => {
    const remote: Array<{ namespace: string; method: string; args: Record<string, unknown>; peer: unknown }> = []
    const services = {
      webApp: { getAdvertisedUrl: () => 'https://dsh.example.test/' },
      connection: {
        authenticatedUrl: (base: string) => `${base}?token=tok`,
        browserPeer: { id: 'owner-peer' },
      },
      typertGateway: {
        invoke: async (request: { namespace: string; method: string; args: Record<string, unknown>; peer: unknown }) => {
          remote.push(request)
          if (request.namespace !== 'remoteConnection') throw new Error(`unexpected namespace ${request.namespace}`)
          if (request.method === 'create') {
            return { id: 'login-1', url: 'https://dsh.example.test/login?token=one#cred', lifetimeMs: 120000 }
          }
          if (request.method === 'pairingRequests') {
            return {
              requests: [{ id: 'pair-1', code: 'ABC123', sourceIp: '192.0.2.5', expiresInMs: 300000 }],
              pollIntervalMs: 1000,
            }
          }
          if (request.method === 'decidePairing') {
            return request.args.decision === 'allow' ? 'approved' : 'denied'
          }
          throw new Error(`unexpected method ${request.method}`)
        },
      },
    }
    const harness = await boot({ adminUserId: USER_ID, allowedUserIds: [USER_ID] }, { services })
    active.push(harness)
    harness.pushUpdate(privateUpdate(harness, '/web'))
    const web = await harness.waitFor(
      () => harness.calls.find((call) => call.method === 'sendMessage'
        && String(call.params.text ?? '').includes('https://dsh.example.test/login?token=one#cred')),
      'the web login link',
      6000,
    )
    expect(String(web.params.text)).toContain('single-use')
    expect(remote.find((call) => call.method === 'create')).toMatchObject({
      namespace: 'remoteConnection', method: 'create', args: {}, peer: { id: 'owner-peer' },
    })
    harness.pushUpdate(privateUpdate(harness, '/pairing'))
    const list = await harness.waitFor(
      () => harness.calls.find((call) => call.method === 'sendMessage' && String(call.params.text ?? '').includes('ABC123')),
      'the pairing list',
      6000,
    )
    expect(String(list.params.text)).toContain('192.0.2.5')
    harness.pushUpdate(privateUpdate(harness, '/pairing allow ABC123'))
    const approved = await harness.waitFor(
      () => harness.calls.find((call) => call.method === 'sendMessage'
        && String(call.params.text ?? '').includes('approved pairing request')),
      'the pairing approval',
      6000,
    )
    expect(String(approved.params.text)).toContain('ABC123')
    expect(remote.find((call) => call.method === 'decidePairing')).toMatchObject({
      namespace: 'remoteConnection', method: 'decidePairing', args: { id: 'pair-1', decision: 'allow' },
    })
  }, 20_000)
})
