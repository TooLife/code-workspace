import test from "node:test";
import assert from "node:assert/strict";
import {
  assistantAuthenticated,
  checkAssistant,
  clearAssistant,
  initializeAssistant,
  assistantSnapshot,
  closeAssistant,
  ensureLocalCapability,
  subscribeAssistant,
} from "../apps/web/src/features/assistant/controller.ts";

async function connectedAssistant(t) {
  const saved = new Map([
    [
      "cwm.assistant.picker-user",
      JSON.stringify({ deviceId: "device", bindingId: "binding", secret: "test" }),
    ],
  ]);
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: (key) => saved.delete(key),
    },
  });
  t.after(() => {
    if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor);
    else delete globalThis.localStorage;
  });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", () => timeout(5));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/directories/select")) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 30);
        init.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(init.signal.reason);
          },
          { once: true },
        );
      });
      return Response.json({ path: "/tmp/selected-directory" });
    }
    if (url.endsWith("/health")) return Response.json({ protocol: 1, deviceId: "device" });
    if (url.endsWith("/capabilities")) return Response.json({ ready: true });
    if (url.endsWith("/assistant/grants")) return Response.json({ token: "test-grant" });
    throw new Error(`Unexpected request: ${url}`);
  });
  t.after(clearAssistant);
  initializeAssistant("picker-user");
  await checkAssistant();
  closeAssistant();
}

test("native directory selection waits for user input beyond the normal request timeout", async (t) => {
  await connectedAssistant(t);
  const result = await assistantAuthenticated("/directories/select", { method: "POST" });
  assert.equal(result.path, "/tmp/selected-directory");
  const cancelled = new AbortController();
  const pending = assistantAuthenticated("/directories/select", {
    method: "POST",
    signal: cancelled.signal,
  });
  setTimeout(() => cancelled.abort(new Error("User cancelled")), 10);
  await assert.rejects(pending, /User cancelled/);
});

test("connected background queries cannot reopen onboarding through reentrant status updates", async (t) => {
  await connectedAssistant(t);
  const events = [];
  let refetched = false;
  let nested;
  const unsubscribe = subscribeAssistant(() => {
    const state = assistantSnapshot();
    events.push({ status: state.status, open: state.open });
    if (state.status === "connected" && !refetched) {
      refetched = true;
      nested = ensureLocalCapability();
    }
  });
  t.after(unsubscribe);
  const request = ensureLocalCapability();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    events.some((event) => event.open),
    false,
    JSON.stringify(events),
  );
  await request;
  await nested;
});
