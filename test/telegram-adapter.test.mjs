// Telegram adapter tests (electron/gateway/telegram-adapter.ts) with an
// injected fetch — no network. Covers getMe validation, long-poll dispatch for
// messages + callback queries, offset advancement, send/edit/callback payload
// shapes, keyboard serialization, error handling and message splitting.
import test from "node:test";
import assert from "node:assert/strict";
import { createTelegramAdapter, testTelegramToken } from "../dist-electron/gateway/telegram-adapter.js";
import { splitMessageText } from "../dist-electron/gateway/types.js";

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

function createFakeTelegram(overrides = {}) {
  const calls = [];
  const updates = [];
  let messageId = 100;
  const fetchImpl = async (url, init) => {
    const method = url.split("/").pop();
    const body = JSON.parse(init.body || "{}");
    calls.push({ method, body, url, signal: init.signal });
    if (overrides[method]) {
      const result = overrides[method](body, init);
      return result && typeof result.then === "function" ? await result : result;
    }
    if (method === "getMe") return jsonResponse({ ok: true, result: { username: "nexus_test_bot" } });
    if (method === "getUpdates") {
      if (init.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      const next = updates.shift();
      if (next === "block") {
        return await new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        });
      }
      return jsonResponse(next ?? { ok: true, result: [] });
    }
    if (method === "sendMessage") return jsonResponse({ ok: true, result: { message_id: ++messageId } });
    if (method === "editMessageText") return jsonResponse({ ok: true, result: { message_id: body.message_id } });
    if (method === "answerCallbackQuery") return jsonResponse({ ok: true, result: true });
    return jsonResponse({ ok: true, result: true });
  };
  return { fetchImpl, calls, updates };
}

