# Secure Vault

The Secure Vault stores logins, credit cards, identity details, and API keys in
one encrypted local vault and injects them into the agent's managed browser
without ever exposing secret values to the language model. When a site requires
2FA/OTP, CAPTCHA, a Cloudflare check, or email/phone verification, the agent
hands the browser to the human and continues afterward.

## Security model

- **Encrypted at rest, no plaintext fallback.** Secrets live only in
  `<userData>/vault/vault.enc` as AES-256-GCM ciphertext. A random 32-byte data
  encryption key (DEK) encrypts the vault document and every individual field.
  Each field's AAD is bound to `nexus-vault:v1:item:<id>:field:<name>:v<version>`,
  and the document AAD is `nexus-vault:v1:document`, so ciphertext cannot be
  swapped between fields, entries, or versions.
- **Key wrapping.** The DEK is wrapped by Electron `safeStorage` (OS credential
  store) and/or an scrypt-derived key from an optional master passphrase
  (n=16384, r=8, p=1). Vault creation is refused if neither wrap is available.
  Backups are byte copies of the encrypted vault file only.
- **Main-process-only isolation.** Decryption, entry CRUD, origin matching,
  fill-plan construction, and audit logging happen in the Electron main process
  (`electron/vault/`). Agent tool arguments and outputs never carry secret
  values. The renderer only shows plaintext values inside the explicit
  Settings → Vault editor, populated through dedicated metadata/manage IPC
  routes gated to the app window.
- **Locked by default.** The vault starts locked and auto-locks after
  inactivity (default 15 minutes, configurable 1–120). `lock()` zeroes the DEK
  buffer and drops all decrypted items from memory. Scheduled/unattended runs
  cannot use the vault unless the user explicitly enables
  *Allow unattended vault fills*.
- **Exact-origin HTTPS only.** An entry may only autofill into the exact HTTPS
  origins listed on that entry (`https://github.com`, never `http://`, paths,
  wildcards, subdomains, or credential-bearing URLs). An optional global origin
  allowlist further narrows allowed origins. Matching is re-checked in the
  renderer script immediately before a single field is touched.
- **Deterministic autofill.** The model cannot supply values, selectors, URLs,
  or scripts to the fill path. `vault_fill` accepts only `entry_id`, `intent`,
  and optional field *names*. Main builds a `VaultFillPlan` from hard-coded
  site rules (`electron/vault/site-rules.ts`) and sends it over the internal
  browser bridge to the hidden agent webview, where a fixed script
  (`electron/vault/vault-autofill.ts`) fills fields and returns field
  labels/status only. It never submits the form.
- **Confirmation policy.** Before a fill the user confirms in a metadata-only
  prompt (entry name/type, exact origin, field names). Default is once per
  entry + origin per session; *Every fill* re-prompts each time. Unattended
  runs return `needs_human` unless explicitly opted in. The prompt/decision
  never contains values.
- **Sensitive-field guard.** `browser_act` `fill`/`type` refuses targets or
  descriptors that look like passwords, OTP/2FA codes, card data, API keys,
  tokens, or secrets (`looksLikeSensitiveField` in
  `electron/browser-service.ts`). Every element filled by the Vault (including
  emails, usernames, cardholder, expiry `<select>`s, phone, and address) is
  tagged `data-nexus-secret="1"` and `data-nexus-vault-filled="1"` in the page
  and remains blocked from agent editing.
- **Full blind-credential redaction & vision guard.** `VaultService.redactSecrets`
  redacts ALL unlocked vault field values — not only passwords/CVVs/card
  numbers/API keys, but also emails (case-insensitively + URL-encoded),
  usernames, cardholder names, combined card expiry strings (`MM/YY`,
  `MM/YYYY`, `M/YY`, `MM-YY`, `MM-YYYY`), phone numbers (formatted and digits),
  and addresses (skipping 1–3 char values and generic UI stopwords). Browser
  snapshots omit input/textarea/select values; reports, `text`, screenshot
  context, `browser_inspect`, `browser_fetch_api`, telemetry
  (`electron/agent/run-telemetry.ts`), and **all** tool outputs (via
  `createVaultRedactionMiddleware` in both the main agent loop and subagents)
  are scrubbed. Screenshots mask inputs, textareas, contenteditables,
  `[data-nexus-secret="1"]`, and vault-protected `<select>` elements before
  capture. Screenshots taken on Vault-protected origins are saved as
  `.nexus/browser/vault-shot-*.png` and refused by `view_image` so saved
  credentials cannot leak into vision model context.
- **No secret-bearing audit.** Audit entries record action, outcome, entry
  id/name, origin, session, and a short detail (for example field names filled)
  but never values. The audit log is stored inside the encrypted document.

## Agent tools

| Tool | Input | Output |
| --- | --- | --- |
| `vault_list_entries` | optional `type` | Metadata only: id, type, name, exact origins, field names, tags, timestamps. Prompts for unlock when locked and interactive. |
| `vault_fill` | `entry_id?`, `intent?`, `fields?` (field names only) | `filled` with field labels/status, `submitted: false`. Refuses origin mismatch, insecure origin, ambiguous/missing entry, denial, unattended policy, and locked/uninitialized vault. |
| `vault_http_request` | `url`, `method?`, `auth_scheme?`, `entry_id?`, `intent?`, `field?`, `header_name?`, `headers?`, `body?` | Sends an authenticated HTTPS API request injecting Bearer token, custom header, or Basic auth in the main process only (`redirect: "manual"`, exact-origin bound entry, confirmation policy, SSRF guard). Strips sensitive response headers and scrubs injected credentials plus all Vault values from headers and body. |
| `browser_handoff` | optional `reason`, `detail` | Probes deterministic challenge detectors, surfaces the matching hidden agent webview to the user, waits for Done/Cancel, re-probes after Done. Unattended runs return `needs_human` immediately. |

