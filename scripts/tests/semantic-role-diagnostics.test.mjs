import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { parseRoleDiagnosticsArgs } from '../semantic-role-diagnostics.mjs'

const organization = '00000000-0000-0000-0000-00000000000a'
test('diagnostics require an explicit profile and tenant instead of falling back to business defaults', () => {
  const args = ['--env', resolve('tmp/test.env'), '--organization', organization]
  assert.equal(parseRoleDiagnosticsArgs(args).organizationId, organization)
  for (const invalid of [[], args.slice(0, 2), ['--env', 'relative.env', '--organization', organization], [...args, '--env', resolve('other.env')], ['--env', resolve('test.env'), '--organization', '*'], [...args, '--write', 'on']]) {
    assert.throws(() => parseRoleDiagnosticsArgs(invalid), /ROLE_DIAGNOSTICS_ARGS/u)
  }
  for (const key of ['__proto__', 'constructor', 'toString']) assert.throws(() => parseRoleDiagnosticsArgs([...args, key, 'x']), /ROLE_DIAGNOSTICS_ARGS/u)
})