async function waitFor(predicate, label = "condition", tries = 100) {
  for (let i = 0; i < tries; i++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("telegram adapter: validates token with getMe, dispatches messages and advances the offset", async () => {
  const fake = createFakeTelegram();
  fake.updates.push({
    ok: true,
    result: [{
      update_id: 10,
      message: { message_id: 55, chat: { id: 12345 }, from: { id: 77, username: "alice" }, text: "hello nexus" },
    }],
  });
  const adapter = createTelegramAdapter({ id: "chan-1", token: "123:abc", fetchImpl: fake.fetchImpl, pollTimeoutSec: 0, retryDelayMs: 10 });
  const messages = [];
  await adapter.start({
    onMessage: (message) => { messages.push(message); },
  });
  try {
    assert.equal(adapter.botUsername, "nexus_test_bot");
    assert.equal(adapter.isRunning(), true);
    await waitFor(() => messages.length === 1, "message dispatch");
    assert.deepEqual(messages[0], {
      channelId: "chan-1",
      chatId: "12345",
      userId: "77",
      username: "alice",
      text: "hello nexus",
      messageId: "55",
    });
    await waitFor(() => fake.calls.filter((call) => call.method === "getUpdates").length >= 2, "second poll");
    const polls = fake.calls.filter((call) => call.method === "getUpdates");
    assert.equal(polls[0].body.offset, 0);
    assert.equal(polls[0].body.allowed_updates.includes("message"), true);
    assert.equal(polls[0].body.allowed_updates.includes("callback_query"), true);
    assert.equal(polls[1].body.offset, 11, "offset advances past the processed update_id");
    assert.match(fake.calls[0].url, /\/bot123:abc\/getMe$/);
  } finally {
    await adapter.stop();
  }
  assert.equal(adapter.isRunning(), false);
});

test("telegram adapter: dispatches callback queries and answers cleared-chat callbacks", async () => {
  const fake = createFakeTelegram();
  fake.updates.push({
    ok: true,
    result: [
      {
        update_id: 20,
        callback_query: {
          id: "cb-1",
          from: { id: 3 },
          data: "approval:approval_x:once",
          message: { message_id: 9, chat: { id: 555 } },
        },
      },
      {
        update_id: 21,
        callback_query: { id: "cb-2", data: "orphan" },
      },
    ],
  });
  const adapter = createTelegramAdapter({ id: "chan-1", token: "123:abc", fetchImpl: fake.fetchImpl, pollTimeoutSec: 0, retryDelayMs: 10 });
  const callbacks = [];
  await adapter.start({ onMessage: () => {}, onCallback: (callback) => { callbacks.push(callback); } });
  try {
    await waitFor(() => callbacks.length === 1 && fake.calls.some((call) => call.method === "answerCallbackQuery"), "callback dispatch");
    assert.deepEqual(callbacks[0], {
      channelId: "chan-1",
      chatId: "555",
      userId: "3",
      username: undefined,
      callbackId: "cb-1",
      data: "approval:approval_x:once",
      messageId: "9",
    });
    const answer = fake.calls.find((call) => call.method === "answerCallbackQuery");
    assert.equal(answer.body.callback_query_id, "cb-2");
    assert.match(answer.body.text, /no longer available/i);
  } finally {
    await adapter.stop();
  }
});

test("telegram adapter: send / edit / answerCallback build correct Bot API payloads", async () => {
  const fake = createFakeTelegram();
  const adapter = createTelegramAdapter({ id: "chan-1", token: "123:abc", fetchImpl: fake.fetchImpl, pollTimeoutSec: 0, retryDelayMs: 10 });
  await adapter.start({ onMessage: () => {} });
  try {
    const sentId = await adapter.send("555", {
      text: "Pick one",
      replyToMessageId: "42",
      keyboard: [[
        { label: "Allow once", data: "approval:a:once" },
        { label: "Deny", data: "approval:a:deny" },
      ]],
    });
    assert.equal(sentId, "101");
    const sendCall = fake.calls.find((call) => call.method === "sendMessage");
    assert.deepEqual(sendCall.body, {
      chat_id: "555",
      text: "Pick one",
      reply_to_message_id: 42,
      reply_markup: {
        inline_keyboard: [[
          { text: "Allow once", callback_data: "approval:a:once" },
          { text: "Deny", callback_data: "approval:a:deny" },
        ]],
      },
    });

    assert.equal(await adapter.edit("555", "101", { text: "Updated" }), true);
    const editCall = fake.calls.find((call) => call.method === "editMessageText");
    assert.deepEqual(editCall.body, { chat_id: "555", message_id: 101, text: "Updated" });
    assert.equal(await adapter.edit("555", "not-a-number", { text: "x" }), false);

    await adapter.answerCallback("cb-1", "Approved");
    const answerCall = fake.calls.find((call) => call.method === "answerCallbackQuery");
    assert.deepEqual(answerCall.body, { callback_query_id: "cb-1", text: "Approved" });

    await assert.rejects(
      () => adapter.send("555", { text: "x", keyboard: [[{ label: "Bad", data: "x".repeat(70) }]] }),
      /64 bytes/,
    );
  } finally {
    await adapter.stop();
  }
});

test("telegram adapter: edit treats 'message is not modified' as success and other errors as failure", async () => {
  let mode = "unchanged";
  const fake = createFakeTelegram({
    editMessageText: () => mode === "unchanged"
      ? jsonResponse({ ok: false, description: "Bad Request: message is not modified" }, 400)
      : jsonResponse({ ok: false, description: "Bad Request: message to edit not found" }, 400),
  });
  const adapter = createTelegramAdapter({ id: "chan-1", token: "123:abc", fetchImpl: fake.fetchImpl, pollTimeoutSec: 0, retryDelayMs: 10 });
  await adapter.start({ onMessage: () => {} });
  try {
    assert.equal(await adapter.edit("555", "101", { text: "same" }), true);
    mode = "missing";
    assert.equal(await adapter.edit("555", "101", { text: "x" }), false);
    assert.match(String(adapter.lastError), /message to edit not found/);
  } finally {
    await adapter.stop();
  }
});

test("telegram adapter: bad token fails start with a clear error", async () => {
  const fake = createFakeTelegram({
    getMe: () => jsonResponse({ ok: false, description: "Unauthorized" }, 401),
  });
  const adapter = createTelegramAdapter({ id: "chan-1", token: "bad:token", fetchImpl: fake.fetchImpl, pollTimeoutSec: 0 });
  await assert.rejects(() => adapter.start({ onMessage: () => {} }), /getMe: Unauthorized/);
  assert.equal(adapter.isRunning(), false);
  assert.match(String(adapter.lastError), /Unauthorized/);
});

test("telegram adapter: polling errors retry and clear once a poll succeeds", async () => {
  let calls = 0;
  const fake = createFakeTelegram({
    getUpdates: () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ ok: false, description: "Conflict: terminated by other getUpdates" }, 409);
      return jsonResponse({ ok: true, result: [] });
    },
  });
  const adapter = createTelegramAdapter({ id: "chan-1", token: "123:abc", fetchImpl: fake.fetchImpl, pollTimeoutSec: 0, retryDelayMs: 10, maxRetryDelayMs: 20 });
  await adapter.start({ onMessage: () => {} });
  try {
    await waitFor(() => calls >= 2, "retry poll");
    await waitFor(() => adapter.lastError === undefined, "error clears");
  } finally {
    await adapter.stop();
  }
});

