# PostgreSQL Runtime Settings

## Sources and Boundaries

Business settings live in `public.system_settings`. General policies use
`runtime.*` keys. Dedicated settings use `platform_runtime:*` records, with
public fields in `values` and AES-256-GCM encrypted credentials in
`secrets_ciphertext`. API, administrator operations and Worker read these records.

Infrastructure bootstrap values remain externally injected: PostgreSQL connection
parameters, encryption master keys, process ports, object-storage connections,
private executor transport and authentication signing keys. They cannot depend on
the database they are needed to connect to or decrypt. Applications do not load a
business `.env` file. Operators may inject infrastructure values through their
service manager or container orchestrator without any `.env` file.

Apply migrations `0127` through `0130` through the existing database maintenance
and release workflow before deploying this code. Preserve the original
`AI_CONFIG_ENCRYPTION_KEY` in a separate secret store from database backups. Legacy business environment
variables are not imported automatically and no longer override saved values.

## Repository and Backup Safety

- Database backups contain business records, audit data and encrypted credentials.
  Keep them out of Git, including compressed SQL and custom-format dumps.
- Store master encryption keys separately from backups with restricted access.
  Never commit keys, real deployment environment files or connection passwords.
  Do not replace an existing master key without a coordinated re-encryption plan.
- Only schema migrations, synthetic development seeds and `.env.example` templates
  belong in this repository. The SQL ignore exceptions are intentionally limited
  to `db/migrations/*.sql` and `scripts/seed-local-demo.sql`.
- Ignore rules do not remove previously tracked files or old commits. Check the
  staged paths and reachable history before publishing. A local backup branch may
  still contain old secrets even when the current branch is clean; do not publish
  backup branches or tags without a separate audit.
- If a credential was exposed, revoke or rotate it and assess data access. Removing
  a file or rewriting history alone does not make an exposed credential safe.

Run `node --test scripts/tests/git-sensitive-files.test.mjs` to check the repository
exclusions. This checks paths, not the contents of allowed source files.

## Saving and Reading

- General settings and `audit_logs` are written in one transaction. The returned
  snapshot is read inside that transaction, before commit, not after commit.
- Dedicated settings and `platform_audit_logs` are written in one transaction.
  An advisory transaction lock prevents concurrent credential updates losing fields.
- Missing or incorrectly typed required `runtime.*` values fail closed, instead of
  silently using an environment variable or a compiled default.
- API startup waits for background configuration initialization. A configuration
  loading failure rejects startup and closes the server and owned pool.
- Worker startup loads its runtime settings from PostgreSQL. Worker process-level
  policies and background-poll settings take effect after restarting the role.
- Request-scoped policies and dedicated settings are read on subsequent operations;
  not every existing long-running task is reconfigured in flight.

## Runtime Policies

The administrator system-settings page groups known runtime fields by purpose,
with Chinese labels, boolean switches, bounded integer inputs and HTTP/HTTPS
address inputs. Only changed fields are submitted, preserving their JSON types.
Unknown settings remain untouched and cannot be edited through this generic API.
Missing rows are not invented by the browser: apply database migrations first.

Client and server share the field schema in `packages/contracts/src/system-settings.ts`.
The API rejects unknown keys, incorrect types, out-of-range integers, malformed
email/enterprise lists, and addresses containing credentials or fragments.
Internal service addresses remain supported; address validation does not prove
network reachability. With database polling enabled, Worker leases must be at
least 330000 ms. Enabling Turnstile requires a nonempty site key and a configured
server secret; its secret is still maintained through the separate encrypted
credentials endpoint and is never returned by the generic settings API.
Dependent policies are checked against the transactional database snapshot;
failed validation rolls back both settings and audit records.

Use the system-administrator settings API for these public policies:

| Key | JSON Type |
| --- | --- |
| `runtime.auth_mfa_required` | boolean |
| `runtime.auth_mfa_exempt_emails` | comma-separated string |
| `runtime.turnstile_enabled` | boolean |
| `runtime.turnstile_site_key` | string |
| `runtime.resume_upload_relax_origin` | boolean |
| `runtime.idempotency_enabled` | boolean |
| `runtime.payment_bill_auto_enabled` | boolean |

`GET /api/v1/admin/auth-security-settings` returns only whether a Turnstile secret
is configured. `PATCH` accepts `{ "TURNSTILE_SECRET_KEY": "..." }`; an empty string
clears the secret. This endpoint requires the system administrator, uses the same
encrypted store and transactional audit, and never returns the secret. Save the
secret and site key before enabling Turnstile. An enabled but incomplete
configuration rejects authentication operations rather than bypassing verification.

## Repeatable Acceptance

Build API and Worker first. The local test requires an explicit PostgreSQL binary
directory and never falls back to a business database:

```powershell
npm --prefix apps/api run build
npm --prefix apps/worker run build
node scripts/test-postgres-runtime-settings-isolated.mjs D:/software/pgsql/bin
```

For the production image and recreated API/Worker containers:

```powershell
docker build -f deploy/Dockerfile.api -t smartrecruit-config-acceptance:20261208 .
node scripts/test-postgres-runtime-settings-isolated.mjs --docker smartrecruit-config-acceptance:20261208
```

The tests create a fresh database, apply all migrations, verify encrypted storage,
inject audit-write failures to prove rollback, simulate unavailable post-commit
reads, and launch two separate API and Worker lifecycles. Child processes and
containers run without an application `.env` file. Only synthetic data and keys
are used; disposable databases, PostgreSQL containers and networks are cleaned up.
