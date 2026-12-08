/**
 * `present` declares a finished file for the Web UI. Telegram should receive
 * the same file: into the bound topic, or into the workspace dashboard / the
 * control chat when the session has no topic of its own.
 */

import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { boot, makeBindings, CHAT_ID, SESSION_ID, THREAD_ID, WORKSPACE_ID, type Harness } from './harness.js'

const active: Harness[] = []

afterEach(async () => {
  while (active.length > 0) {
    const harness = active.pop()
    if (harness !== undefined) await harness.dispose()
  }
})

const presented = (harness: Harness, sessionId: string, cwd: string, path: string, turn = 4): void => {
  harness.emitSessionEvent(
    { id: sessionId, header: { cwd } } as never,
    {
      type: 'deliverables/presented',
      data: { turn, callId: 'call-present-1', files: [{ path, description: 'Debug APK (0.2.0-demo)' }] },
    } as never,
  )
}

describe('deliverables presented by the agent', () => {
  it('sends a presented file into the bound topic', async () => {
    const harness = await boot()
    active.push(harness)
    const dir = join(harness.workspaceRoot, 'dist')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'kaseta-0.2.0-demo.apk')
    await writeFile(file, Buffer.from('apk-bytes'))

    presented(harness, SESSION_ID, harness.workspaceRoot, file)
    const send = await harness.waitFor(
      () => harness.calls.find((call) => call.method === 'sendDocument'),
      'the APK upload',
      6000,
    )
    expect(send.params.chat_id).toBe(CHAT_ID)
    expect(send.params.message_thread_id).toBe(THREAD_ID)
    expect(send.params.document.name).toBe('kaseta-0.2.0-demo.apk')
    expect(send.params.document.size).toBe(9)
    expect(send.params.caption).toContain('Debug APK')
  }, 20_000)

  it('sends a web-only session file to the control chat', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-deliver-'))
    const workspaceRoot = join(dir, 'workspace')
    const otherPath = join(dir, 'kasetka.app')
    const seeded = makeBindings(workspaceRoot)
    seeded.controlChatId = 42
    seeded.workspaces['ws-kasetka'] = { chatId: 0, path: otherPath, title: 'kasetka.app' }
    const harness = await boot({ workspaceRoot }, { dir, bindings: seeded })
    active.push(harness)
    await mkdir(join(otherPath, 'dist'), { recursive: true })
    const file = join(otherPath, 'dist', 'kasetka-0.2.0-demo.apk')
    await writeFile(file, Buffer.from('apk-bytes'))

    presented(harness, 'web-session-1', otherPath, file)
    const send = await harness.waitFor(
      () => harness.calls.find((call) => call.method === 'sendDocument'),
      'the control-chat upload',
      6000,
    )
    expect(send.params.chat_id).toBe(42)
    expect(send.params.message_thread_id).toBeUndefined()
    expect(String(send.params.caption)).toContain('kasetka.app')
    expect(String(send.params.caption)).toContain('Debug APK')
  }, 20_000)

  it('does not send the same file twice in one turn', async () => {
    const harness = await boot()
    active.push(harness)
    const file = join(harness.workspaceRoot, 'once.bin')
    await writeFile(file, Buffer.from('x'))
    presented(harness, SESSION_ID, harness.workspaceRoot, file, 7)
    presented(harness, SESSION_ID, harness.workspaceRoot, file, 7)
    await harness.waitFor(() => harness.calls.some((call) => call.method === 'sendDocument'), 'the upload', 6000)
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(harness.calls.filter((call) => call.method === 'sendDocument')).toHaveLength(1)
    // A later turn may present a rebuilt file at the same path.
    presented(harness, SESSION_ID, harness.workspaceRoot, file, 8)
    await harness.waitFor(
      () => harness.calls.filter((call) => call.method === 'sendDocument').length === 2,
      'the later-turn upload',
      6000,
    )
  }, 20_000)

  it('refuses a file outside the workspace and says so', async () => {
    const harness = await boot()
    active.push(harness)
    presented(harness, SESSION_ID, harness.workspaceRoot, '/etc/hosts')
    const notice = await harness.waitFor(
      () => harness.sent.find((call) => callText(call).includes('outside workspace')),
      'the outside-workspace notice',
      6000,
    )
    expect(callText(notice)).toContain('outside workspace')
    expect(harness.calls.some((call) => call.method === 'sendDocument')).toBe(false)
  }, 20_000)
})

function callText(call: { params: Record<string, any> }): string {
  return typeof call.params.text === 'string' ? call.params.text : ''
}
