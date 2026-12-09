import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AdminService, AdminNotFoundError, AdminValidationError } from './service.js'

function row(overrides: Record<string, unknown> = {}) {
  return { id: 'd1', code: 'dept-tech', name: '技术部', is_active: true, created_at: '2026-09-18T00:00:00.000Z', updated_at: '2026-09-18T00:00:00.000Z', ...overrides }
}

describe('AdminService departments', () => {
  it('lists active departments for selectors', async () => {
    const pool = { query: async (sql: string) => ({ rows: sql.includes('is_active = true') ? [row()] : [] }) } as never
    const departments = await new AdminService(pool).listDepartments(true)
    assert.deepEqual(departments[0], { id: 'd1', code: 'dept-tech', name: '技术部', isActive: true, createdAt: '2026-09-18T00:00:00.000Z', updatedAt: '2026-09-18T00:00:00.000Z' })
  })

  it('scopes department listing to the selected enterprise', async () => {
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const calls: Array<{ sql: string; values?: unknown[] }> = []
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, ...(values === undefined ? {} : { values }) })
        return { rows: [row()] }
      },
    } as never

    const departments = await new AdminService(pool, organizationId).listDepartments(false)

    assert.equal(departments[0]?.name, '技术部')
    assert.match(calls[0]?.sql ?? '', /WHERE organization_id = \$1::uuid/u)
    assert.doesNotMatch(calls[0]?.sql ?? '', /is_active = true/u)
    assert.deepEqual(calls[0]?.values, [organizationId])
  })

  it('creates a department from its name with a generated unique code', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = []
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, ...(values === undefined ? {} : { values }) })
        if (sql.startsWith('INSERT INTO departments')) return { rows: [row({ code: values?.[0], name: values?.[1] })] }
        return { rows: [] }
      },
    } as never
    const service = new AdminService(pool)
    const created = await service.createDepartment({ name: ' 运营部 ' }, 'admin-1', 'req-1')
    assert.match(created.code, /^dept-[0-9a-f]{12}$/)
    assert.equal(created.name, '运营部')
    const insert = calls.find((call) => call.sql.startsWith('INSERT INTO departments'))
    assert.deepEqual(insert?.values?.slice(0, 2), [created.code, '运营部'])
    await assert.rejects(() => service.createDepartment({ name: ' ' }, 'admin-1'), AdminValidationError)
  })

  it('retries department code generation after a unique-key collision', async () => {
    let attempts = 0
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        if (!sql.startsWith('INSERT INTO departments')) return { rows: [] }
        attempts += 1
        if (attempts === 1) throw Object.assign(new Error('duplicate'), { code: '23505' })
        return { rows: [row({ code: values?.[0], name: values?.[1] })] }
      },
    } as never
    const created = await new AdminService(pool).createDepartment({ name: '运营部' }, 'admin-1')
    assert.equal(attempts, 2)
    assert.match(created.code, /^dept-[0-9a-f]{12}$/)
  })

  it('renames and deactivates without changing the stable code', async () => {
    const pool = { query: async (sql: string) => ({ rows: [row({ name: sql.includes('UPDATE departments') ? '研发部' : '技术部', is_active: false })] }) } as never
    const result = await new AdminService(pool).updateDepartment('d1', { name: '研发部', isActive: false }, 'admin-1')
    assert.equal(result.code, 'dept-tech')
    assert.equal(result.name, '研发部')
    assert.equal(result.isActive, false)
  })

  it('physically deletes an unreferenced department and audits it', async () => {
    const calls: { sql: string; values?: unknown[] | undefined }[] = []
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values })
        if (sql.startsWith('SELECT id, code, name, is_active')) return { rows: [row({ code: 'dept-qa', name: '质量部' })] }
        if (sql.includes('FROM users WHERE department_id')) return { rows: [{ users: 0, members: 0, invitations: 0, requests: 0, jobs: 0, children: 0 }] }
        if (sql.includes('FROM department_approval_policies')) return { rows: [{ count: 2 }] }
        return { rows: [] }
      },
    } as never
    const result = await new AdminService(pool).deleteDepartment('d1', 'admin-1', 'req-1')
    assert.deepEqual(result, { id: 'd1', code: 'dept-qa', name: '质量部', removedApprovalPolicies: 2 })
    const deletion = calls.find((call) => call.sql.startsWith('DELETE FROM departments'))
    assert.ok(deletion, 'expected a physical DELETE on departments')
    assert.deepEqual(deletion.values, ['d1'])
    const audit = calls.find((call) => call.sql.includes('INSERT INTO audit_logs'))
    assert.equal(audit?.values?.[1], 'admin.department.delete')
    assert.deepEqual(audit?.values?.[5], JSON.stringify({ code: 'dept-qa', name: '质量部', removedApprovalPolicies: 2 }))
  })

  it('refuses physical deletion while users, requests, jobs or child departments still reference it', async () => {
    const calls: { sql: string }[] = []
    const pool = {
      query: async (sql: string) => {
        calls.push({ sql })
        if (sql.startsWith('SELECT id, code, name, is_active')) return { rows: [row({ code: 'dept-tech', name: '技术部' })] }
        return { rows: [{ users: 2, members: 1, invitations: 2, requests: 1, jobs: 3, children: 1 }] }
      },
    } as never
    await assert.rejects(
      () => new AdminService(pool).deleteDepartment('d1', 'admin-1'),
      (error: unknown) =>
        error instanceof AdminValidationError &&
        /2 个用户/.test((error as Error).message) &&
        /1 个企业成员/.test((error as Error).message) &&
        /2 个待接受邀请/.test((error as Error).message) &&
        /1 个招聘需求/.test((error as Error).message) &&
        /3 个岗位/.test((error as Error).message) &&
        /1 个子部门/.test((error as Error).message)
    )
    assert.equal(calls.some((call) => call.sql.startsWith('DELETE FROM departments')), false)
  })

  it('reports a missing department instead of deleting nothing', async () => {
    const pool = { query: async () => ({ rows: [] }) } as never
    await assert.rejects(() => new AdminService(pool).deleteDepartment('missing', 'admin-1'), AdminNotFoundError)
  })

  it('deletes an unreferenced enterprise department with tenant-scoped SQL', async () => {
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const calls: Array<{ sql: string; values?: unknown[] }> = []
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, ...(values === undefined ? {} : { values }) })
        if (sql.startsWith('SELECT id, code, name, is_active')) return { rows: [row()] }
        if (sql.includes('FROM users u')) return { rows: [{ users: 0, members: 0, invitations: 0, requests: 0, jobs: 0, children: 0 }] }
        if (sql.includes('FROM department_approval_policies')) return { rows: [{ count: 0 }] }
        return { rows: [] }
      },
    } as never

    await new AdminService(pool, organizationId).deleteDepartment('d1', 'member-1')

    const blockers = calls.find((call) => call.sql.includes('FROM users u'))
    assert.match(blockers?.sql ?? '', /organization_members/u)
    assert.match(blockers?.sql ?? '', /organization_invitations/u)
    assert.deepEqual(blockers?.values, ['d1', organizationId])
    const deletion = calls.find((call) => call.sql.startsWith('DELETE FROM departments'))
    assert.match(deletion?.sql ?? '', /organization_id = \$2::uuid/u)
    assert.deepEqual(deletion?.values, ['d1', organizationId])
  })

  it('returns not found when updating or deleting a department from another enterprise', async () => {
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const calls: Array<{ sql: string; values?: unknown[] }> = []
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, ...(values === undefined ? {} : { values }) })
        return { rows: [] }
      },
    } as never
    const service = new AdminService(pool, organizationId)

    await assert.rejects(() => service.updateDepartment('other-department', { name: '越权改名' }, 'member-1'), AdminNotFoundError)
    await assert.rejects(() => service.deleteDepartment('other-department', 'member-1'), AdminNotFoundError)

    assert.equal(calls.length, 2)
    for (const call of calls) {
      assert.match(call.sql, /id = \$1 AND organization_id = \$2::uuid/u)
      assert.deepEqual(call.values, ['other-department', organizationId])
    }
  })
})

