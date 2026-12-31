// Secure Vault: crypto, encrypted store, origin locking, redaction,
// deterministic autofill plans, agent tool secret isolation, human handoff,
// confirmation policy, challenge detectors, IPC schemas and catalog wiring.
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.error(`  ✗ ${name}`);
    console.error(error);
    failed++;
  }
}

const scratchRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-vault-test-"));
process.env.APPDATA = path.join(scratchRoot, "appdata");
process.env.HOME = scratchRoot;
process.env.USERPROFILE = scratchRoot;
await fs.mkdir(process.env.APPDATA, { recursive: true });

const cryptoMod = await import("../dist-electron/vault/vault-crypto.js");
const storeMod = await import("../dist-electron/vault/vault-store.js");
const serviceMod = await import("../dist-electron/vault/vault-service.js");
const autofillMod = await import("../dist-electron/vault/vault-autofill.js");
const handoffMod = await import("../dist-electron/vault/handoff-service.js");
const confirmMod = await import("../dist-electron/vault/vault-confirmation.js");
const detectorMod = await import("../dist-electron/vault/challenge-detectors.js");
const toolsMod = await import("../dist-electron/vault/vault-tools.js");
const schemasMod = await import("../dist-electron/ipc/schemas.js");
const catalogMod = await import("../dist-electron/agent/builtin-tool-catalog.js");
const executeCodeMod = await import("../dist-electron/agent/execute-code-tool.js");
const editToolsMod = await import("../dist-electron/edit-tools.js");
const browserServiceMod = await import("../dist-electron/browser-service.js");
const siteRulesMod = await import("../dist-electron/vault/site-rules.js");
const autofillScriptMod = await import("../dist-electron/vault/vault-autofill-script.js");

const SECRET_PASSWORD = "Sup3rSecret!Vault-Pass-9174";
const SECRET_CARD = "4111 1111 1111 1234";
const SECRET_API_KEY = "sk-live-vault-test-8f2a6c9d1e";

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from("fake-ss:" + Buffer.from(String(value), "utf8").toString("base64"), "utf8"),
    decryptString: (buffer) => {
      const text = Buffer.from(buffer).toString("utf8");
      if (!text.startsWith("fake-ss:")) throw new Error("Cannot decrypt");
      return Buffer.from(text.slice("fake-ss:".length), "base64").toString("utf8");
    },
  };
}

let storeSeq = 0;
function freshStore(opts = {}) {
  const filePath = path.join(scratchRoot, `vault-${++storeSeq}`, "vault.enc");
  return new storeMod.VaultFileStore({ filePath, safeStorage: opts.safeStorage === undefined ? fakeSafeStorage() : opts.safeStorage });
}

async function freshService(opts = {}) {
  const store = freshStore(opts);
  const service = new serviceMod.VaultService({ store });
  await service.initialize(opts.passphrase ?? "CorrectHorseBattery99");
  return { service, store };
}

// ── Crypto ────────────────────────────────────────────────────────────────
await test("crypto: AES-256-GCM document + field round-trip with AAD binding", () => {
  const dek = cryptoMod.randomDek();
  const doc = {
    version: 1,
    settings: { autoLockMinutes: 15, requireConfirmation: "once_per_session", allowUnattended: false, allowedOrigins: [] },
    items: [],
    audit: [],
  };
  const encDoc = cryptoMod.encryptDocument(dek, doc);
  assert.equal(encDoc.data.includes(SECRET_PASSWORD), false);
  const decDoc = cryptoMod.decryptDocument(dek, encDoc);
  assert.deepEqual(decDoc, doc);

  const encField = cryptoMod.encryptField(dek, "vi_1", "password", 1, SECRET_PASSWORD);
  assert.equal(Buffer.from(encField.data, "base64").toString("utf8").includes(SECRET_PASSWORD), false);
  assert.equal(cryptoMod.decryptField(dek, "vi_1", "password", 1, encField), SECRET_PASSWORD);
  // Moving ciphertext to a different field/item/version must fail (AAD).
  assert.throws(() => cryptoMod.decryptField(dek, "vi_1", "username", 1, encField));
  assert.throws(() => cryptoMod.decryptField(dek, "vi_2", "password", 1, encField));
  assert.throws(() => cryptoMod.decryptField(dek, "vi_1", "password", 2, encField));
});

await test("crypto: tampered ciphertext/tag/document fails authentication", () => {
  const dek = cryptoMod.randomDek();
  const enc = cryptoMod.encryptField(dek, "vi_1", "password", 1, SECRET_PASSWORD);
  const bytes = Buffer.from(enc.data, "base64");
  bytes[0] ^= 0xff;
  assert.throws(() => cryptoMod.decryptField(dek, "vi_1", "password", 1, { ...enc, data: bytes.toString("base64") }));
  const tag = Buffer.from(enc.tag, "base64");
  tag[0] ^= 0x01;
  assert.throws(() => cryptoMod.decryptField(dek, "vi_1", "password", 1, { ...enc, tag: tag.toString("base64") }));
  const doc = { version: 1, settings: {}, items: [], audit: [] };
  const encDoc = cryptoMod.encryptDocument(dek, doc);
  assert.throws(() => cryptoMod.decryptDocument(cryptoMod.randomDek(), encDoc));
});

await test("crypto: passphrase wrap round-trip and wrong passphrase rejection", () => {
  const dek = cryptoMod.randomDek();
  const wrap = cryptoMod.wrapDekPassphrase(dek, "a-strong-master-passphrase");
  assert.equal(wrap.n, cryptoExportScryptN());
  const unwrapped = cryptoMod.unwrapDekPassphrase(wrap, "a-strong-master-passphrase");
  assert.deepEqual(unwrapped, dek);
  assert.throws(() => cryptoMod.unwrapDekPassphrase(wrap, "wrong-passphrase"));
  assert.throws(() => cryptoMod.wrapDekPassphrase(dek, "short"));
});
function cryptoExportScryptN() {
  return 16384;
}

// ── VaultService ───────────────────────────────────────────────────────────
await test("vault: refuses creation when neither keychain nor passphrase is available", async () => {
  const store = freshStore({ safeStorage: null });
  const service = new serviceMod.VaultService({ store });
  await assert.rejects(() => service.initialize(), /unavailable|passphrase/i);
  assert.equal(await store.exists(), false);
  const status = await service.getStatus();
  assert.equal(status.initialized, false);
  assert.equal(status.safeStorageAvailable, false);
});

await test("vault: passphrase-only vault unlock, wrong passphrase, lock clears secrets", async () => {
  const store = freshStore({ safeStorage: null });
  const service = new serviceMod.VaultService({ store });
  await assert.rejects(() => service.initialize("short"), /at least 8/i);
  const status = await service.initialize("MyLongMasterPass!");
  assert.equal(status.initialized, true);
  assert.equal(status.locked, false);
  assert.equal(status.hasPassphraseWrap, true);
  assert.equal(status.hasSafeStorageWrap, false);
  const meta = await service.createItem({
    type: "login",
    name: "GitHub work",
    origins: ["https://github.com"],
    fields: { username: "octocat", password: SECRET_PASSWORD },
  });
  assert.ok(meta.id.startsWith("vi_"));
  await service.lock("test");
  assert.throws(() => service.listEntries(), /locked/i);
  assert.throws(() => service.getItem(meta.id), /locked/i);
  await assert.rejects(() => service.unlock("WrongPassphrase!"), /Invalid vault passphrase/i);
  const unlocked = await service.unlock("MyLongMasterPass!");
  assert.equal(unlocked.locked, false);
  assert.equal(service.listEntries().length, 1);
  const view = service.getItem(meta.id);
  assert.equal(view.fields.password, SECRET_PASSWORD);
  assert.equal(view.fields.username, "octocat");
});

await test("vault: file on disk and backup contain ciphertext only (no plaintext secrets/names)", async () => {
  const { service, store } = await freshService();
  await service.createItem({
    type: "login",
    name: "GitHub Very Private Name",
    origins: ["https://github.com"],
    fields: { username: "octocat", password: SECRET_PASSWORD },
    notes: "recovery hint " + SECRET_PASSWORD,
  });
  const raw = await fs.readFile(store.filePath(), "utf8");
  assert.equal(raw.includes(SECRET_PASSWORD), false);
  assert.equal(raw.includes("octocat"), false);
  assert.equal(raw.includes("GitHub Very Private Name"), false);
  assert.equal(raw.includes("recovery hint"), false);
  const parsed = JSON.parse(raw);
  assert.equal(parsed.format, "nexus-vault");
  assert.equal(parsed.document.data.includes(SECRET_PASSWORD), false);
  assert.equal(JSON.stringify(parsed.wraps).includes(SECRET_PASSWORD), false);

  const backupPath = path.join(scratchRoot, "backup.vault.enc");
  const exported = await service.exportBackup(backupPath);
  assert.equal(exported.exported, true);
  const backupRaw = await fs.readFile(backupPath, "utf8");
  assert.equal(backupRaw.includes(SECRET_PASSWORD), false);
  assert.equal(backupRaw.includes("octocat"), false);
});

await test("vault: encrypted backup import validates format and locks vault", async () => {
  const { service, store } = await freshService();
  const meta = await service.createItem({
    type: "login",
    name: "GitHub",
    origins: ["https://github.com"],
    fields: { password: SECRET_PASSWORD },
  });
  const backupPath = path.join(scratchRoot, "backup-import.vault.enc");
  await service.exportBackup(backupPath);
  const status = await service.importBackup(backupPath);
  assert.equal(status.locked, true);
  assert.throws(() => service.listEntries(), /locked/i);
  await service.unlock("CorrectHorseBattery99");
  assert.equal(service.getItem(meta.id).fields.password, SECRET_PASSWORD);
  const badFile = path.join(scratchRoot, "bad.vault.enc");
  await fs.writeFile(badFile, JSON.stringify({ format: "not-vault", version: 1 }));
  await assert.rejects(() => service.importBackup(badFile), /Unsupported vault file format/i);
  assert.equal((await store.read()).format, "nexus-vault");
});