test("testTelegramToken validates tokens via getMe", async () => {
  const okFake = createFakeTelegram();
  assert.deepEqual(await testTelegramToken("123:abc", { fetchImpl: okFake.fetchImpl }), { ok: true, username: "nexus_test_bot" });
  const badFake = createFakeTelegram({ getMe: () => jsonResponse({ ok: false, description: "Unauthorized" }, 401) });
  const bad = await testTelegramToken("bad", { fetchImpl: badFake.fetchImpl });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Unauthorized/);
  assert.equal((await testTelegramToken("", { fetchImpl: okFake.fetchImpl })).ok, false);
});

test("splitMessageText chunks long replies under the limit and keeps content", () => {
  assert.deepEqual(splitMessageText("short"), ["short"]);
  const paragraph = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu";
  const text = Array.from({ length: 120 }, (_, i) => `${i}:${paragraph}`).join("\n");
  const chunks = splitMessageText(text, 400);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 400, `chunk too long: ${chunk.length}`);
  const joined = chunks.join("\n");
  assert.ok(joined.includes("0:alpha"));
  assert.ok(joined.includes("119:alpha"));
  const noSpaces = "x".repeat(950);
  const hard = splitMessageText(noSpaces, 400);
  assert.deepEqual(hard.map((chunk) => chunk.length), [400, 400, 150]);
});

test("telegram adapter: a throwing message handler is logged and polling continues", async () => {
  const logs = [];
  const fake = createFakeTelegram();
  fake.updates.push({
    ok: true,
    result: [
      { update_id: 1, message: { message_id: 1, chat: { id: 42 }, text: "first" } },
      { update_id: 2, message: { message_id: 2, chat: { id: 42 }, text: "second" } },
    ],
  });
  const adapter = createTelegramAdapter({
    id: "chan-1",
    token: "123:abc",
    fetchImpl: fake.fetchImpl,
    pollTimeoutSec: 0,
    retryDelayMs: 10,
    logger: (message) => logs.push(message),
  });
  const seen = [];
  await adapter.start({
    onMessage: (message) => {
      seen.push(message.text);
      if (message.text === "first") throw new Error("handler exploded");
    },
  });
  try {
    await waitFor(() => seen.length === 2, "second update processed after handler error");
    assert.deepEqual(seen, ["first", "second"]);
    assert.ok(logs.some((line) => /message handler failed: handler exploded/.test(line)));
  } finally {
    await adapter.stop();
  }
});
