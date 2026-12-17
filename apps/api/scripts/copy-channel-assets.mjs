import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(root, 'src', 'integrations', 'channels', 'automation', 'boss-cli-qr.py')
const destination = join(root, 'dist', 'src', 'integrations', 'channels', 'automation', 'boss-cli-qr.py')
mkdirSync(dirname(destination), { recursive: true })
copyFileSync(source, destination)