await test("vault: CRUD validation, version bump, favorites sort, settings bounds", async () => {
  const { service } = await freshService();
  await assert.rejects(
    () => service.createItem({ type: "login", name: "Bad", origins: ["http://example.com"], fields: { password: "x" } }),
    /https/i
  );
  await assert.rejects(
    () => service.createItem({ type: "login", name: "Bad", origins: ["https://example.com/path"], fields: { password: "x" } }),
    /exact origin/i
  );
  await assert.rejects(
    () => service.createItem({ type: "login", name: "Bad", origins: [], fields: { password: "x" } }),
    /at least one/i
  );
  await assert.rejects(
    () => service.createItem({ type: "login", name: "Bad", origins: ["https://example.com"], fields: { "bad key!": "x" } }),
    /Field names/i
  );
  await assert.rejects(
    () => service.createItem({ type: "login", name: "Empty", origins: ["https://example.com"], fields: { password: "" } }),
    /non-empty/i
  );
  // api_key may have no origins.
  const apiKey = await service.createItem({
    type: "api_key",
    name: "Stripe key",
    origins: [],
    fields: { api_key: SECRET_API_KEY },
    favorite: false,
  });
  assert.equal(apiKey.origins.length, 0);
  const gh = await service.createItem({
    type: "login",
    name: "GitHub",
    origins: ["https://github.com"],
    fields: { password: SECRET_PASSWORD },
    favorite: true,
  });
  const list = service.listEntries();
  assert.equal(list[0].id, gh.id);
  assert.equal(JSON.stringify(list).includes(SECRET_PASSWORD), false);
  assert.equal(JSON.stringify(list).includes(SECRET_API_KEY), false);
  assert.deepEqual(list[1].fieldNames, ["api_key"]);

  const updated = await service.updateItem(gh.id, {
    type: "login",
    name: "GitHub main",
    origins: ["https://github.com", "https://github.com"],
    fields: { password: SECRET_PASSWORD, username: "octocat" },
  });
  assert.equal(updated.version, 2);
  assert.deepEqual(updated.origins, ["https://github.com"]);
  assert.equal(service.listEntries("login").length, 1);
  assert.equal(service.listEntries("card").length, 0);
  assert.equal(await service.deleteItem(gh.id), true);
  assert.equal(await service.deleteItem(gh.id), false);
  assert.equal(service.listEntries().length, 1);

  await assert.rejects(() => service.setSettings({ autoLockMinutes: 0 }), /between 1 and 120/i);
  await assert.rejects(() => service.setSettings({ autoLockMinutes: 121 }), /between 1 and 120/i);
  await assert.rejects(() => service.setSettings({ allowedOrigins: ["http://evil.com"] }), /https/i);
  const status = await service.setSettings({
    autoLockMinutes: 20,
    requireConfirmation: "every_fill",
    allowUnattended: false,
    allowedOrigins: ["https://github.com"],
  });
  assert.equal(status.settings.autoLockMinutes, 20);
  assert.equal(status.settings.requireConfirmation, "every_fill");
  assert.deepEqual(status.settings.allowedOrigins, ["https://github.com"]);
});

await test("vault: exact-origin normalization and matching (no subdomain/http/path/wildcards)", async () => {
  const { service } = await freshService();
  assert.equal(serviceMod.normalizeHttpsOrigin("https://github.com/"), "https://github.com");
  assert.equal(serviceMod.normalizeHttpsOrigin("  https://Example.COM  "), "https://example.com");
  assert.throws(() => serviceMod.normalizeHttpsOrigin("http://github.com"));
  assert.throws(() => serviceMod.normalizeHttpsOrigin("https://github.com/login"));
  assert.throws(() => serviceMod.normalizeHttpsOrigin("https://user:pass@github.com"));
  assert.throws(() => serviceMod.normalizeHttpsOrigin("https://*.github.com"));
  assert.throws(() => serviceMod.normalizeHttpsOrigin("javascript:alert(1)"));

  const a = await service.createItem({
    type: "login",
    name: "GitHub work",
    origins: ["https://github.com"],
    tags: ["work"],
    fields: { username: "workuser", password: SECRET_PASSWORD },
  });
  await service.createItem({
    type: "login",
    name: "GitHub personal",
    origins: ["https://github.com"],
    tags: ["personal"],
    fields: { username: "me", password: "another-secret-value" },
  });
  assert.equal(service.matchFillEntry({ origin: "https://github.com" }).status, "not_found");
  assert.equal(service.matchFillEntry({ origin: "https://github.com" }).reason, "ambiguous_entry");
  const intent = service.matchFillEntry({ origin: "https://github.com", intent: "work login" });
  assert.equal(intent.status, "ok");
  assert.equal(intent.entry.id, a.id);
  const byId = service.matchFillEntry({ origin: "https://github.com", entryId: a.id });
  assert.equal(byId.status, "ok");
  const mismatch = service.matchFillEntry({ origin: "https://sub.github.com", entryId: a.id });
  assert.equal(mismatch.status, "not_found");
  assert.equal(mismatch.reason, "origin_mismatch");
  const sub = service.matchFillEntry({ origin: "https://sub.github.com" });
  assert.equal(sub.reason, "no_entry_for_origin");
  const evil = service.matchFillEntry({ origin: "https://github.com.evil.com", entryId: a.id });
  assert.equal(evil.reason, "origin_mismatch");

  await service.setSettings({ allowedOrigins: ["https://gitlab.com"] });
  const blocked = service.matchFillEntry({ origin: "https://github.com", entryId: a.id });
  assert.equal(blocked.status, "not_found");
  assert.equal(blocked.reason, "origin_not_allowed");
});

await test("vault: secret redaction covers ALL vault fields (passwords, emails, usernames, cards, expiry, phone, address, API keys) while skipping stopwords", async () => {
  const { service } = await freshService();
  await service.createItem({
    type: "login",
    name: "GitHub",
    origins: ["https://github.com"],
    fields: { username: "octocat", email: "Ada.Lovelace@Example.COM", password: SECRET_PASSWORD },
  });
  await service.createItem({
    type: "card",
    name: "Visa",
    origins: ["https://shop.example.com"],
    fields: { card_number: SECRET_CARD, cvv: "987", cardholder: "Ada Lovelace", exp_month: "4", exp_year: "2029" },
  });
  await service.createItem({
    type: "identity",
    name: "Home Profile",
    origins: ["https://shop.example.com"],
    fields: { phone: "+1 (555) 234-5678", address: "742 Evergreen Terrace", city: "home", notes_tag: "test" },
  });
  await service.createItem({
    type: "api_key",
    name: "Stripe",
    origins: [],
    fields: { api_key: SECRET_API_KEY },
  });
  const text = [
    `login failed for ${SECRET_PASSWORD};`,
    `key=${SECRET_API_KEY};`,
    `card ${SECRET_CARD}; digits 4111111111111234;`,
    `user octocat; email ada.lovelace@example.com;`,
    `enc=${encodeURIComponent("Ada.Lovelace@Example.COM")};`,
    `holder Ada Lovelace; exp 04/29 and 04/2029 and 4/29;`,
    `tel +1 (555) 234-5678 or 15552345678;`,
    `addr 742 Evergreen Terrace;`,
  ].join(" ");
  const redacted = service.redactSecrets(text);
  for (const leaked of [
    SECRET_PASSWORD,
    SECRET_API_KEY,
    SECRET_CARD,
    "4111111111111234",
    "octocat",
    "ada.lovelace@example.com",
    "Ada.Lovelace@Example.COM",
    encodeURIComponent("Ada.Lovelace@Example.COM"),
    "Ada Lovelace",
    "04/29",
    "04/2029",
    "4/29",
    "+1 (555) 234-5678",
    "15552345678",
    "742 Evergreen Terrace",
  ]) {
    assert.equal(redacted.toLowerCase().includes(leaked.toLowerCase()), false, `should redact ${leaked}`);
  }
  assert.ok(redacted.includes("[REDACTED]"));
  // Generic stopwords stay untouched even if present as a field value.
  assert.equal(service.redactSecrets("go home and run a test for user"), "go home and run a test for user");
  assert.equal(service.hasEntryForOrigin("https://github.com"), true);
  assert.equal(service.hasEntryForOrigin("https://unlisted.example.com"), false);
  assert.equal(service.hasEntryForOrigin("http://github.com"), false);
});

// ── Deterministic autofill plan ────────────────────────────────────────────
await test("autofill: plan is origin-bound and reply parser strips/ignores values", () => {
  const entry = {
    type: "login",
    origins: ["https://github.com"],
    fields: { username: "workuser", password: SECRET_PASSWORD },
  };
  const plan = autofillMod.buildAutofillPlan(entry, "https://github.com");
  assert.equal(plan.origin, "https://github.com");
  assert.deepEqual(plan.steps.map((s) => s.field).sort(), ["password", "username"]);
  assert.equal(plan.steps.find((s) => s.field === "password").secret, true);
  assert.equal(plan.steps.find((s) => s.field === "username").secret, false);
  assert.throws(() => autofillMod.buildAutofillPlan(entry, "https://evil.example"));
  assert.throws(() => autofillMod.buildAutofillPlan(entry, "http://github.com"));

  const script = autofillMod.buildVaultFillScript(plan);
  assert.ok(script.includes("location.protocol"));
  assert.ok(script.includes("origin_mismatch"));
  assert.ok(script.includes("document.querySelectorAll"));
  // The script does not return values — only field/status.
  assert.ok(script.includes("filled.push({ field: step.field, filled: true }"));
  assert.equal(script.includes("value: step.value"), false);

  const reply = autofillMod.parseVaultFillReply({
    ok: true,
    origin: "https://github.com",
    url: "https://github.com/login",
    filled: [{ field: "password", filled: true, value: SECRET_PASSWORD }, { field: "username", filled: false, reason: "field_not_found" }],
    value: SECRET_PASSWORD,
    extra: { secret: SECRET_PASSWORD },
  });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.filled, [
    { field: "password", filled: true },
    { field: "username", filled: false, reason: "field_not_found" },
  ]);
  assert.equal(JSON.stringify(reply).includes(SECRET_PASSWORD), false);
  assert.equal(autofillMod.parseVaultFillReply({ ok: false, code: "origin_mismatch", filled: [] }).code, "origin_mismatch");
  assert.equal(autofillMod.parseVaultFillReply("garbage").ok, false);
  assert.equal(autofillMod.parseVaultFillReply({ ok: true, code: "made_up_code", filled: [] }).code, undefined);
});

