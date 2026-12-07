/**
 * A workspace created in the Web UI exists in the runtime registry but not in
 * `bindings.json`. The bot must adopt it so `/workspaces` lists it and `/bind`
 * can name it; otherwise Telegram knows only the workspaces it created itself.
 */

import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FakeRegistry, boot, callText, makeBindings, CHAT_ID, WORKSPACE_ID, type Harness } from './harness.js'

const active: Harness[] = []
const EXTRA_ID = 'ws-new-1'

afterEach(async () => {
  while (active.length > 0) {
    const harness = active.pop()
    if (harness !== undefined) await harness.dispose()
  }
})

interface State {
  workspaces: Record<string, { chatId: number; path: string; title: string }>
}

const stateOf = async (harness: Harness): Promise<State> =>
  JSON.parse(await readFile(harness.bindingsFile, 'utf8')) as State

const privateUpdate = (harness: Harness, text: string) => harness.makeUpdate({
  text,
  chatId: 42,
  userId: 42,
  threadId: 0,
  extra: { chat: { id: 42, type: 'private' }, is_topic_message: false, message_thread_id: undefined },
})

describe('workspaces created outside the bot', () => {
  it('adopts a runtime workspace at boot and lists it with a link', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-discover-'))
    const workspaceRoot = join(dir, 'workspace')
    const extraPath = join(dir, 'carwatch')
    const registry = new FakeRegistry(WORKSPACE_ID, workspaceRoot)
    const extra = await registry.create(extraPath, 'carwatch')
    extra.sessionIds.push('session-web-1')
    const harness = await boot({ workspaceRoot }, { dir, bindings: makeBindings(workspaceRoot), registry })
    active.push(harness)

    // Startup discovery runs before the poll loop: the binding is on disk.
    const afterBoot = await stateOf(harness)
    expect(afterBoot.workspaces[EXTRA_ID]).toMatchObject({ chatId: 0, title: 'carwatch', path: extraPath })

    await harness.waitFor(() => harness.calls.some((call) => call.method === 'getMe'), 'getMe for the link', 4000)
    harness.pushUpdate(privateUpdate(harness, '/workspaces'))
    const reply = await harness.waitFor(
      () => harness.sent.find((call) => callText(call).includes('carwatch')),
      'the workspaces list with the imported workspace',
      6000,
    )
    const text = callText(reply)
    expect(text).toContain('1 session(s)')
    expect(text).toContain('no group')
    expect(text).toContain('startgroup=')
  }, 20_000)

  it('lets /bind attach the adopted workspace to a group', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-discover-bind-'))
    const workspaceRoot = join(dir, 'workspace')
    const extraPath = join(dir, 'carwatch')
    const registry = new FakeRegistry(WORKSPACE_ID, workspaceRoot)
    await registry.create(extraPath, 'carwatch')
    const harness = await boot({ workspaceRoot }, { dir, bindings: makeBindings(workspaceRoot), registry })
    active.push(harness)

    harness.pushUpdate(harness.makeUpdate({ text: '/bind carwatch', chatId: CHAT_ID, threadId: 0 }))
    const dashboard = await harness.waitFor(
      () => harness.sent.find((call) => callText(call).includes('2 workspaces')),
      'the group dashboard after binding the adopted workspace',
      6000,
    )
    expect(callText(dashboard)).toContain('carwatch')
    const state = await stateOf(harness)
    expect(state.workspaces[EXTRA_ID]?.chatId).toBe(CHAT_ID)
    expect(state.workspaces[WORKSPACE_ID]?.chatId).toBe(CHAT_ID)
  }, 20_000)
})
