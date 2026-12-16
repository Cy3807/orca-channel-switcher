import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { activateWorker, deactivate } from '../src/worker.ts'

export function workerFixture(
  onActivate?: (home: string, api: OrcaWorkerApi) => Promise<void>,
  env: NodeJS.ProcessEnv = {},
) {
  let home: string
  return {
    async default(api: OrcaWorkerApi) {
      home = await mkdtemp(join(tmpdir(), 'channel-switcher-test-'))
      await onActivate?.(home, api)
      await activateWorker(api, home, env)
    },
    async deactivate() {
      try {
        await deactivate()
      } finally {
        await rm(home, { recursive: true, force: true })
      }
    },
  }
}