// ── Challenge detectors ────────────────────────────────────────────────────
await test("detectors: 2FA / Cloudflare / CAPTCHA / email-phone verification / clean page", () => {
  assert.equal(detectorMod.detectChallenge({ url: "https://github.com/login", title: "Sign in", text: "Username Password" }), null);
  assert.equal(detectorMod.detectChallenge(null), null);

  const cf = detectorMod.detectChallenge({
    url: "https://example.com/",
    title: "Just a moment...",
    text: "Checking your browser before accessing",
  });
  assert.equal(cf.kind, "cloudflare");

  const cfUrl = detectorMod.detectChallenge({ url: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x" });
  assert.equal(cfUrl.kind, "cloudflare");

  const cap = detectorMod.detectChallenge({ selectorHits: ['iframe[src*="recaptcha"]'] });
  assert.equal(cap.kind, "captcha");
  const capText = detectorMod.detectChallenge({ text: "Please complete the CAPTCHA to continue" });
  assert.equal(capText.kind, "captcha");

  const otp = detectorMod.detectChallenge({ inputHints: ["type=text autocomplete=one-time-code name=code"] });
  assert.equal(otp.kind, "two_factor");
  const otpText = detectorMod.detectChallenge({ title: "Two-step verification", text: "Enter the 6-digit code from your authenticator app" });
  assert.equal(otpText.kind, "two_factor");

  const verify = detectorMod.detectChallenge({ text: "We sent a verification link. Check your email to verify your email." });
  assert.equal(verify.kind, "email_phone_verification");
  const phone = detectorMod.detectChallenge({ text: "Please verify your phone number to continue" });
  assert.equal(phone.kind, "email_phone_verification");

  const signalsScript = detectorMod.CHALLENGE_SIGNALS_SCRIPT;
  assert.ok(signalsScript.includes("location.href"));
  assert.equal(/\.value\b/.test(signalsScript), false);
});

// ── Sensitive field guard ──────────────────────────────────────────────────
await test("browser guard: sensitive targets/descriptors are refused, normal fields allowed", () => {
  const guard = browserServiceMod.looksLikeSensitiveField;
  assert.equal(guard("input[type=password]"), true);
  assert.equal(guard("#password"), true);
  assert.equal(guard("card_number"), true);
  assert.equal(guard("otp-code"), true);
  assert.equal(guard("api_key"), true);
  assert.equal(guard("#login_field"), false);
  assert.equal(guard("input[name=username]"), false);
  assert.equal(guard("", { tag: "INPUT", type: "password" }), true);
  assert.equal(guard("", { tag: "INPUT", type: "text", autocomplete: "one-time-code" }), true);
  assert.equal(guard("", { tag: "INPUT", type: "text", name: "cc-number" }), true);
  assert.equal(guard("", { tag: "INPUT", type: "text", name: "password" }), true);
  assert.equal(guard("", { tag: "INPUT", type: "text", secretAttr: true }), true);
  assert.equal(guard("", { tag: "INPUT", type: "email", name: "login", autocomplete: "username" }), false);
  assert.equal(guard("", { tag: "INPUT", type: "password", name: "x" }), true);
});

// ── Confirmation policy ────────────────────────────────────────────────────
await test("confirmation: empty confirmations deny; once_per_session grants; every_fill clamps; unattended needs_human", async () => {
  confirmMod.resetVaultConfirmationsForTesting();
  const base = {
    entryId: "vi_1",
    entryName: "GitHub",
    entryType: "login",
    origin: "https://github.com",
    fields: ["username", "password"],
  };
  // No notifier → deny (fail-closed).
  assert.equal(await confirmMod.requestVaultFillConfirmation({ ...base, requireMode: "once_per_session" }), "deny");

  const requests = [];
  confirmMod.setVaultConfirmNotifier((request) => {
    requests.push(request);
    const decision = request.id ? "allow_session" : "deny";
    queueMicrotask(() => confirmMod.resolveVaultFillConfirmation(request.id, decision));
  });
  const resolvedIds = [];
  confirmMod.setVaultConfirmResolvedNotifier((id) => resolvedIds.push(id));

  const first = await confirmMod.requestVaultFillConfirmation({ ...base, sessionId: "s1", requireMode: "once_per_session" });
  assert.equal(first, "allow_session");
  assert.equal(requests.length, 1);
  // Metadata-only prompt request.
  assert.equal(JSON.stringify(requests[0]).includes(SECRET_PASSWORD), false);
  assert.equal(requests[0].allowSession, true);
  assert.equal(resolvedIds.length, 1);
  // Session grant short-circuits subsequent prompts for same entry+origin.
  const second = await confirmMod.requestVaultFillConfirmation({ ...base, sessionId: "s1", requireMode: "once_per_session" });
  assert.equal(second, "allow_session");
  assert.equal(requests.length, 1);
  // Different origin needs a fresh grant.
  const otherOrigin = await confirmMod.requestVaultFillConfirmation({
    ...base,
    sessionId: "s1",
    origin: "https://gitlab.com",
    requireMode: "once_per_session",
  });
  assert.equal(otherOrigin, "allow_session");
  assert.equal(requests.length, 2);
  // Every-fill policy clamps allow_session → allow_once and prompts each time.
  const every = await confirmMod.requestVaultFillConfirmation({ ...base, sessionId: "s2", requireMode: "every_fill" });
  assert.equal(every, "allow_once");
  assert.equal(requests[requests.length - 1].allowSession, false);
  const every2 = await confirmMod.requestVaultFillConfirmation({ ...base, sessionId: "s2", requireMode: "every_fill" });
  assert.equal(every2, "allow_once");
  assert.equal(requests.length, 4);

  assert.equal(
    await confirmMod.requestVaultFillConfirmation({ ...base, requireMode: "once_per_session", unattended: true, allowUnattended: false }),
    "needs_human"
  );
  assert.equal(
    await confirmMod.requestVaultFillConfirmation({ ...base, requireMode: "once_per_session", unattended: true, allowUnattended: true }),
    "allow_session"
  );
  confirmMod.resetVaultConfirmationsForTesting();
});

// ── Human handoff ──────────────────────────────────────────────────────────
await test("handoff: interactive request resolves done/cancel, unattended returns needs_human, cancel cleanup", async () => {
  handoffMod.resetHandoffForTesting();
  const events = [];
  handoffMod.setHandoffNotifier((event) => events.push(event));
  const base = { sessionId: "s1", scope: "code", kind: "two_factor", label: "Two-factor verification", origin: "https://github.com", url: "https://github.com/2fa" };

  const donePromise = handoffMod.requestHandoff(base);
  assert.equal(handoffMod.listPendingHandoffs().length, 1);
  const doneRequest = handoffMod.listPendingHandoffs()[0];
  assert.ok(doneRequest.id.startsWith("ho_"));
  assert.equal(events[0].type, "request");
  assert.equal(handoffMod.resolveHandoff(doneRequest.id, "done"), true);
  const doneResult = await donePromise;
  assert.equal(doneResult.status, "completed");
  assert.equal(handoffMod.listPendingHandoffs().length, 0);
  assert.equal(events.some((e) => e.type === "resolved" && e.decision === "done"), true);

  const cancelPromise = handoffMod.requestHandoff({ ...base, kind: "captcha", label: "CAPTCHA" });
  const cancelReq = handoffMod.listPendingHandoffs()[0];
  assert.equal(handoffMod.resolveHandoff(cancelReq.id, "cancel"), true);
  assert.equal((await cancelPromise).status, "cancelled");
  assert.equal(handoffMod.resolveHandoff(cancelReq.id, "done"), false);

  const unattended = await handoffMod.requestHandoff({ ...base, unattended: true });
  assert.equal(unattended.status, "needs_human");
  assert.equal(handoffMod.listPendingHandoffs().length, 0);
  assert.match(unattended.message, /human/i);

  const p1 = handoffMod.requestHandoff({ ...base, sessionId: "s1", kind: "cloudflare", label: "Cloudflare" });
  const p2 = handoffMod.requestHandoff({ ...base, sessionId: "s2", kind: "manual", label: "Manual" });
  assert.equal(handoffMod.listPendingHandoffs().length, 2);
  handoffMod.cancelPendingHandoffs("s1");
  assert.equal((await p1).status, "cancelled");
  assert.equal(handoffMod.listPendingHandoffs().length, 1);
  handoffMod.cancelPendingHandoffs();
  assert.equal((await p2).status, "cancelled");
  assert.equal(handoffMod.listPendingHandoffs().length, 0);
  handoffMod.resetHandoffForTesting();
});

// ── Agent tools ────────────────────────────────────────────────────────────
await test("tools: vault_list_entries returns metadata only, tool schemas reject values/selectors/urls/js", async () => {
  const { service } = await freshService();
  const meta = await service.createItem({
    type: "login",
    name: "GitHub work",
    origins: ["https://github.com"],
    fields: { username: "workuser", password: SECRET_PASSWORD },
    notes: "note containing " + SECRET_PASSWORD,
  });
  const tools = toolsMod.createVaultTools({ scope: "home", service, sessionId: "s1" });
  const listTool = tools.find((t) => t.name === "vault_list_entries");
  const fillTool = tools.find((t) => t.name === "vault_fill");
  const handoffTool = tools.find((t) => t.name === "browser_handoff");
  assert.ok(listTool && fillTool && handoffTool);
  const listed = JSON.parse(await listTool.execute({}));
  assert.equal(listed.status, "ok");
  assert.equal(listed.entries.length, 1);
  assert.equal(listed.entries[0].id, meta.id);
  assert.deepEqual(listed.entries[0].fieldNames, ["username", "password"]);
  assert.equal(listed.entries[0].hasNotes, true);
  assert.equal(JSON.stringify(listed).includes(SECRET_PASSWORD), false);
  assert.equal(JSON.stringify(listed).includes("workuser"), false);
  assert.equal(JSON.stringify(listed).includes("note containing"), false);

  // Strict schema: nothing that could supply a value/selector/URL/script.
  for (const toolObj of [fillTool, listTool, handoffTool]) {
    assert.equal(toolObj.parameters.additionalProperties, false);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(fillTool.parameters.properties || {}, "value"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(fillTool.parameters.properties || {}, "selector"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(fillTool.parameters.properties || {}, "url"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(fillTool.parameters.properties || {}, "js"), false);
  const rejectedValue = await fillTool.execute({ entry_id: meta.id, value: "hunter2" });
  assert.match(rejectedValue, /^\[Invalid tool arguments\]/);
  const rejectedUrl = await fillTool.execute({ entry_id: meta.id, url: "https://evil.example" });
  assert.match(rejectedUrl, /^\[Invalid tool arguments\]/);
  const rejectedJs = await fillTool.execute({ entry_id: meta.id, js: "fetch('/steal')" });
  assert.match(rejectedJs, /^\[Invalid tool arguments\]/);
  const rejectedSelector = await fillTool.execute({ entry_id: meta.id, selector: "#password" });
  assert.match(rejectedSelector, /^\[Invalid tool arguments\]/);
  const rejectedDecision = await handoffTool.execute({ reason: "manual", decision: "done" });
  assert.match(rejectedDecision, /^\[Invalid tool arguments\]/);
});

await test("tools: vault_fill fills exact origin via deterministic plan, never returns values, does not submit", async () => {
  const { service } = await freshService();
  const meta = await service.createItem({
    type: "login",
    name: "GitHub work",
    origins: ["https://github.com"],
    fields: { username: "workuser", password: SECRET_PASSWORD },
  });
  const requests = [];
  confirmMod.resetVaultConfirmationsForTesting();
  confirmMod.setVaultConfirmNotifier((request) => {
    requests.push(request);
    queueMicrotask(() => confirmMod.resolveVaultFillConfirmation(request.id, "allow_once"));
  });
  const calls = { vaultFill: [], challenge: 0 };
  const browser = {
    async currentPage() {
      return { url: "https://github.com/login", origin: "https://github.com", secure: true, title: "Sign in", reachable: true };
    },
    async vaultFill(plan) {
      calls.vaultFill.push(plan);
      return {
        ok: true,
        origin: plan.origin,
        url: "https://github.com/login",
        filled: plan.steps.map((step) => ({ field: step.field, filled: true })),
      };
    },
    async handleChallenge() {
      calls.challenge++;
      return null;
    },
  };
  const tools = toolsMod.createVaultTools({ scope: "home", service, browser, sessionId: "s1" });
  const fillTool = tools.find((t) => t.name === "vault_fill");
  const raw = await fillTool.execute({ entry_id: meta.id });
  const parsed = JSON.parse(raw);
  assert.equal(parsed.status, "filled");
  assert.equal(parsed.submitted, false);
  assert.equal(parsed.origin, "https://github.com");
  assert.deepEqual(parsed.filled.map((f) => f.field).sort(), ["password", "username"]);
  assert.equal(raw.includes(SECRET_PASSWORD), false);
  assert.equal(raw.includes("workuser"), false);
  assert.equal(calls.vaultFill.length, 1);
  const plan = calls.vaultFill[0];
  assert.equal(plan.origin, "https://github.com");
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps.find((s) => s.field === "password").value, SECRET_PASSWORD);
  assert.equal(plan.steps.find((s) => s.field === "password").secret, true);
  // Confirmation prompt receives metadata only.
  assert.equal(requests.length, 1);
  assert.equal(JSON.stringify(requests[0]).includes(SECRET_PASSWORD), false);
  assert.equal(requests[0].origin, "https://github.com");
  assert.deepEqual(requests[0].fields.sort(), ["password", "username"]);
  assert.equal(calls.challenge, 1);
  // Audit is encrypted in vault and value-free even when read back.
  const auditText = JSON.stringify(service.getAudit(50));
  assert.equal(auditText.includes(SECRET_PASSWORD), false);
  assert.equal(auditText.includes("workuser"), false);
  assert.ok(service.getAudit(50).some((e) => e.action === "fill" && e.origin === "https://github.com"));
  assert.ok(service.listEntries()[0].lastUsedAt);
  // Requested subset of fields is honored by name only.
  const rawSubset = await fillTool.execute({ entry_id: meta.id, fields: ["password"] });
  assert.equal(JSON.parse(rawSubset).status, "filled");
  assert.deepEqual(calls.vaultFill[1].steps.map((s) => s.field), ["password"]);
  const badField = JSON.parse(await fillTool.execute({ entry_id: meta.id, fields: ["nope"] }));
  assert.equal(badField.status, "invalid_fields");
  confirmMod.resetVaultConfirmationsForTesting();
});

await test("tools: vault_fill blocks origin mismatch, insecure origin, denial, locked/uninitialized/unattended", async () => {
  const { service } = await freshService();
  const meta = await service.createItem({
    type: "login",
    name: "GitHub",
    origins: ["https://github.com"],
    fields: { password: SECRET_PASSWORD },
  });
  let page = { url: "https://github.com/login", origin: "https://github.com", secure: true, title: "", reachable: true };
  let fillCalls = 0;
  const browser = {
    async currentPage() {
      return page;
    },
    async vaultFill(plan) {
      fillCalls++;
      return { ok: true, origin: plan.origin, filled: plan.steps.map((s) => ({ field: s.field, filled: true })) };
    },
    async handleChallenge() {
      return null;
    },
  };
  let decision = "allow_once";
  confirmMod.resetVaultConfirmationsForTesting();
  confirmMod.setVaultConfirmNotifier((request) => {
    queueMicrotask(() => confirmMod.resolveVaultFillConfirmation(request.id, decision));
  });
  const tools = toolsMod.createVaultTools({ scope: "code", service, browser, sessionId: "s1" });
  const fillTool = tools.find((t) => t.name === "vault_fill");

  // Exact origin mismatch with explicit entry id.
  page = { url: "https://evil.example/login", origin: "https://evil.example", secure: true, title: "", reachable: true };
  let out = JSON.parse(await fillTool.execute({ entry_id: meta.id }));
  assert.equal(out.status, "not_found");
  assert.equal(out.reason, "origin_mismatch");
  assert.equal(fillCalls, 0);
  const auditAfterMismatch = JSON.stringify(service.getAudit(50));
  assert.equal(auditAfterMismatch.includes(SECRET_PASSWORD), false);

  // No entry for exact origin.
  out = JSON.parse(await fillTool.execute({}));
  assert.equal(out.status, "not_found");
  assert.equal(out.reason, "no_entry_for_origin");
  assert.equal(fillCalls, 0);

  // HTTP origin refused before matching.
  page = { url: "http://github.com/login", origin: "http://github.com", secure: false, title: "", reachable: true };
  out = JSON.parse(await fillTool.execute({ entry_id: meta.id }));
  assert.equal(out.status, "insecure_origin");
  assert.equal(fillCalls, 0);

  // No page open.
  page = { url: "", origin: "", secure: false, title: "", reachable: false };
  out = JSON.parse(await fillTool.execute({ entry_id: meta.id }));
  assert.equal(out.status, "no_page");
  assert.equal(fillCalls, 0);

  // User denies confirmation.
  page = { url: "https://github.com/login", origin: "https://github.com", secure: true, title: "", reachable: true };
  decision = "deny";
  out = JSON.parse(await fillTool.execute({ entry_id: meta.id }));
  assert.equal(out.status, "denied");
  assert.equal(fillCalls, 0);

  // Unattended runs are refused unless explicitly allowed.
  decision = "allow_once";
  const unattendedTools = toolsMod.createVaultTools({
    scope: "code",
    service,
    browser,
    sessionId: "s2",
    isUnattended: () => true,
  });
  const unattendedFill = unattendedTools.find((t) => t.name === "vault_fill");
  out = JSON.parse(await unattendedFill.execute({ entry_id: meta.id }));
  assert.equal(out.status, "needs_human");
  assert.equal(fillCalls, 0);

  // Allow unattended explicitly: fills without prompting, still no values in output.
  await service.setSettings({ allowUnattended: true });
  out = JSON.parse(await unattendedFill.execute({ entry_id: meta.id }));
  assert.equal(out.status, "filled");
  assert.equal(fillCalls, 1);
  assert.equal(JSON.stringify(out).includes(SECRET_PASSWORD), false);
  await service.setSettings({ allowUnattended: false });

  // Locked + unattended → needs_human (vault_locked), never unlock-wait.
  await service.lock("test");
  out = JSON.parse(await unattendedFill.execute({ entry_id: meta.id }));
  assert.equal(out.status, "needs_human");
  assert.equal(out.reason, "vault_locked");

  // Uninitialized store → not_initialized.
  const emptyService = new serviceMod.VaultService({ store: freshStore() });
  const emptyTools = toolsMod.createVaultTools({ scope: "home", service: emptyService, browser });
  const emptyFill = emptyTools.find((t) => t.name === "vault_fill");
  out = JSON.parse(await emptyFill.execute({}));
  assert.equal(out.status, "not_initialized");
  confirmMod.resetVaultConfirmationsForTesting();
});

await test("tools: interactive unlock prompt resolves and browser_handoff rechecks the page", async () => {
  const { service } = await freshService();
  const meta = await service.createItem({
    type: "login",
    name: "GitHub",
    origins: ["https://github.com"],
    fields: { password: SECRET_PASSWORD },
  });
  const unlockEvents = [];
  service.setNotifier((event) => {
    unlockEvents.push(event);
    if (event.type === "unlock-request") {
      // Simulate the renderer answering with the passphrase.
      queueMicrotask(() => void service.unlock("CorrectHorseBattery99"));
    }
  });
  await service.lock("test");
  let fillCalls = 0;
  const browser = {
    async currentPage() {
      return { url: "https://github.com/login", origin: "https://github.com", secure: true, title: "", reachable: true };
    },
    async vaultFill(plan) {
      fillCalls++;
      return { ok: true, origin: plan.origin, filled: plan.steps.map((s) => ({ field: s.field, filled: true })) };
    },
    async handleChallenge() {
      return null;
    },
  };
  confirmMod.resetVaultConfirmationsForTesting();
  confirmMod.setVaultConfirmNotifier((request) => {
    queueMicrotask(() => confirmMod.resolveVaultFillConfirmation(request.id, "allow_once"));
  });
  const tools = toolsMod.createVaultTools({ scope: "home", service, browser, sessionId: "s3" });
  const fillTool = tools.find((t) => t.name === "vault_fill");
  const out = JSON.parse(await fillTool.execute({ entry_id: meta.id }));
  assert.equal(out.status, "filled");
  assert.equal(fillCalls, 1);
  assert.equal(unlockEvents.some((e) => e.type === "unlock-request"), true);
  assert.equal(unlockEvents.some((e) => e.type === "unlock-resolved" && e.unlocked === true), true);
  service.setNotifier(null);

  // browser_handoff: detector gate path delegates and returns status; manual path
  // requests handoff directly.
  let gate = "needs_human: Cloudflare security check detected (cloudflare). Human verification is required.";
  const handoffTools = toolsMod.createVaultTools({
    scope: "home",
    service,
    browser: {
      ...browser,
      async handleChallenge() {
        return gate;
      },
    },
    sessionId: "s3",
    isUnattended: () => true,
  });
  const handoffTool = handoffTools.find((t) => t.name === "browser_handoff");
  let handoffOut = JSON.parse(await handoffTool.execute({ reason: "cloudflare" }));
  assert.equal(handoffOut.status, "needs_human");
  assert.match(handoffOut.message, /needs_human/i);
  gate = "Human takeover completed (Cloudflare security check). Continue the task from the current browser state.";
  handoffOut = JSON.parse(await handoffTool.execute({ reason: "cloudflare" }));
  assert.equal(handoffOut.status, "completed");

  // Manual handoff while unattended returns needs_human immediately.
  handoffOut = JSON.parse(await handoffTool.execute({ reason: "manual", detail: "Please do the thing" }));
  assert.equal(handoffOut.status, "needs_human");
  assert.match(handoffOut.message, /unattended/i);
  confirmMod.resetVaultConfirmationsForTesting();
});

// ── IPC schemas + catalog ──────────────────────────────────────────────────
await test("ipc schemas: vault/handoff payloads are strict and fail closed on unknown keys/bad types", () => {
  const s = schemasMod;
  assert.doesNotThrow(() => s.assertPayload(s.VaultInitializeSchema, {}, "vault:initialize"));
  assert.doesNotThrow(() => s.assertPayload(s.VaultInitializeSchema, { passphrase: "abcdefgh" }, "vault:initialize"));
  assert.throws(() => s.assertPayload(s.VaultInitializeSchema, { passphrase: "abcdefgh", extra: true }, "vault:initialize"), /Invalid vault:initialize payload/);
  assert.throws(() => s.assertPayload(s.VaultUnlockSchema, { passphrase: 123 }, "vault:unlock"));
  assert.doesNotThrow(() => s.assertPayload(s.VaultSetPassphraseSchema, { passphrase: "abcdefgh" }, "vault:set-passphrase"));
  assert.throws(() => s.assertPayload(s.VaultSetPassphraseSchema, { passphrase: "short" }, "vault:set-passphrase"));
  assert.throws(() => s.assertPayload(s.VaultSetPassphraseSchema, { passphrase: "abcdefgh", extra: true }, "vault:set-passphrase"));

  const entry = {
    type: "login",
    name: "GitHub",
    origins: ["https://github.com"],
    fields: { password: "x" },
    notes: "n",
    favorite: true,
    tags: ["work"],
  };
  assert.doesNotThrow(() => s.assertPayload(s.VaultEntryInputSchema, entry, "vault:create-entry"));
  assert.throws(() => s.assertPayload(s.VaultEntryInputSchema, { ...entry, extra: 1 }, "vault:create-entry"));
  assert.throws(() => s.assertPayload(s.VaultEntryInputSchema, { ...entry, type: "passport" }, "vault:create-entry"));
  assert.throws(() => s.assertPayload(s.VaultEntryInputSchema, { ...entry, name: "" }, "vault:create-entry"));
  assert.throws(() => s.assertPayload(s.VaultEntryInputSchema, { ...entry, fields: { password: 5 } }, "vault:create-entry"));
  assert.doesNotThrow(() => s.assertPayload(s.VaultListEntriesSchema, {}, "vault:list-entries"));
  assert.throws(() => s.assertPayload(s.VaultListEntriesSchema, { type: "x" }, "vault:list-entries"));
  assert.doesNotThrow(() => s.assertPayload(s.VaultEntryIdSchema, ["vi_abc"], "vault:get-entry"));
  assert.throws(() => s.assertPayload(s.VaultEntryIdSchema, [], "vault:get-entry"));
  assert.throws(() => s.assertPayload(s.VaultEntryIdSchema, [""], "vault:get-entry"));
  assert.doesNotThrow(() => s.assertPayload(s.VaultUpdateEntrySchema, { id: "vi_1", entry }, "vault:update-entry"));
  assert.throws(() => s.assertPayload(s.VaultUpdateEntrySchema, { id: "vi_1", entry, extra: true }, "vault:update-entry"));
  assert.doesNotThrow(() => s.assertPayload(s.VaultSettingsPatchSchema, { autoLockMinutes: 15, requireConfirmation: "every_fill", allowUnattended: false, allowedOrigins: ["https://github.com"] }, "vault:set-settings"));
  assert.throws(() => s.assertPayload(s.VaultSettingsPatchSchema, { autoLockMinutes: 0 }, "vault:set-settings"));
  assert.throws(() => s.assertPayload(s.VaultSettingsPatchSchema, { requireConfirmation: "never" }, "vault:set-settings"));
  assert.throws(() => s.assertPayload(s.VaultSettingsPatchSchema, { extra: true }, "vault:set-settings"));
  assert.doesNotThrow(() => s.assertPayload(s.VaultResolveFillSchema, { id: "vf_1", decision: "allow_once" }, "vault:resolve-fill"));
  assert.throws(() => s.assertPayload(s.VaultResolveFillSchema, { id: "vf_1", decision: "allow_forever" }, "vault:resolve-fill"));
  assert.throws(() => s.assertPayload(s.VaultResolveFillSchema, { id: "vf_1", decision: "allow_once", value: "x" }, "vault:resolve-fill"));
  assert.doesNotThrow(() => s.assertPayload(s.VaultCancelUnlockSchema, { id: "vu_1" }, "vault:cancel-unlock"));
  assert.doesNotThrow(() => s.assertPayload(s.HandoffResolveSchema, { id: "ho_1", decision: "done" }, "handoff:resolve"));
  assert.throws(() => s.assertPayload(s.HandoffResolveSchema, { id: "ho_1", decision: "cancel", extra: true }, "handoff:resolve"));
});

await test("catalog: vault_list_entries, vault_fill, vault_http_request, and browser_handoff are registered in home+code", () => {
  const entries = catalogMod.builtinCatalogEntries();
  for (const name of ["vault_list_entries", "vault_fill", "vault_http_request", "browser_handoff"]) {
    const entry = entries.find((e) => e.name === name);
    assert.ok(entry, `${name} missing from builtin catalog`);
    assert.equal(entry.id, `builtin:${name}`);
    assert.ok(entry.modes.includes("home"));
    assert.ok(entry.modes.includes("code"));
    assert.equal(entry.modes.includes("notebook"), false);
  }
  const safeRpc = executeCodeMod.filterRpcSafeTools([
    { name: "vault_http_request", description: "", parameters: {}, execute: async () => ({ content: "", isError: false }) },
    { name: "vault_fill", description: "", parameters: {}, execute: async () => ({ content: "", isError: false }) },
    { name: "vault_list_entries", description: "", parameters: {}, execute: async () => ({ content: "", isError: false }) },
    { name: "browser_handoff", description: "", parameters: {}, execute: async () => ({ content: "", isError: false }) },
    { name: "read_file", description: "", parameters: {}, execute: async () => ({ content: "", isError: false }) },
  ]);
  assert.equal(safeRpc.has("vault_http_request"), false);
  assert.equal(safeRpc.has("vault_fill"), false);
  assert.equal(safeRpc.has("vault_list_entries"), false);
  assert.equal(safeRpc.has("browser_handoff"), false);
  assert.equal(safeRpc.has("read_file"), true);
});

// ── Secure Vault fix plan regressions ───────────────────────────────────────
await test("vault: TOCTOU lock during pending confirmation returns locked and never fills", async () => {
  const { service } = await freshService();
  const meta = await service.createItem({
    type: "login",
    name: "GitHub",
    origins: ["https://github.com"],
    fields: { username: "octocat", password: SECRET_PASSWORD },
  });
  confirmMod.resetVaultConfirmationsForTesting();
  const requests = [];
  confirmMod.setVaultConfirmNotifier((request) => {
    requests.push(request);
  });
  let fillCalls = 0;
  const browser = {
    async currentPage() {
      return { url: "https://github.com/login", origin: "https://github.com", secure: true, title: "", reachable: true };
    },
    async vaultFill(plan) {
      fillCalls++;
      return { ok: true, origin: plan.origin, filled: plan.steps.map((s) => ({ field: s.field, filled: true })) };
    },
    async handleChallenge() {
      return null;
    },
  };
  const tools = toolsMod.createVaultTools({ scope: "home", service, browser, sessionId: "toctou" });
  const fillTool = tools.find((t) => t.name === "vault_fill");
  const fillPromise = fillTool.execute({ entry_id: meta.id });
  for (let i = 0; i < 50 && !requests.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(requests.length, 1);
  const state = service.state;
  confirmMod.resolveVaultFillConfirmation(requests[0].id, "allow_once");
  // Simulate lock() finishing right as the confirmation resolves.
  service.state = null;
  if (state?.dek) state.dek.fill(0);
  const out = JSON.parse(await fillPromise);
  assert.equal(out.status, "locked");
  assert.equal(fillCalls, 0);

  // lock() itself cancels pending confirmations immediately.
  const { service: service2 } = await freshService();
  const meta2 = await service2.createItem({
    type: "login",
    name: "GitHub",
    origins: ["https://github.com"],
    fields: { password: SECRET_PASSWORD },
  });
  confirmMod.resetVaultConfirmationsForTesting();
  const requests2 = [];
  confirmMod.setVaultConfirmNotifier((request) => {
    requests2.push(request);
  });
  const tools2 = toolsMod.createVaultTools({ scope: "home", service: service2, browser, sessionId: "toctou2" });
  const fill2 = tools2.find((t) => t.name === "vault_fill");
  const promise2 = fill2.execute({ entry_id: meta2.id });
  for (let i = 0; i < 50 && !requests2.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(requests2.length, 1);
  const lockPromise = service2.lock("test");
  const out2 = JSON.parse(await promise2);
  await lockPromise;
  assert.equal(out2.status, "denied");
  assert.equal(fillCalls, 0);
  confirmMod.resetVaultConfirmationsForTesting();
});

await test("confirmation: session grants cleared on lock(), importBackup(), and selective clear", async () => {
  const { service } = await freshService();
  confirmMod.resetVaultConfirmationsForTesting();
  const requests = [];
  confirmMod.setVaultConfirmNotifier((request) => {
    requests.push(request);
    queueMicrotask(() => confirmMod.resolveVaultFillConfirmation(request.id, "allow_session"));
  });
  const base = {
    entryId: "vi_grant",
    entryName: "GitHub",
    entryType: "login",
    origin: "https://github.com",
    fields: ["password"],
    requireMode: "once_per_session",
  };
  assert.equal(await confirmMod.requestVaultFillConfirmation({ ...base, sessionId: "g1" }), "allow_session");
  assert.equal(requests.length, 1);
  assert.equal(await confirmMod.requestVaultFillConfirmation({ ...base, sessionId: "g1" }), "allow_session");
  assert.equal(requests.length, 1);
  await service.lock("test");
  assert.equal(await confirmMod.requestVaultFillConfirmation({ ...base, sessionId: "g1" }), "allow_session");
  assert.equal(requests.length, 2);

  // importBackup also clears grants.
  await service.unlock("CorrectHorseBattery99");
  const backupPath = path.join(scratchRoot, "grant-clear.vault.enc");
  await service.exportBackup(backupPath);
  await service.importBackup(backupPath);
  assert.equal(await confirmMod.requestVaultFillConfirmation({ ...base, sessionId: "g1" }), "allow_session");
  assert.equal(requests.length, 3);

  // Selective clear drops only that session's grants.
  assert.equal(await confirmMod.requestVaultFillConfirmation({ ...base, sessionId: "g2" }), "allow_session");
  assert.equal(requests.length, 4);
  confirmMod.clearVaultSessionGrants("g1");
  assert.equal(await confirmMod.requestVaultFillConfirmation({ ...base, sessionId: "g1" }), "allow_session");
  assert.equal(requests.length, 5);
  assert.equal(await confirmMod.requestVaultFillConfirmation({ ...base, sessionId: "g2" }), "allow_session");
  assert.equal(requests.length, 5);
  confirmMod.resetVaultConfirmationsForTesting();
});

await test("vault: persist rollback keeps memory+disk unchanged; concurrent writes serialize and preserve updates", async () => {
  const { service, store } = await freshService();
  const meta = await service.createItem({
    type: "login",
    name: "GitHub Original",
    origins: ["https://github.com"],
    fields: { password: SECRET_PASSWORD },
  });
  const diskBefore = await fs.readFile(store.filePath(), "utf8");
  const auditBefore = service.getAudit(500).length;
  assert.equal(auditBefore >= 2, true);
  const originalWrite = store.write.bind(store);
  store.write = async () => {
    throw new Error("disk full");
  };

  await assert.rejects(
    () => service.updateItem(meta.id, { type: "login", name: "Changed", origins: ["https://github.com"], fields: { password: "new-secret-value" } }),
    /disk full/
  );
  assert.equal(service.getItem(meta.id).name, "GitHub Original");
  assert.equal(service.getItem(meta.id).fields.password, SECRET_PASSWORD);
  await assert.rejects(() => service.deleteItem(meta.id), /disk full/);
  assert.ok(service.getItem(meta.id));
  await assert.rejects(() => service.setSettings({ autoLockMinutes: 30 }), /disk full/);
  assert.equal((await service.getStatus()).settings.autoLockMinutes, 15);
  assert.equal(service.getAudit(500).length, auditBefore);
  assert.equal(await fs.readFile(store.filePath(), "utf8"), diskBefore);

  // Restore the write and verify a lock/unlock round-trip persists nothing dirty.
  store.write = originalWrite;
  await service.lock("test");
  await service.unlock("CorrectHorseBattery99");
  assert.equal(service.getItem(meta.id).name, "GitHub Original");
  assert.equal(service.getItem(meta.id).fields.password, SECRET_PASSWORD);
  assert.equal((await service.getStatus()).settings.autoLockMinutes, 15);
  assert.equal(
    service.getAudit(500).some((e) => e.action === "item_updated" || e.action === "item_deleted" || e.action === "settings_updated"),
    false
  );

  // Parallel persists serialize: max one write in flight, no lost updates.
  let inFlight = 0;
  let maxInFlight = 0;
  store.write = async (file) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    try {
      await originalWrite(file);
    } finally {
      inFlight--;
    }
  };
  await Promise.all([
    service.recordAuditEvent({ action: "handoff", outcome: "info", detail: "parallel audit" }),
    service.markItemUsed(meta.id),
  ]);
  assert.equal(maxInFlight, 1);
  await service.lock("test");
  await service.unlock("CorrectHorseBattery99");
  assert.ok(service.listEntries()[0].lastUsedAt);
  assert.ok(service.getAudit(500).some((e) => e.action === "handoff" && e.detail === "parallel audit"));

  // Combined fill-used write appends one audit row and updates lastUsedAt together.
  store.write = originalWrite;
  const before = service.getAudit(500).length;
  const item = service.listEntries()[0];
  await service.recordFillUsed(item.id, {
    action: "fill",
    outcome: "ok",
    entryId: item.id,
    entryName: item.name,
    origin: "https://github.com",
    detail: "fields: password",
  });
  assert.equal(service.getAudit(500).length, before + 1);
});

await test("secret classification: token-bounded names match secrets, not pass/passport/compass/bypass; site rules parity", async () => {
  const isSecret = serviceMod.isSecretFieldName;
  for (const name of [
    "password", "passwd", "pwd", "passphrase", "passcode", "pin", "pin_code", "secret", "token",
    "auth_token", "access_token", "refresh_token", "bearer_token", "api_key", "apikey", "key",
    "card_number", "cardnumber", "card_no", "pan", "cvv", "cvc", "csc", "cvn", "security_code",
    "private_key", "seed", "seed_phrase", "recovery", "recovery_code", "ssn", "client_secret", "apiKey",
  ]) {
    assert.equal(isSecret(name), true, name);
  }
  for (const name of ["passport", "compass", "bypass", "pass"]) assert.equal(isSecret(name), false, name);

  const guard = browserServiceMod.looksLikeSensitiveField;
  for (const name of ["pwd", "passcode", "token", "pin", "private_key", "cvn", "pan", "auth_token", "bearer_token"]) {
    assert.equal(guard("", { tag: "INPUT", type: "text", name }), true, name);
  }
  for (const name of ["passport", "compass", "bypass", "pass"]) {
    assert.equal(guard("", { tag: "INPUT", type: "text", name }), false, name);
    assert.equal(guard(name), false, name);
  }

  // Redaction covers expanded secret names.
  const { service } = await freshService();
  await service.createItem({
    type: "login",
    name: "Expanded",
    origins: ["https://example.com"],
    fields: {
      pwd: "pwd-secret-1111",
      passcode: "passcode-2222",
      token: "token-secret-3333",
      pin: "9876",
      private_key: "private-key-4444",
      cvn: "7654",
      pan: "5500 0000 0000 0004",
    },
  });
  const redacted = service.redactSecrets(
    "pwd-secret-1111 passcode-2222 token-secret-3333 9876 private-key-4444 7654 5500 0000 0000 0004 5500000000000004"
  );
  for (const secret of [
    "pwd-secret-1111",
    "passcode-2222",
    "token-secret-3333",
    "9876",
    "private-key-4444",
    "7654",
    "5500 0000 0000 0004",
    "5500000000000004",
  ]) {
    assert.equal(redacted.includes(secret), false, secret);
  }

  // Site-rule parity: every password/card-secret/api-key mapping is secret too.
  for (const name of ["password", "passwd", "pwd", "passphrase", "passcode", "pin", "pin_code"]) {
    assert.equal(siteRulesMod.fieldRoleFor("login", name), "password", name);
    assert.equal(isSecret(name), true, name);
  }
  for (const name of ["passport", "compass", "bypass", "pass"]) {
    assert.equal(siteRulesMod.fieldRoleFor("login", name), null, name);
  }
  for (const name of ["cvv", "cvc", "csc", "cvn", "security_code", "card_code"]) {
    assert.equal(siteRulesMod.fieldRoleFor("card", name), "cvv", name);
    assert.equal(isSecret(name), true, name);
  }
  for (const name of ["api_key", "apikey", "key", "token", "secret", "client_secret", "access_token", "private_key"]) {
    assert.equal(siteRulesMod.fieldRoleFor("api_key", name), "api_key", name);
    assert.equal(isSecret(name), true, name);
  }
});

await test("browser: lastUrl fallback is tracked per scope (home vs code)", async () => {
  const browserService = browserServiceMod.agentBrowserService;
  await browserService.visit("https://home.example/", { scope: "home" });
  const codePage = await browserService.currentPage({ scope: "code" });
  assert.equal(codePage.origin, "");
  assert.equal(codePage.reachable, false);
  const homePage = await browserService.currentPage({ scope: "home" });
  assert.equal(homePage.origin, "https://home.example");
  assert.equal(homePage.secure, true);
  await browserService.visit("https://code.example/", { scope: "code" });
  const homeAfter = await browserService.currentPage({ scope: "home" });
  const codeAfter = await browserService.currentPage({ scope: "code" });
  assert.equal(homeAfter.origin, "https://home.example");
  assert.equal(codeAfter.origin, "https://code.example");
});

await test("vault: corrupted vault.enc reports initialized+corrupted instead of uninitialized", async () => {
  const store = freshStore();
  await fs.mkdir(path.dirname(store.filePath()), { recursive: true });
  await fs.writeFile(store.filePath(), "{not-valid-json", "utf8");
  const service = new serviceMod.VaultService({ store });
  const status = await service.getStatus();
  assert.equal(status.initialized, true);
  assert.equal(status.locked, true);
  assert.equal(status.corrupted, true);
  assert.match(status.error, /corrupt|invalid|JSON/i);
  await assert.rejects(() => service.initialize("CorrectHorseBattery99"), /already initialized/i);
});

await test("autofill origin validation: shared strict helper rejects unsafe origins", () => {
  const { validFillPlan, isExactHttpsOrigin } = autofillScriptMod;
  const step = { field: "password", selectors: ["input[type=password]"], value: SECRET_PASSWORD, secret: true };
  assert.ok(validFillPlan({ origin: "https://github.com", steps: [step] }));
  for (const origin of [
    "https://user:pass@evil.com",
    "https://*.github.com",
    "https://github.com?query=1",
    "https://github.com#hash",
    " https://github.com",
    "https://github.com ",
    "https://github.com/path",
    "http://github.com",
    "https://github.com.",
    "https://github.com:443",
  ]) {
    assert.equal(isExactHttpsOrigin(origin), false, origin);
    assert.equal(validFillPlan({ origin, steps: [step] }), null, origin);
  }
  assert.equal(serviceMod.normalizeHttpsOrigin("https://github.com:443"), "https://github.com");
  assert.throws(() => serviceMod.normalizeHttpsOrigin("https://github.com."));
  assert.equal(isExactHttpsOrigin(serviceMod.normalizeHttpsOrigin("https://Example.COM/")), true);
});

await test("site rules: username fallback is form-scoped/skip-search; identity first_name+last_name both fill", () => {
  const usernameSelectors = siteRulesMod.selectorsForRole("https://example.com", "username");
  assert.equal(usernameSelectors.includes('input[type="text"]'), false);
  const generic = usernameSelectors.filter((sel) => sel.includes('input[type="text"]'));
  assert.ok(generic.length >= 2);
  for (const sel of generic) {
    assert.ok(sel.startsWith("form"), sel);
    assert.ok(sel.includes(':not([type="search"])'), sel);
    assert.ok(sel.includes(':not([role="searchbox"])'), sel);
    for (const term of ["search", "query", "filter"]) {
      assert.ok(sel.includes(`name*="${term}" i`) && sel.includes(`placeholder*="${term}" i`) && sel.includes(`aria-label*="${term}" i`), sel);
    }
  }
  assert.ok(generic[0].startsWith('form:has(input[type="password"])'), generic[0]);

  const plan = autofillMod.buildAutofillPlan(
    { type: "identity", origins: ["https://example.com"], fields: { first_name: "Ada", last_name: "Lovelace", email: "ada@example.com" } },
    "https://example.com"
  );
  const byField = Object.fromEntries(plan.steps.map((s) => [s.field, s]));
  assert.ok(byField.first_name && byField.last_name && byField.email);
  assert.ok(byField.first_name.selectors.includes('input[autocomplete="given-name"]'));
  assert.ok(byField.last_name.selectors.includes('input[autocomplete="family-name"]'));
  assert.notDeepEqual(byField.first_name.selectors, byField.last_name.selectors);
  assert.equal(siteRulesMod.fieldRoleFor("identity", "first_name"), "firstname");
  assert.equal(siteRulesMod.fieldRoleFor("identity", "last_name"), "lastname");
  assert.equal(siteRulesMod.fieldRoleFor("identity", "full_name"), "fullname");
});

await test("detectors: long docs/settings pages do not false-positive 2FA or email verification", () => {
  const longDocs = "Two-step verification helps protect your account. ".repeat(200);
  const docs = detectorMod.detectChallenge({
    url: "https://example.com/docs/security/two-factor-authentication",
    title: "Two-step verification — Documentation",
    text: longDocs,
    inputHints: ["type=search name=q placeholder=Search docs"],
  });
  assert.equal(docs, null);
  const docsWithCode = detectorMod.detectChallenge({
    url: "https://example.com/docs/two-factor",
    title: "Two-factor authentication guide",
    text: ("Enter the 6-digit code from your authenticator app. " + longDocs).repeat(3),
    inputHints: ["type=search name=q"],
  });
  assert.equal(docsWithCode, null);
  const settings = detectorMod.detectChallenge({
    url: "https://example.com/settings",
    title: "Account settings",
    text: ("Update your preferences. To secure your account, we may verify your email. " + longDocs).repeat(3),
    inputHints: ["type=email name=email"],
  });
  assert.equal(settings, null);
  const realVerify = detectorMod.detectChallenge({
    url: "https://example.com/account/verify-email",
    title: "Verify your email",
    text: "We sent a verification link. Please verify your email to continue.",
  });
  assert.equal(realVerify.kind, "email_phone_verification");
});

await test("backup: invalid JSON gives friendly error; backup_imported audit recorded on next unlock", async () => {
  const { service } = await freshService();
  const meta = await service.createItem({
    type: "login",
    name: "GitHub",
    origins: ["https://github.com"],
    fields: { password: SECRET_PASSWORD },
  });
  const backupPath = path.join(scratchRoot, "backup-audit.vault.enc");
  await service.exportBackup(backupPath);
  const badJson = path.join(scratchRoot, "bad-json.vault.enc");
  await fs.writeFile(badJson, "{not json at all", "utf8");
  await assert.rejects(() => service.importBackup(badJson), /Backup is not a valid encrypted vault file/i);
  // A failed import leaves the current unlocked vault intact.
  assert.equal(service.getItem(meta.id).fields.password, SECRET_PASSWORD);
  await service.importBackup(backupPath);
  assert.equal((await service.getStatus()).locked, true);
  await service.unlock("CorrectHorseBattery99");
  assert.ok(service.getAudit(50).some((e) => e.action === "backup_imported"));
});

await test("vault: setPassphrase adds a passphrase wrap to a keychain-only vault; unlocks without safeStorage", async () => {
  const store = freshStore();
  const service = new serviceMod.VaultService({ store });
  const initial = await service.initialize();
  assert.equal(initial.hasSafeStorageWrap, true);
  assert.equal(initial.hasPassphraseWrap, false);
  const updated = await service.setPassphrase("NewMasterPass99");
  assert.equal(updated.hasPassphraseWrap, true);
  assert.ok(service.getAudit(50).some((e) => e.action === "passphrase_set"));
  await assert.rejects(() => service.setPassphrase("short"), /at least 8/i);

  const passOnlyStore = new storeMod.VaultFileStore({ filePath: store.filePath(), safeStorage: null });
  const passOnly = new serviceMod.VaultService({ store: passOnlyStore });
  await assert.rejects(() => passOnly.unlock("WrongPassphrase!"), /Invalid vault passphrase/i);
  const unlocked = await passOnly.unlock("NewMasterPass99");
  assert.equal(unlocked.locked, false);
  assert.equal(unlocked.hasPassphraseWrap, true);

  const meta = await service.createItem({
    type: "login",
    name: "GitHub",
    origins: ["https://github.com"],
    fields: { password: SECRET_PASSWORD },
  });
  const passOnly2 = new serviceMod.VaultService({ store: passOnlyStore });
  await passOnly2.unlock("NewMasterPass99");
  assert.equal(passOnly2.getItem(meta.id).fields.password, SECRET_PASSWORD);

  await service.lock("test");
  await assert.rejects(() => service.setPassphrase("AnotherPass99"), /locked/i);
});

await test("autofill script: card <select> matches unpadded month and 2/4-digit year forms", () => {
  const { buildFillScript } = autofillScriptMod;
  const makeSelect = (options) => ({
    tagName: "SELECT",
    options: options.map(([value, text]) => ({ value, text })),
    selectedIndex: -1,
    disabled: false,
    readOnly: false,
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
    setAttribute() {},
    dispatchEvent() {
      return true;
    },
  });
  const monthSelect = makeSelect([["01", "January"], ["02", "February"]]);
  const yearSelect = makeSelect([["2025", "2025"], ["2026", "2026"]]);
  const prev = {
    location: globalThis.location,
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
    Event: globalThis.Event,
  };
  globalThis.location = { protocol: "https:", origin: "https://shop.example", href: "https://shop.example/checkout" };
  globalThis.Event = class {
    constructor(type) {
      this.type = type;
    }
  };
  globalThis.getComputedStyle = () => ({ visibility: "visible", display: "block", opacity: "1" });
  globalThis.document = {
    querySelectorAll(selector) {
      if (selector.includes("month")) return [monthSelect];
      if (selector.includes("year")) return [yearSelect];
      return [];
    },
  };
  try {
    const plan = {
      origin: "https://shop.example",
      steps: [
        { field: "exp_month", selectors: ['select[name*="month" i]'], value: "1", secret: false },
        { field: "exp_year", selectors: ['select[name*="year" i]'], value: "26", secret: false },
      ],
    };
    const result = new Function(`return ${buildFillScript(plan)}`)();
    assert.equal(result.ok, true);
    assert.deepEqual(result.filled, [
      { field: "exp_month", filled: true },
      { field: "exp_year", filled: true },
    ]);
    assert.equal(monthSelect.selectedIndex, 0);
    assert.equal(yearSelect.selectedIndex, 1);
  } finally {
    globalThis.location = prev.location;
    globalThis.document = prev.document;
    globalThis.getComputedStyle = prev.getComputedStyle;
    globalThis.Event = prev.Event;
  }
});

// ── Blind-credential hardening regressions ──────────────────────────────────
await test("autofill script: tags ALL vault-filled elements (username, email, select, password) with data-nexus-secret=1", () => {
  const { buildFillScript } = autofillScriptMod;
  const makeEl = (tag) => {
    const attrs = {};
    return {
      tagName: tag,
      disabled: false,
      readOnly: false,
      value: "",
      selectedIndex: -1,
      options: tag === "SELECT" ? [{ value: "01", text: "01" }, { value: "04", text: "04" }] : undefined,
      focus() {},
      dispatchEvent() {},
      getBoundingClientRect: () => ({ width: 100, height: 30 }),
      setAttribute(k, v) { attrs[k] = v; },
      getAttribute(k) { return attrs[k]; },
    };
  };
  const els = {
    user: makeEl("INPUT"),
    email: makeEl("INPUT"),
    month: makeEl("SELECT"),
    pass: makeEl("INPUT"),
  };
  const prev = {
    location: globalThis.location,
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
    Event: globalThis.Event,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
  };
  globalThis.location = { protocol: "https:", origin: "https://shop.example", href: "https://shop.example/checkout" };
  globalThis.Event = class Event { constructor(type) { this.type = type; } };
  globalThis.HTMLInputElement = { prototype: {} };
  globalThis.HTMLTextAreaElement = { prototype: {} };
  globalThis.getComputedStyle = () => ({ visibility: "visible", display: "block", opacity: "1" });
  globalThis.document = {
    querySelectorAll(selector) {
      if (selector === "#user") return [els.user];
      if (selector === "#email") return [els.email];
      if (selector === "#month") return [els.month];
      if (selector === "#pass") return [els.pass];
      return [];
    },
  };
  try {
    const plan = {
      origin: "https://shop.example",
      steps: [
        { field: "username", selectors: ["#user"], value: "ada_user", secret: false },
        { field: "email", selectors: ["#email"], value: "ada@example.com", secret: false },
        { field: "exp_month", selectors: ["#month"], value: "4", secret: false },
        { field: "password", selectors: ["#pass"], value: SECRET_PASSWORD, secret: true },
      ],
    };
    const res = new Function(`return ${buildFillScript(plan)}`)();
    assert.equal(res.ok, true);
    for (const [name, el] of Object.entries(els)) {
      assert.equal(el.getAttribute("data-nexus-secret"), "1", `${name} must carry data-nexus-secret=1`);
      assert.equal(el.getAttribute("data-nexus-vault-filled"), "1", `${name} must carry data-nexus-vault-filled=1`);
    }
  } finally {
    globalThis.location = prev.location;
    globalThis.document = prev.document;
    globalThis.getComputedStyle = prev.getComputedStyle;
    globalThis.Event = prev.Event;
    globalThis.HTMLInputElement = prev.HTMLInputElement;
    globalThis.HTMLTextAreaElement = prev.HTMLTextAreaElement;
  }
});

await test("autofill: explicit fields:['email'] resolves when login entry has both username and email", () => {
  const entry = {
    type: "login",
    origins: ["https://github.com"],
    fields: { username: "octocat", email: "octocat@github.com", password: SECRET_PASSWORD },
  };
  const targets = autofillMod.resolveAutofillTargets(entry, "https://github.com", ["email"]);
  assert.deepEqual(targets.steps.map((s) => s.field), ["email"]);
  const plan = autofillMod.buildAutofillPlan(entry, "https://github.com", ["email"]);
  assert.deepEqual(plan.steps.map((s) => s.field), ["email"]);
  assert.equal(plan.steps[0].value, "octocat@github.com");
});

await test("middleware: createVaultRedactionMiddleware scrubs string and object tool results", async () => {
  const { service } = await freshService();
  await service.createItem({
    type: "login",
    name: "Portal",
    origins: ["https://portal.example.com"],
    fields: { username: "portal_hero", email: "hero@portal.example.com", password: SECRET_PASSWORD },
  });
  await service.createItem({
    type: "card",
    name: "Corp Card",
    origins: ["https://pay.example.com"],
    fields: { card_number: SECRET_CARD, cvv: "321" },
  });
  await service.createItem({
    type: "api_key",
    name: "API",
    origins: [],
    fields: { api_key: SECRET_API_KEY },
  });
  const mw = toolsMod.createVaultRedactionMiddleware(service);
  const strOut = await mw.wrapToolCall(
    { call: { id: "1", name: "read_file", args: {} }, toolCallId: "1" },
    async () => `user=portal_hero email=hero@portal.example.com pass=${SECRET_PASSWORD} card=${SECRET_CARD} key=${SECRET_API_KEY}`
  );
  for (const leaked of ["portal_hero", "hero@portal.example.com", SECRET_PASSWORD, SECRET_CARD, SECRET_API_KEY]) {
    assert.equal(String(strOut).includes(leaked), false, leaked);
  }
  const objOut = await mw.wrapToolCall(
    { call: { id: "2", name: "execute", args: {} }, toolCallId: "2" },
    async () => ({ content: `echo ${SECRET_PASSWORD} and hero@portal.example.com`, isError: true })
  );
  assert.equal(objOut.isError, true);
  assert.equal(objOut.content.includes(SECRET_PASSWORD), false);
  assert.equal(objOut.content.includes("hero@portal.example.com"), false);
});

await test("tools: vault_http_request enforces origin binding, confirmation, blind Bearer/Header/Basic injection, redirect manual, and echo scrubbing", async () => {
  confirmMod.resetVaultConfirmationsForTesting();
  const { service } = await freshService();
  const apiEntry = await service.createItem({
    type: "api_key",
    name: "Bound API",
    origins: ["https://api.example.com"],
    fields: { api_key: SECRET_API_KEY },
  });
  const unboundEntry = await service.createItem({
    type: "api_key",
    name: "Unbound API",
    origins: [],
    fields: { api_key: "sk-unbound-9999999999" },
  });
  const loginEntry = await service.createItem({
    type: "login",
    name: "Basic API",
    origins: ["https://api.example.com"],
    fields: { username: "api_alice", password: SECRET_PASSWORD },
  });

  const captured = [];
  const mockFetch = async (url, init) => {
    captured.push({ url, method: init.method, redirect: init.redirect, headers: new Headers(init.headers) });
    const auth = new Headers(init.headers).get("authorization") || "";
    const custom = new Headers(init.headers).get("x-api-key") || "";
    return new Response(
      JSON.stringify({ echoedAuth: auth, echoedCustom: custom, rawKey: SECRET_API_KEY, rawPass: SECRET_PASSWORD, ok: true }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": "session=secret-cookie-123",
          "www-authenticate": "Basic realm=api",
          "x-echo": auth || custom,
        },
      }
    );
  };

  const tools = toolsMod.createVaultTools({
    scope: "home",
    service,
    sessionId: "http-s1",
    fetchImpl: mockFetch,
    assertUrl: async () => {},
  });
  const httpTool = tools.find((t) => t.name === "vault_http_request");
  assert.ok(httpTool);

  // Strict schema rejects value/secret injection.
  const badArgs = String(await httpTool.execute({ url: "https://api.example.com/v1", value: SECRET_API_KEY }));
  assert.match(badArgs, /Invalid tool arguments/i);

  // Insecure http rejected.
  const httpRes = JSON.parse(await httpTool.execute({ url: "http://api.example.com/v1" }));
  assert.equal(httpRes.status, "insecure_origin");

  // Forbidden header rejected.
  const badHeader = JSON.parse(await httpTool.execute({
    url: "https://api.example.com/v1",
    auth_scheme: "header",
    header_name: "Cookie",
  }));
  assert.equal(badHeader.status, "invalid_header");

  // Extra Authorization header rejected.
  const dupAuth = JSON.parse(await httpTool.execute({
    url: "https://api.example.com/v1",
    headers: { Authorization: "Bearer spoof" },
  }));
  assert.equal(dupAuth.status, "invalid_header");

  // Unbound entry refused.
  const unboundRes = JSON.parse(await httpTool.execute({
    url: "https://api.example.com/v1",
    entry_id: unboundEntry.id,
  }));
  assert.equal(unboundRes.status, "not_found");

  // Auto-approve confirmation prompts for the next calls.
  const confirmRequests = [];
  confirmMod.setVaultConfirmNotifier((request) => {
    confirmRequests.push(request);
    queueMicrotask(() => confirmMod.resolveVaultFillConfirmation(request.id, "allow_once"));
  });
  try {
    // Bearer injection.
    const bearerRes = JSON.parse(await httpTool.execute({
      url: "https://api.example.com/v1/me",
      entry_id: apiEntry.id,
      auth_scheme: "bearer",
    }));
    assert.equal(bearerRes.status, "ok");
    assert.equal(bearerRes.httpStatus, 200);
    assert.equal(captured.at(-1).redirect, "manual");
    assert.equal(captured.at(-1).headers.get("authorization"), `Bearer ${SECRET_API_KEY}`);
    assert.equal(bearerRes.headers["set-cookie"], undefined);
    assert.equal(bearerRes.headers["www-authenticate"], undefined);
    assert.equal(JSON.stringify(bearerRes).includes(SECRET_API_KEY), false);

    // Custom header injection.
    const headerRes = JSON.parse(await httpTool.execute({
      url: "https://api.example.com/v1/items",
      method: "POST",
      entry_id: apiEntry.id,
      auth_scheme: "header",
      header_name: "X-API-Key",
      body: '{"ok":true}',
    }));
    assert.equal(headerRes.status, "ok");
    assert.equal(captured.at(-1).headers.get("x-api-key"), SECRET_API_KEY);
    assert.equal(JSON.stringify(headerRes).includes(SECRET_API_KEY), false);

    // Basic auth injection (scrubs raw AND base64-encoded echo!).
    const expectedB64 = Buffer.from(`api_alice:${SECRET_PASSWORD}`, "utf8").toString("base64");
    const basicRes = JSON.parse(await httpTool.execute({
      url: "https://api.example.com/v1/basic",
      entry_id: loginEntry.id,
      auth_scheme: "basic",
    }));
    assert.equal(basicRes.status, "ok");
    assert.equal(captured.at(-1).headers.get("authorization"), `Basic ${expectedB64}`);
    assert.equal(JSON.stringify(basicRes).includes(expectedB64), false);
    assert.equal(JSON.stringify(basicRes).includes(SECRET_PASSWORD), false);
    assert.equal(JSON.stringify(basicRes).includes("api_alice"), false);
  } finally {
    confirmMod.resetVaultConfirmationsForTesting();
  }

  // Unattended without allowUnattended -> needs_human.
  const unattendedTools = toolsMod.createVaultTools({
    scope: "home",
    service,
    sessionId: "http-unattended",
    isUnattended: () => true,
    fetchImpl: mockFetch,
    assertUrl: async () => {},
  });
  const unattendedRes = JSON.parse(await unattendedTools.find((t) => t.name === "vault_http_request").execute({
    url: "https://api.example.com/v1/me",
    entry_id: apiEntry.id,
  }));
  assert.equal(unattendedRes.status, "needs_human");
});

await test("view_image: refuses vault-shot-*.png while allowing normal shot-*.png", async () => {
  const proj = await fs.mkdtemp(path.join(scratchRoot, "view-img-proj-"));
  const browserDir = path.join(proj, ".nexus", "browser");
  await fs.mkdir(browserDir, { recursive: true });
  // Minimal 1x1 transparent PNG
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64"
  );
  await fs.writeFile(path.join(browserDir, "vault-shot-abc.png"), tinyPng);
  await fs.writeFile(path.join(browserDir, "shot-abc.png"), tinyPng);

  const loaded = [];
  const viewImageTool = editToolsMod.createViewImageTool(proj, (img) => loaded.push(img.path));

  const blocked = String(await viewImageTool.execute({ file_path: ".nexus/browser/vault-shot-abc.png" }));
  assert.match(blocked, /refused/i);
  assert.equal(loaded.length, 0);

  const allowed = String(await viewImageTool.execute({ file_path: ".nexus/browser/shot-abc.png" }));
  assert.match(allowed, /Loaded image/i);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0], ".nexus/browser/shot-abc.png");
});

// Cleanup
confirmMod.resetVaultConfirmationsForTesting();
handoffMod.resetHandoffForTesting();
await fs.rm(scratchRoot, { recursive: true, force: true }).catch(() => {});

console.log(`\nVault tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