Schemas are `z.strictObject`, so unknown keys such as `value`, `selector`,
`url`, or `js` fail closed with `[Invalid tool arguments]`.

## Fill flow

1. Agent opens a site in its managed browser and calls `vault_list_entries`.
2. Agent calls `vault_fill` with an entry id or intent hint.
3. Main verifies the current page URL/origin through the browser bridge,
   requires HTTPS, and matches the exact origin against the entry (and optional
   allowlist).
4. Main asks the user to unlock (if locked) and confirm the fill (metadata
   only).
5. Main builds the deterministic plan and asks the hidden renderer host
   (`AgentBrowserHost`) to execute the fixed fill script in the matching
   browser partition (`persist:browser-home` or `persist:browser-code`).
6. The page script re-checks protocol/origin, fills visible matching fields,
   and returns only field labels/status. No submit occurs.
7. Main checks for challenge pages; 2FA/CAPTCHA/Cloudflare/email-phone
   challenges trigger the human takeover overlay. After Done, the detector runs
   again and the agent continues. Cancellation stops the blocked step.

## Human takeover

`electron/vault/challenge-detectors.ts` is a pure detector over sanitized DOM
signals (URL, title, visible text, input hints, iframe hints, selector hits).
Signals never read input values. `electron/vault/handoff-service.ts` manages
pending requests, events, replay, cancellation, and unattended behavior.
`AgentBrowserHost` mounts the hidden webviews continuously; during a handoff it
surfaces the matching webview in place as the interactive takeover surface, so
the user sees the same session/cookies/DOM the agent was using. The overlay
offers **Done — continue agent** and **Cancel**.

Automatic gates run after browser navigation/actions and after vault fills:
returned tool text includes a clear `needs_human` / completed / cancelled
status line, and the agent is instructed via its system prompt to never ask the
user to paste secrets into chat.

## Settings → Vault UI

- Create the vault (optional master passphrase; required if OS keychain is
  unavailable), unlock/lock, and inspect wrap status.
- Add/edit/delete entries for `login`, `card`, `api_key`, and `identity` types.
  Values are masked by default with reveal and strong-secret generation.
- Configure auto-lock minutes, confirmation policy, unattended opt-in, and
  global origin allowlist.
- View the latest audit events and export/import encrypted backups (paths are
  chosen through OS dialogs only, never renderer-supplied paths).

Global unlock and fill-confirmation prompts are rendered by
`src/components/vault/VaultPromptHost.tsx`; pending prompts are replayed on
renderer reload via `vault:pending`.

## IPC surface

Renderer → main routes (`electron/ipc/vault-routes.ts`):

`vault:status`, `vault:initialize`, `vault:unlock`, `vault:lock`,
`vault:list-entries`, `vault:get-entry`, `vault:create-entry`,
`vault:update-entry`, `vault:delete-entry`, `vault:set-settings`,
`vault:get-audit`, `vault:resolve-fill`, `vault:cancel-unlock`,
`vault:pending`, `vault:export-backup`, `vault:import-backup`,
`handoff:pending`, `handoff:resolve`.

Main → renderer events: `vault:status`, `vault:unlock-request`,
`vault:unlock-resolved`, `vault:fill-confirmation`,
`vault:fill-confirmation-resolved`, `handoff:request`, `handoff:resolved`.

All payloads are validated by strict zod schemas in `electron/ipc/schemas.ts`.
Run cancellation clears pending unlock prompts, fill confirmations, and
handoffs for the run's session (including scheduled jobs and app shutdown).

## Limits (v1)

- No iframe autofill; only top-level document fields are matched.
- Exact-origin only; subdomains must be listed separately.
- Deterministic field roles cover common login, card, contact/address, and API
  key fields; some custom fields may be reported as `no_fillable_fields` and
  the agent must ask the user rather than typing secrets manually.
- Challenge detection is heuristic and deterministic, not ML-based; the agent
  can also explicitly call `browser_handoff` for a manual check.

## Tests

`test/vault.test.mjs` (wired into `npm run test:unit`) covers:

- AES-256-GCM round-trip, AAD binding, tamper rejection, passphrase wrap.
- No-keychain/no-passphrase refusal, lock/unlock, wrong passphrase, memory
  clearing behavior, encrypted-file/backup plaintext absence, import validation.
- CRUD validation/versioning, exact-origin normalization/rejection, wildcard/
  subdomain/http/path refusal, allowlist enforcement.
- Secret redaction (password, API key, spaced card digits).
- Deterministic fill plan/reply sanitization, challenge detectors, sensitive
  field guard.
- Confirmation policies, unattended `needs_human`, handoff lifecycle and
  cancellation.
- Agent tool schemas rejecting values/selectors/URLs/js, metadata-only outputs,
  no secret leakage in tool outputs/prompts/audit, origin mismatch/insecure
  origin/denial handling.
- Strict IPC schemas and built-in catalog registration.