describe('AdminService settings transaction', () => {
  it('rejects malformed bodies, unknown keys and invalid values before opening a transaction', async () => {
    const service = new AdminService({ connect: () => { throw new Error('must not connect') } } as never)
    for (const patch of [null, [], {}, { unknown: true }, { 'runtime.worker.concurrency': '5' },
      { 'runtime.worker.concurrency': 21 }, { 'runtime.worker.concurrency': 1.5 },
      { 'runtime.channel_connection_management': 'true' }, { 'runtime.ocr_service_url': 'file:///tmp' },
      { 'runtime.ocr_service_url': 'https://user:password@example.com' },
      { 'runtime.auth_mfa_exempt_emails': 'invalid' }, { 'runtime.semantic_role_review_organizations': 'invalid' },
      { 'platform_runtime:auth_security': {} }, { recruitment_reports_enabled: 'true' }]) {
      await assert.rejects(service.updateSettings(patch as never, 'admin'), AdminValidationError)
    }
  })
  it('rolls back dependent settings using the saved database snapshot', async () => {
    const calls: string[] = []
    const service = new AdminService({ connect: async () => ({
      query: async (sql: string) => {
        calls.push(sql)
        return { rows: sql.startsWith('SELECT key, value') ? [
          { key: 'runtime.worker.poll_postgres', value: true },
          { key: 'runtime.worker.lease_duration_ms', value: 1000 },
        ] : [] }
      }, release() {},
    }) } as never)
    await assert.rejects(service.updateSettings({ 'runtime.worker.poll_postgres': true }, 'admin'), /不能少于 330000/)
    assert.equal(calls.at(-1), 'ROLLBACK')
    assert.equal(calls.includes('COMMIT'), false)
    assert.ok(calls.some(sql => sql.includes('pg_advisory_xact_lock')))
  })
  it('refuses to enable human verification without an encrypted server credential', async () => {
    const calls: string[] = []
    const service = new AdminService({ connect: async () => ({
      query: async (sql: string) => {
        calls.push(sql)
        return { rows: sql.startsWith('SELECT key, value') ? [
          { key: 'runtime.turnstile_enabled', value: true },
          { key: 'runtime.turnstile_site_key', value: 'site-key' },
        ] : [] }
      }, release() {},
    }) } as never)
    await assert.rejects(service.updateSettings({ 'runtime.turnstile_enabled': true }, 'admin'), /服务端密钥/)
    assert.equal(calls.at(-1), 'ROLLBACK')
    assert.equal(calls.includes('COMMIT'), false)
  })
  for (const failure of [undefined, 'audit', 'read'] as const) {
    it(`returns its transactional snapshot or rolls back before commit: ${failure ?? 'success'}`, async () => {
      const calls: string[] = []
      let released = false
      const pool = {
        query: async () => { throw new Error('pool unavailable after commit') },
        connect: async () => ({
          query: async (sql: string) => {
            calls.push(sql)
            if (failure === 'audit' && sql.includes('INSERT INTO audit_logs')) throw new Error('audit failure')
            if (sql.startsWith('SELECT key, value')) {
              if (failure === 'read') throw new Error('read failure')
              return { rows: [{ key: 'runtime.idempotency_enabled', value: true }] }
            }
            return { rows: [] }
          },
          release: () => { released = true },
        }),
      } as never
      const saving = new AdminService(pool).updateSettings({ 'runtime.idempotency_enabled': true }, 'admin')
      if (failure) {
        await assert.rejects(saving, new RegExp(failure + ' failure'))
        assert.equal(calls.includes('COMMIT'), false)
        assert.equal(calls.at(-1), 'ROLLBACK')
      } else {
        assert.deepEqual(await saving, { 'runtime.idempotency_enabled': true })
        assert.equal(calls.at(-1), 'COMMIT')
      }
      assert.equal(released, true)
    })
  }
})

