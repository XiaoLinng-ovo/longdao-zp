import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const load = file => import(pathToFileURL(join(process.env.CHANNEL_EXECUTOR_RELEASE, 'apps/api/dist/src/integrations/channels/automation', file + '.js')).href)
const { desktopLoginOptions } = await load('desktop-login-child')
const { preflightDesktop, createDesktopBroker } = await load('desktop-broker')
const { readSecret } = await load('login-config')
await preflightDesktop(desktopLoginOptions(), false)
const broker = createDesktopBroker({ token: readSecret(process.env, 'CHANNEL_DESKTOP_TOKEN'), capacity: 2 })
await new Promise((yes, no) => { broker.server.once('error', no); broker.server.listen(4010, '127.0.0.1', yes) })
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void broker.close() })
console.log(JSON.stringify({ ready: true, localExecutionPolicy: true, host: '127.0.0.1', port: 4010 }))
