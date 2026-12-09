import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'
import { desktopLoginArguments, spawnDesktopLoginChild } from './desktop-login-child.js'

const options = { docker: 'docker', image: 'test-image', seccomp: '/trusted/seccomp.json' }
const script = `
const readline = require('node:readline');
let frame = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  let value = {};
  if (r.method === 'view') value = {sequence: ++frame, frameId: 'frame-' + frame, frame: {image: 'data:image/jpeg;base64,/9j/',width:1280,height:800}};
  if (r.method === 'act' && (r.sequence !== frame || r.frameId !== 'frame-' + frame)) throw Error('wrong frame');
  if (r.method === 'stop') value = {terminationConfirmed: true, profileArchive: r.capture ? 'eA==' : undefined};
  const output = JSON.stringify({id:r.id,ok:true,value})+'\\n';
  process.stdout.write(output.slice(0, 8)); process.stdout.write(output.slice(8));
  if (r.method === 'stop') process.stdin.destroy();
});`
test('desktop bridge maps private frames and waits for a clean process exit before acknowledging stop', async () => {
  const driver = spawnDesktopLoginChild(options, () => spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] }))
  try {
    await driver.request('init', { binding: { synthetic: true } })
    assert.equal(driver.hasExited?.(), false)
    assert.equal((await driver.request('view') as { state: string }).state, 'waiting_login')
    await driver.request('act', { action: { kind: 'click', x: 1, y: 2 } })
    await assert.rejects(driver.request('act', { action: { kind: 'click', x: 1, y: 2 } }))
    await driver.request('view')
    assert.deepEqual(await driver.request('stop', { capture: true }), { closed: true, profileArchive: 'eA==' })
    assert.equal(driver.hasExited?.(), true)
  } finally { driver.abandon() }
})
test('a nonzero desktop process exit never confirms profile persistence', async () => {
  const driver = spawnDesktopLoginChild(options, () => spawn(process.execPath, ['-e', script.replace('process.stdin.destroy()', 'process.exitCode = 7; process.stdin.destroy()')], { stdio: ['pipe', 'pipe', 'ignore'] }))
  try {
    await driver.request('init', { binding: {} })
    await assert.rejects(driver.request('stop', { capture: true }), { code: 'CHANNEL_DESKTOP_UNAVAILABLE' })
  } finally { driver.abandon() }
})
test('desktop container exposes no debugging or desktop ports and mounts no host account profile', () => {
  const args = desktopLoginArguments(options)
  assert.ok(args.includes('--read-only')); assert.ok(args.includes('ALL')); assert.ok(args.includes('no-new-privileges'))
  assert.ok(args.includes('--login'))
  assert.ok(!args.some(arg => /no-sandbox|privileged|SYS_ADMIN|unconfined|--publish|--volume|--mount|debugging/.test(arg)))
})
test('publication requires an explicit desktop capability and consumes any earlier input frame', async () => {
  const supportedScript = script.replace('let value = {};', 'let value = r.method === "init" ? {publicationProtocol:1} : {};')
  for (const supported of [false, true]) {
    const driver = spawnDesktopLoginChild(options, () => spawn(process.execPath, ['-e', supported ? supportedScript : script], { stdio: ['pipe', 'pipe', 'ignore'] }))
    try {
      const result = await driver.request('init', { binding: {} }) as { publicationProtocol?: number }
      assert.equal(result.publicationProtocol, supported ? 1 : undefined)
      await driver.request('view')
      if (supported) {
        await driver.request('publication', { command: { kind: 'prepare', content: {} } })
        await assert.rejects(driver.request('act', { action: { kind: 'click', x: 1, y: 2 } }))
      } else await assert.rejects(driver.request('publication', { command: { kind: 'prepare', content: {} } }))
      await driver.request('stop')
    } finally { driver.abandon() }
  }
})

test('desktop bridge preserves safe operation codes and retries only a not-ready screenshot', async () => {
  const driverScript = `
const readline = require('node:readline'); let views = 0;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const r=JSON.parse(line); let output;
 if(r.method==='init') output={id:r.id,ok:true,value:{publicationProtocol:1}};
 else if(r.method==='publication') output={id:r.id,ok:false,code:'PUBLICATION_CONTENT_INVALID'};
 else if(r.method==='view' && views++===0) output={id:r.id,ok:false,code:'DESKTOP_FRAME_NOT_READY'};
 else if(r.method==='view') output={id:r.id,ok:true,value:{sequence:1,frameId:'frame-1',frame:{image:'frame'}}};
 else if(r.method==='stop') output={id:r.id,ok:true,value:{terminationConfirmed:true}};
 process.stdout.write(JSON.stringify(output)+'\\n'); if(r.method==='stop') process.stdin.destroy();
});`
  const driver = spawnDesktopLoginChild(options, () => spawn(process.execPath, ['-e', driverScript], { stdio: ['pipe', 'pipe', 'ignore'] }))
  try {
    await driver.request('init', { binding: {} })
    await assert.rejects(driver.request('publication', { command: { kind: 'prepare', content: {} } }), { code: 'PUBLICATION_CONTENT_INVALID' })
    assert.equal((await driver.request('view') as { state: string }).state, 'waiting_login')
    await driver.request('stop')
  } finally { driver.abandon() }
})

test('desktop bridge preserves safe operation codes and retries only a not-ready screenshot', async () => {
  const driverScript = `
const readline = require('node:readline'); let views = 0;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const r=JSON.parse(line); let output;
 if(r.method==='init') output={id:r.id,ok:true,value:{publicationProtocol:1}};
 else if(r.method==='publication') output={id:r.id,ok:false,code:'PUBLICATION_CONTENT_INVALID'};
 else if(r.method==='view' && views++===0) output={id:r.id,ok:false,code:'DESKTOP_FRAME_NOT_READY'};
 else if(r.method==='view') output={id:r.id,ok:true,value:{sequence:1,frameId:'frame-1',frame:{image:'frame'}}};
 else if(r.method==='stop') { output={id:r.id,ok:true,value:{terminationConfirmed:true}}; }
 process.stdout.write(JSON.stringify(output)+'\\n'); if(r.method==='stop') process.stdin.destroy();
});`
  const driver = spawnDesktopLoginChild(options, () => spawn(process.execPath, ['-e', driverScript], { stdio: ['pipe', 'pipe', 'ignore'] }))
  try {
    await driver.request('init', { binding: {} })
    await assert.rejects(driver.request('publication', { command: { kind: 'prepare', content: {} } }), { code: 'PUBLICATION_CONTENT_INVALID' })
    assert.equal((await driver.request('view') as { state: string }).state, 'waiting_login')
    await driver.request('stop')
  } finally { driver.abandon() }
})