describe('AdminService recruitment reports setting', () => {
  it('defaults to disabled when no setting has been saved', async () => {
    const pool = { query: async () => ({ rows: [] }) } as never
    assert.equal(await new AdminService(pool).getRecruitmentReportsEnabled(), false)
  })

  it('reads only the persisted boolean true value as enabled', async () => {
    const pool = { query: async () => ({ rows: [{ value: true }] }) } as never
    assert.equal(await new AdminService(pool).getRecruitmentReportsEnabled(), true)
  })
})

describe('AdminService interviewer options', () => {
  it('lists every active member in the current workspace', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = []
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, ...(values === undefined ? {} : { values }) })
        return {
          rows: [{
            id: '11111111-1111-4111-8111-111111111111',
            display_name: '林晓',
            email: 'lin@example.com',
            department_code: 'dept-tech',
          }],
        }
      },
    } as never

    const result = await new AdminService(pool).listInterviewerOptions('22222222-2222-4222-8222-222222222222')

    assert.deepEqual(result, [{
      id: '11111111-1111-4111-8111-111111111111',
      displayName: '林晓',
      email: 'lin@example.com',
      departmentCode: 'dept-tech',
    }])
    assert.match(calls[0]?.sql ?? '', /is_active = true/u)
    assert.doesNotMatch(calls[0]?.sql ?? '', /password_hash/u)
    assert.match(calls[0]?.sql ?? '', /m.organization_id = \$1::uuid/u)
    assert.doesNotMatch(calls[0]?.sql ?? '', /r\.code IN \('hr_admin', 'hiring_manager', 'admin'\)/u)
    assert.deepEqual(calls[0]?.values, ['22222222-2222-4222-8222-222222222222'])
    assert.deepEqual(await new AdminService(pool).listInterviewerOptions(), [])
    assert.equal(calls.length, 1)
  })
})
