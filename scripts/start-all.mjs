import { control } from './runtime-control.mjs'
import { startSourceRuntime } from './start-source.mjs'

try {
  const args = process.argv.slice(2)
  const result = args.includes('--release')
    ? await control(args.includes('--dry-run') ? 'doctor' : 'start', { args })
    : await startSourceRuntime({ args })
  console.log(JSON.stringify(result, null, 2))
  if (!result.ready) process.exitCode = 1
} catch (error) { console.error(error.message); process.exitCode = 1 }
