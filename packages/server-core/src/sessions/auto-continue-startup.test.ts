import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Sessions load in the background after initialize() returns (sessionsGate). The auto-continues read
// the loaded sessions, so they must follow that load: run from initialize() itself they find an
// empty map and silently continue nothing. auto-continue.test.ts calls them directly and can't tell.
it('initialize() continues what the last run left behind once the sessions are loaded', () => {
  // Config paths are captured at import time: a subprocess keeps them off the user's own config.
  const configDir = mkdtempSync(join(tmpdir(), 'auto-continue-startup-'))
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict'
      import { join } from 'node:path'
      import { addWorkspace, saveConfig, setAutoContinueAfterLimitReset, setAutoContinueAfterRestart } from '@craft-agent/shared/config'
      import { SessionManager } from './packages/server-core/src/sessions/SessionManager.ts'

      saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
      const workspace = addWorkspace({ name: 'Test', rootPath: join(process.env.CRAFT_CONFIG_DIR, 'workspace') })
      setAutoContinueAfterLimitReset(true)
      setAutoContinueAfterRestart(true)

      // The last run: one session cut off after the user's message, one waiting for a quota reset
      const before = new SessionManager()
      const seed = async (messages, fields = {}) => {
        const { id } = await before.createSession(workspace.id)
        const managed = before.sessions.get(id)
        Object.assign(managed, { messagesLoaded: true, lastMessageAt: Date.now(), lastMessageRole: messages.at(-1).role, ...fields })
        managed.messages = messages.map((m, i) => ({ id: id + '-' + i, timestamp: Date.now(), ...m }))
        before.persistSession(managed)
        return id
      }
      const cutOff = await seed([{ role: 'user', content: 'do it' }])
      const limited = await seed(
        [{ role: 'user', content: 'do it' }, { role: 'error', content: 'Rate limit reached', errorCode: 'rate_limited' }],
        { autoContinueAt: Date.now() + 3_600_000 },
      )
      await before.flushAllSessions()

      const sm = new SessionManager()
      const sent = []
      sm.sendMessage = async (id, _message, _a, _s, options) => { sent.push([id, options.continueTrigger]) }
      await sm.initialize()
      await sm.waitForSessionsLoaded()
      for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))

      assert.deepEqual(sent, [[cutOff, 'auto']])
      assert.deepEqual([...sm.autoContinueTimers.keys()], [limited])
      process.exit(0)
    `], {
      cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
      env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString() || result.stdout.toString())
    expect(result.exitCode).toBe(0)
  } finally {
    rmSync(configDir, { recursive: true, force: true })
  }
}, 30_000)
