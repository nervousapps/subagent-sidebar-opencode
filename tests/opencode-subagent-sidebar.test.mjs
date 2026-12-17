import test from "node:test";
import assert from "node:assert/strict";
import { createTracker } from "../tracker.mjs";

const flush = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function clock() {
  let now = 0,
    serial = 0;
  const timers = new Map(),
    activity = [];
  return {
    timers,
    activity,
    schedule(fn, delay) {
      activity.push("schedule");
      const id = ++serial;
      timers.set(id, { fn, at: now + delay });
      return id;
    },
    cancel(id) {
      activity.push("cancel");
      timers.delete(id);
    },
    async advance(ms) {
      const target = now + ms;
      while (true) {
        const next = [...timers.entries()].sort(
          (a, b) => a[1].at - b[1].at || a[0] - b[0],
        )[0];
        if (!next || next[1].at > target) break;
        now = next[1].at;
        timers.delete(next[0]);
        next[1].fn();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}
function fixture({
  active = {},
  sessions = {},
  activeFn,
  getFn,
  intervalMs,
  deadlineMs,
  onPublish,
} = {}) {
  const time = clock();
  const listeners = new Map(),
    states = [],
    calls = [],
    activeCalls = [],
    subscriptions = [];
  const client = {
    session: {
      active(options) {
        activeCalls.push(options);
        return activeFn ? activeFn(options, activeCalls.length) : active;
      },
      get({ sessionID }, options) {
        calls.push({ id: sessionID, ...options });
        return getFn
          ? getFn(sessionID, options, calls.length)
          : (sessions[sessionID] ??
              (sessionID === "s" ? { id: "s" } : undefined));
      },
    },
  };
  const tracker = createTracker({
    client,
    subscribe(type, fn) {
      subscriptions.push(["subscribe", type]);
      assert.ok(!listeners.has(type));
      listeners.set(type, fn);
      return () => {
        subscriptions.push(["unsubscribe", type]);
        listeners.delete(type);
      };
    },
    publish(state) {
      states.push(state);
      onPublish?.(state);
    },
    schedule: time.schedule,
    cancel: time.cancel,
    intervalMs,
    deadlineMs,
  });
  return {
    time,
    tracker,
    states,
    calls,
    activeCalls,
    listeners,
    subscriptions,
    event: (name) => listeners.get(name)?.({}),
    last: () => states.at(-1),
  };
}
const running = (...ids) =>
  Object.fromEntries(ids.map((id) => [id, { type: "running" }]));
const ready = (rows = [], incomplete = false) => ({
  kind: "ready",
  rows,
  incomplete,
});
const loading = { kind: "loading", rows: [] };
const unavailable = { kind: "unavailable", rows: [] };
const row = (id, agent = "", title = "") => ({ id, agent, title });

test("proves direct and nested active descendants, sharing ancestry and excluding unrelated sessions", async () => {
  const f = fixture({
    active: running("root", "child", "grand", "sibling", "other"),
    sessions: {
      child: { id: "child", parentID: "root", agent: "worker", title: "Child" },
      grand: {
        id: "grand",
        parentID: "child",
        agent: "worker",
        title: "Grand",
      },
      sibling: { id: "sibling", parentID: "root" },
      other: { id: "other" },
      root: { id: "root" },
      inactive: { id: "inactive", parentID: "root" },
    },
  });
  f.tracker.setSession("root");
  assert.deepEqual(f.last(), loading);
  await f.time.advance(25);
  assert.deepEqual(
    f.last(),
    ready([
      row("sibling"),
      row("child", "worker", "Child"),
      row("grand", "worker", "Grand"),
    ]),
  );
  assert.equal(f.calls.filter((call) => call.id === "child").length, 1);
  assert.equal(f.calls.filter((call) => call.id === "root").length, 1);
  assert.ok(!f.calls.some((call) => call.id === "inactive"));
  f.tracker.setSession("child");
  await f.time.advance(25);
  assert.deepEqual(
    f.last(),
    ready([
      row("sibling"),
      row("child", "worker", "Child"),
      row("grand", "worker", "Grand"),
    ]),
  );
  f.tracker.dispose();
});

test("cycles, failed lookups, malformed records and parents are partial; roots are not", async () => {
  const f = fixture({
    active: running(
      "cycle",
      "missing",
      "wrong",
      "badparent",
      "rooted",
      "reject",
    ),
    getFn(id) {
      if (id === "reject") throw new Error("secret");
      return {
        cycle: { id: "cycle", parentID: "cycle" },
        wrong: { id: "other" },
        badparent: { id, parentID: "" },
        rooted: { id },
      }[id];
    },
  });
  f.tracker.setSession("selected");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([], true));
  assert.ok(!JSON.stringify(f.states).includes("secret"));
  f.tracker.dispose();
  const root = fixture({
    active: running("a"),
    sessions: { s: { id: "s" }, a: { id: "a" } },
  });
  root.tracker.setSession("s");
  await root.time.advance(25);
  assert.deepEqual(root.last(), ready());
  root.tracker.dispose();
});

test("malformed throwing records do not prevent other candidates being proven", async () => {
  const broken = {
    id: "broken",
    get parentID() {
      throw Error("sensitive");
    },
  };
  const f = fixture({
    active: running("broken", "good"),
    sessions: { broken, good: { id: "good", parentID: "s" } },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([row("good")], true));
  f.tracker.dispose();
});

test("deadlines distinguish snapshot timeout from partial ancestry timeout", async () => {
  const pending = deferred();
  const f = fixture({ activeFn: () => pending.promise });
  f.tracker.setSession("s");
  await f.time.advance(25);
  await f.time.advance(3000);
  assert.deepEqual(f.last(), unavailable);
  assert.equal(f.activeCalls[0].signal.aborted, true);
  pending.resolve(running("late"));
  await flush();
  assert.deepEqual(f.last(), unavailable);
  f.tracker.dispose();
  const slow = deferred();
  const g = fixture({
    active: running("fast", "slow"),
    getFn: (id) =>
      id === "s"
        ? { id }
        : id === "fast"
          ? { id, parentID: "s" }
          : slow.promise,
  });
  g.tracker.setSession("s");
  await g.time.advance(25);
  await g.time.advance(3000);
  assert.deepEqual(g.last(), ready([row("fast")], true));
  slow.resolve({ id: "slow", parentID: "s" });
  await flush();
  assert.deepEqual(g.last(), ready([row("fast")], true));
  g.tracker.dispose();
});

test("invalidation replaces an abort-ignoring round after coalescing, with no late publication", async () => {
  const old = deferred();
  const f = fixture({
    activeFn: (_, n) => (n === 1 ? old.promise : running("new")),
    sessions: { new: { id: "new", parentID: "s" } },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  f.event("session.created");
  f.event("session.execution.started");
  assert.equal(f.activeCalls[0].signal.aborted, true);
  assert.deepEqual(f.last(), loading);
  await f.time.advance(24);
  assert.equal(f.activeCalls.length, 1);
  await f.time.advance(1);
  assert.equal(f.activeCalls.length, 2);
  assert.deepEqual(f.last(), ready([row("new")]));
  old.resolve(running("old"));
  await flush();
  assert.deepEqual(f.last(), ready([row("new")]));
  f.tracker.dispose();
});

test("abort listener event reentry coalesces one replacement without stale work", async () => {
  const old = deferred();
  let f,
    aborts = 0;
  f = fixture({
    activeFn: ({ signal }, count) => {
      if (count !== 1) return running("new");
      signal.addEventListener("abort", () => {
        aborts++;
        f.event("session.deleted");
      });
      return old.promise;
    },
    sessions: { new: { id: "new", parentID: "s" } },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  const before = f.states.length;
  assert.doesNotThrow(() => f.event("session.created"));
  assert.equal(aborts, 1);
  assert.deepEqual(f.states.slice(before), [loading]);
  assert.equal(f.time.timers.size, 1);
  await f.time.advance(24);
  assert.equal(f.activeCalls.length, 1);
  await f.time.advance(1);
  assert.equal(f.activeCalls.length, 2);
  assert.deepEqual(f.last(), ready([row("new")]));
  const states = [...f.states],
    activity = [...f.time.activity];
  old.resolve(running("old"));
  await flush();
  assert.deepEqual(f.states, states);
  assert.deepEqual(f.time.activity, activity);
  assert.deepEqual(
    f.calls.map(({ id }) => id),
    ["s", "new"],
  );
  f.tracker.dispose();
});

test("abort listener disposal prevents outer invalidation and any later activity", async () => {
  const old = deferred();
  let f, snapshot;
  f = fixture({
    activeFn: ({ signal }) => {
      signal.addEventListener("abort", () => {
        f.tracker.dispose();
        snapshot = {
          activity: [...f.time.activity],
          subscriptions: [...f.subscriptions],
          states: [...f.states],
          active: f.activeCalls.length,
          gets: f.calls.length,
        };
      });
      return old.promise;
    },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  const callback = f.listeners.get("session.deleted");
  assert.doesNotThrow(() => f.event("session.created"));
  assert.ok(snapshot);
  assert.deepEqual(f.states, [loading]);
  assert.equal(f.time.timers.size, 0);
  assert.equal(f.listeners.size, 0);
  callback({});
  f.tracker.setSession("other");
  f.tracker.dispose();
  old.resolve(running("old"));
  await flush();
  await f.time.advance(10000);
  assert.deepEqual(f.time.activity, snapshot.activity);
  assert.deepEqual(f.subscriptions, snapshot.subscriptions);
  assert.deepEqual(f.states, snapshot.states);
  assert.equal(f.activeCalls.length, snapshot.active);
  assert.equal(f.calls.length, snapshot.gets);
});

test("events, reconnect and selection changes invalidate delayed ancestry", async () => {
  const slow = deferred();
  let n = 0;
  const f = fixture({
    active: running("child"),
    getFn: (id) =>
      id === "s" || id === "other"
        ? { id }
        : ++n === 1
          ? slow.promise
          : { id, parentID: "other", title: "replacement" },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  f.event("session.renamed");
  f.tracker.setSession("other");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([row("child", "", "replacement")]));
  const publications = f.states.length;
  slow.resolve({ id: "child", parentID: "s", title: "old" });
  await flush();
  assert.equal(f.states.length, publications);
  assert.deepEqual(f.last(), ready([row("child", "", "replacement")]));
  f.event("server.connected");
  assert.deepEqual(f.last(), ready([row("child", "", "replacement")]));
  await f.time.advance(25);
  assert.equal(f.activeCalls.length, 3);
  f.tracker.dispose();
});

test("sanitizes metadata and sorts by deterministic agent, title and ID", async () => {
  const f = fixture({
    active: running("z", "b", "a", "c"),
    sessions: {
      z: { id: "z", parentID: "s", agent: " B\u0085\t ", title: "x\n y" },
      b: { id: "b", parentID: "s", agent: "A", title: "same" },
      a: { id: "a", parentID: "s", agent: "A", title: "same" },
      c: { id: "c", parentID: "s", agent: 123, title: null },
    },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  assert.deepEqual(
    f.last(),
    ready([
      row("c"),
      row("a", "A", "same"),
      row("b", "A", "same"),
      row("z", "B", "x y"),
    ]),
  );
  f.tracker.dispose();
});

test("limits low-level concurrency to eight and memoizes ancestry per round", async () => {
  const pending = Array.from({ length: 10 }, deferred);
  let inflight = 0,
    max = 0;
  const f = fixture({
    active: running(...pending.map((_, i) => `c${i}`)),
    getFn(id) {
      if (id === "s") return { id };
      if (id === "parent") return { id, parentID: "s" };
      inflight++;
      max = Math.max(max, inflight);
      return pending[Number(id.slice(1))].promise.finally(() => inflight--);
    },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  assert.equal(f.calls.length, 9);
  for (let i = 0; i < 10; i++) {
    pending[i].resolve({ id: `c${i}`, parentID: "parent" });
    await flush();
  }
  assert.equal(max, 8);
  assert.equal(f.calls.filter((call) => call.id === "parent").length, 1);
  assert.equal(f.last().rows.length, 10);
  assert.equal(f.last().incomplete, false);
  f.tracker.dispose();
});

test("all subscriptions, invalid selection, same selection and disposal lifecycle", async () => {
  const pending = deferred();
  const f = fixture({ activeFn: () => pending.promise });
  assert.deepEqual(
    [...f.listeners.keys()],
    [
      "session.created",
      "session.deleted",
      "session.renamed",
      "session.execution.started",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "server.connected",
    ],
  );
  f.tracker.setSession("s");
  const count = f.states.length;
  f.tracker.setSession("s");
  assert.equal(f.states.length, count);
  await f.time.advance(25);
  f.tracker.setSession("");
  assert.deepEqual(f.last(), unavailable);
  assert.equal(f.activeCalls[0].signal.aborted, true);
  await f.time.advance(10000);
  assert.equal(f.activeCalls.length, 1);
  f.tracker.setSession("s");
  await f.time.advance(25);
  const signal = f.activeCalls[1].signal;
  f.tracker.dispose();
  f.tracker.dispose();
  assert.equal(signal.aborted, true);
  assert.equal(f.listeners.size, 0);
  const before = f.states.length;
  f.tracker.setSession("other");
  pending.resolve(running("x"));
  await f.time.advance(10000);
  assert.equal(f.states.length, before);
  assert.equal(f.time.timers.size, 0);
});

test("physical get limit survives invalidations and releases settled slots", async () => {
  const old = Array.from({ length: 10 }, deferred);
  let outstanding = 0,
    max = 0;
  const f = fixture({
    activeFn: (_, n) =>
      n === 1 ? running(...old.map((_, i) => `old${i}`)) : running("new"),
    getFn(id) {
      if (id === "s") return { id };
      outstanding++;
      max = Math.max(max, outstanding);
      const result = id.startsWith("old")
        ? old[Number(id.slice(3))].promise
        : Promise.resolve({ id, parentID: "s" });
      return result.finally(() => outstanding--);
    },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  assert.equal(f.calls.length, 9);
  f.event("session.created");
  await f.time.advance(25);
  assert.equal(f.activeCalls.length, 2);
  assert.equal(f.calls.length, 9);
  f.event("session.deleted");
  await f.time.advance(25);
  assert.equal(f.activeCalls.length, 3);
  assert.equal(f.calls.length, 9);
  old[0].resolve({ id: "old0", parentID: "s" });
  await flush();
  assert.equal(f.calls.length, 11);
  assert.equal(f.calls[9].id, "s");
  assert.equal(f.calls[10].id, "new");
  assert.deepEqual(f.last(), ready([row("new")]));
  assert.equal(max, 8);
  assert.ok(!f.calls.some(({ id }) => id === "old8" || id === "old9"));
  f.event("session.created");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([row("new")]));
  for (let i = 1; i < 8; i++) old[i].resolve({ id: `old${i}`, parentID: "s" });
  await flush();
  f.tracker.dispose();
});

test("a replacement blocked by abort-ignoring requests times out incomplete", async () => {
  const pending = Array.from({ length: 8 }, deferred);
  const f = fixture({
    activeFn: (_, n) =>
      n === 1 ? running(...pending.map((_, i) => `old${i}`)) : running("new"),
    getFn(id) {
      return id === "s" ? { id } : pending[Number(id.slice(3))].promise;
    },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  f.event("session.created");
  await f.time.advance(25);
  assert.equal(f.activeCalls.length, 2);
  assert.equal(f.calls.length, 9);
  await f.time.advance(3000);
  assert.deepEqual(f.last(), ready([], true));
  pending[0].resolve({ id: "old0", parentID: "s" });
  await flush();
  assert.equal(f.calls.length, 9); // The expired replacement must never start its queued get.
  f.tracker.dispose();
  for (let i = 1; i < 8; i++)
    pending[i].resolve({ id: `old${i}`, parentID: "s" });
  await flush();
});

test("periodic loading publication supports reentrant selection and disposal", async () => {
  for (const action of ["selection", "dispose"]) {
    let f,
      armed = false;
    f = fixture({
      intervalMs: 9000,
      getFn: (id) => ({ id }),
      onPublish(state) {
        if (armed && state.kind === "loading") {
          armed = false;
          if (action === "selection") f.tracker.setSession("new");
          else f.tracker.dispose();
        }
      },
    });
    f.tracker.setSession("old");
    await f.time.advance(25);
    await f.time.advance(8000);
    assert.deepEqual(f.last(), loading);
    armed = true;
    await f.time.advance(1000);
    assert.equal(f.activeCalls.length, 1);
    if (action === "selection") {
      await f.time.advance(24);
      assert.equal(f.activeCalls.length, 1);
      await f.time.advance(1);
      assert.equal(f.activeCalls.length, 2);
      assert.deepEqual(f.last(), ready());
      assert.equal(f.time.timers.size, 2);
      f.tracker.dispose();
    } else {
      await f.time.advance(10000);
      assert.equal(f.activeCalls.length, 1);
      assert.equal(f.time.timers.size, 0);
    }
  }
});

test("periodic refresh re-runs reconciliation while the selection is unchanged", async () => {
  const f = fixture({
    active: running("child"),
    sessions: { child: { id: "child", parentID: "s" } },
    intervalMs: 1000,
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([row("child")]));
  assert.equal(f.activeCalls.length, 1);
  // No events and no selection change: every 1-second tick must reconcile
  // again, resetting the 8-second expiry so the rows never go stale.
  await f.time.advance(8100);
  assert.equal(f.activeCalls.length, 9);
  assert.deepEqual(f.last(), ready([row("child")]));
  assert.equal(
    f.states.filter((state) => state.kind === "loading").length,
    1,
    "only the initial loading publication; no staleness flip",
  );
  f.tracker.dispose();
});

test("disposal causes no subsequent timer, subscription, publication or request calls", async () => {
  const pending = deferred();
  const f = fixture({ active: running("child"), getFn: () => pending.promise });
  f.tracker.setSession("s");
  await f.time.advance(25);
  const callback = f.listeners.get("session.created");
  f.tracker.dispose();
  const activity = [...f.time.activity],
    subscriptions = [...f.subscriptions],
    states = [...f.states];
  const calls = f.calls.length,
    activeCalls = f.activeCalls.length;
  callback({});
  f.tracker.setSession("new");
  f.tracker.dispose();
  pending.resolve({ id: "child", parentID: "s" });
  await flush();
  await f.time.advance(10000);
  assert.deepEqual(f.time.activity, activity);
  assert.deepEqual(f.subscriptions, subscriptions);
  assert.deepEqual(f.states, states);
  assert.equal(f.calls.length, calls);
  assert.equal(f.activeCalls.length, activeCalls);
});

test("fresh round follows changed parent links", async () => {
  let parent = "s";
  const f = fixture({
    active: running("child"),
    getFn: (id) =>
      id === "child"
        ? { id, parentID: "middle" }
        : id === "middle"
          ? { id, parentID: parent }
          : { id },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([row("child")]));
  parent = "elsewhere";
  f.event("session.renamed");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready());
  assert.equal(f.calls.filter(({ id }) => id === "child").length, 2);
  assert.equal(f.calls.filter(({ id }) => id === "middle").length, 2);
  assert.equal(f.calls.filter(({ id }) => id === "elsewhere").length, 1);
  f.tracker.dispose();
});

test("async individual lookup rejection produces a partial result", async () => {
  const rejected = deferred();
  const f = fixture({
    active: running("bad", "good"),
    getFn: (id) =>
      id === "bad"
        ? rejected.promise
        : id === "s"
          ? { id }
          : { id, parentID: "s" },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  rejected.reject(Error("private"));
  await flush();
  assert.deepEqual(f.last(), ready([row("good")], true));
  assert.ok(!JSON.stringify(f.states).includes("private"));
  f.tracker.dispose();
});

test("every subscribed event invalidates and coalesces a new reconciliation", async () => {
  let currentActive;
  const pending = deferred();
  currentActive = pending.promise;
  const f = fixture({
    activeFn: () => currentActive,
    sessions: {
      child: { id: "child", parentID: "s" },
      ghost: { id: "ghost", parentID: "s" },
    },
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  // no ready displayed yet: every event aborts the in-flight round, emits loading, and schedules one replacement
  for (const type of [...f.listeners.keys()]) {
    const signal = f.activeCalls.at(-1).signal,
      calls = f.activeCalls.length,
      publications = f.states.length;
    f.event(type);
    assert.equal(signal.aborted, true);
    assert.deepEqual(f.last(), loading);
    assert.equal(f.states.length, publications + 1);
    await f.time.advance(25);
    assert.equal(f.activeCalls.length, calls + 1);
    assert.deepEqual(f.last(), loading);
  }
  // coalescing: several rapid events leave a single scheduled replacement
  const beforeCoalesce = f.activeCalls.length;
  f.event("session.created");
  f.event("session.deleted");
  f.event("session.renamed");
  assert.equal(f.activeCalls.length, beforeCoalesce);
  await f.time.advance(25);
  assert.equal(f.activeCalls.length, beforeCoalesce + 1);
  assert.deepEqual(f.last(), loading);
  // display a fresh ready snapshot
  pending.resolve(running("child"));
  await f.time.advance(1);
  assert.deepEqual(f.last(), ready([row("child")]));
  // fresh displayed rows are retained: events do not emit loading or add publications, but still schedule a replacement
  for (const type of [...f.listeners.keys()]) {
    const calls = f.activeCalls.length,
      publications = f.states.length;
    f.event(type);
    assert.deepEqual(f.last(), ready([row("child")]));
    assert.equal(f.states.length, publications);
    assert.equal(f.activeCalls.length, calls);
    await f.time.advance(25);
    assert.equal(f.activeCalls.length, calls + 1);
    assert.deepEqual(f.last(), ready([row("child")]));
  }
  // replacement can publish changed rows
  currentActive = running("ghost");
  f.event("session.created");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([row("ghost")]));
  // replacement can publish valid empty rows
  currentActive = {};
  f.event("session.deleted");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([]));
  f.tracker.dispose();
});

test("anchor failures retain the furthest proven anchor and still prove descendants", async () => {
  for (const failure of [
    () => Promise.reject(Error("private")),
    () => null,
    () => ({ id: "wrong" }),
  ]) {
    const f = fixture({
      active: running("desc"),
      getFn: (id) =>
        id === "selected" ? failure() : { id, parentID: "selected" },
    });
    f.tracker.setSession("selected");
    await f.time.advance(25);
    assert.deepEqual(f.last(), ready([row("desc")], true));
    assert.equal(f.calls.filter(({ id }) => id === "selected").length, 1);
    assert.ok(!JSON.stringify(f.states).includes("private"));
    f.tracker.dispose();
  }
  for (const parent of ["", 42, "selected"]) {
    const f = fixture({
      active: running("desc"),
      getFn: (id) =>
        id === "selected"
          ? { id, parentID: parent }
          : { id, parentID: "selected" },
    });
    f.tracker.setSession("selected");
    await f.time.advance(25);
    assert.deepEqual(f.last(), ready([row("desc")], true));
    assert.equal(f.calls.length, 2);
    f.tracker.dispose();
  }
  const f = fixture({
    active: running("selected", "sibling"),
    sessions: {
      selected: { id: "selected", parentID: "middle" },
      sibling: { id: "sibling", parentID: "middle" },
    },
  });
  f.tracker.setSession("selected");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([row("selected"), row("sibling")], true));
  assert.equal(f.calls.filter(({ id }) => id === "middle").length, 1);
  f.tracker.dispose();
  const cycle = fixture({
    active: running("selected"),
    sessions: {
      selected: { id: "selected", parentID: "middle" },
      middle: { id: "middle", parentID: "selected" },
    },
  });
  cycle.tracker.setSession("selected");
  await cycle.time.advance(25);
  assert.deepEqual(cycle.last(), ready([row("selected")], true));
  assert.equal(cycle.calls.length, 2);
  cycle.tracker.dispose();
});

test("deadline during anchor resolution yields an incomplete empty result", async () => {
  const pending = deferred();
  const f = fixture({ active: running("child"), getFn: () => pending.promise });
  f.tracker.setSession("root");
  await f.time.advance(25);
  await f.time.advance(3000);
  assert.deepEqual(f.last(), ready([], true));
  pending.resolve({ id: "root" });
  await flush();
  assert.deepEqual(f.last(), ready([], true));
  assert.equal(f.calls.length, 1);
  f.tracker.dispose();
});

test("soft selection retains the saved expiry timer while its replacement is pending", async () => {
  const pending = deferred();
  const f = fixture({
    activeFn: (_, n) => (n === 1 ? running("child") : pending.promise),
    sessions: {
      root: { id: "root" },
      child: { id: "child", parentID: "root" },
    },
    intervalMs: 20000,
    deadlineMs: 20000,
  });
  f.tracker.setSession("root");
  await f.time.advance(25);
  await f.time.advance(7000);
  f.tracker.setSession("child");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([row("child")]));
  await f.time.advance(974);
  assert.deepEqual(f.last(), ready([row("child")]));
  await f.time.advance(1);
  assert.deepEqual(f.last(), loading);
  const signal = f.activeCalls[1].signal;
  f.tracker.dispose();
  assert.equal(signal.aborted, true);
  const states = [...f.states],
    activity = [...f.time.activity],
    calls = f.calls.length,
    active = f.activeCalls.length;
  pending.resolve(running("child"));
  await flush();
  await f.time.advance(30000);
  assert.deepEqual(f.states, states);
  assert.deepEqual(f.time.activity, activity);
  assert.equal(f.calls.length, calls);
  assert.equal(f.activeCalls.length, active);
});

test("reentrant soft selection during ready publication keeps retention and schedules replacement", async () => {
  let f,
    selected = false;
  f = fixture({
    active: running("child"),
    sessions: {
      root: { id: "root" },
      child: { id: "child", parentID: "root" },
    },
    onPublish(state) {
      if (state.kind === "ready" && !selected) {
        selected = true;
        f.tracker.setSession("child");
      }
    },
  });
  f.tracker.setSession("root");
  await f.time.advance(25);
  assert.deepEqual(f.states, [loading, ready([row("child")])]);
  await f.time.advance(24);
  assert.equal(f.activeCalls.length, 1);
  await f.time.advance(1);
  assert.equal(f.activeCalls.length, 2);
  assert.deepEqual(f.last(), ready([row("child")]));
  f.tracker.dispose();
});

test("soft selection just before expiry clears rows before its stalled replacement starts", async () => {
  const pending = deferred();
  const f = fixture({
    activeFn: (_, n) => (n === 1 ? running("child") : pending.promise),
    sessions: {
      root: { id: "root" },
      child: { id: "child", parentID: "root" },
    },
    intervalMs: 20000,
  });
  f.tracker.setSession("root");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([row("child")]));
  await f.time.advance(7990);
  const before = f.states.length;
  f.tracker.setSession("child");
  assert.equal(f.states.length, before);
  await f.time.advance(9);
  assert.equal(f.states.length, before);
  await f.time.advance(1);
  assert.deepEqual(f.states.slice(before), [loading]);
  assert.equal(f.activeCalls.length, 1);
  await f.time.advance(14);
  assert.equal(f.activeCalls.length, 1);
  await f.time.advance(1);
  assert.equal(f.activeCalls.length, 2);
  assert.deepEqual(f.last(), loading);
  await f.time.advance(2999);
  assert.deepEqual(f.last(), loading);
  await f.time.advance(1);
  assert.deepEqual(f.last(), unavailable);
  assert.equal(f.activeCalls[1].signal.aborted, true);
  const states = [...f.states];
  pending.resolve(running("child"));
  await flush();
  assert.deepEqual(f.states, states);
  f.tracker.dispose();
});

test("retained snapshot survives repeated stalled event invalidations until the saved expiry", async () => {
  let currentActive;
  const pending = deferred();
  currentActive = pending.promise;
  const f = fixture({
    activeFn: () => currentActive,
    sessions: { child: { id: "child", parentID: "s" } },
    intervalMs: 900000,
    deadlineMs: 900000,
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  assert.deepEqual(f.last(), loading);
  pending.resolve(running("child"));
  await f.time.advance(1);
  assert.deepEqual(f.last(), ready([row("child")]));
  // ready published around t=26; saved expiry fires around t=8026. Keep replacements stalled.
  const stalled = deferred();
  currentActive = stalled.promise;
  await f.time.advance(6990); // ~7016
  for (const type of [
    "session.created",
    "session.deleted",
    "session.renamed",
    "server.connected",
  ]) {
    const before = f.states.length;
    f.event(type);
    assert.deepEqual(f.last(), ready([row("child")]));
    assert.equal(f.states.length, before); // retain: no loading emit, no new publication
    await f.time.advance(25); // the scheduled stalled replacement starts
    assert.deepEqual(f.last(), ready([row("child")]));
  }
  // the saved expiry still fires: invalidation never refreshed it
  await f.time.advance(1000); // ~8091, past the 8026 expiry
  assert.deepEqual(f.last(), loading);
  // the in-flight stalled round is aborted on disposal; resolving it publishes nothing stale
  f.tracker.dispose();
  stalled.resolve(running("child"));
  await flush();
  await f.time.advance(10000);
  assert.deepEqual(f.last(), loading);
});

test("a successful replacement after expiry starts a fresh 8-second window", async () => {
  let currentActive;
  const pending = deferred();
  currentActive = pending.promise;
  const f = fixture({
    activeFn: () => currentActive,
    sessions: { child: { id: "child", parentID: "s" } },
    intervalMs: 900000,
    deadlineMs: 900000,
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  pending.resolve(running("child"));
  await f.time.advance(1);
  assert.deepEqual(f.last(), ready([row("child")]));
  // drive past the saved expiry
  const stalled = deferred();
  currentActive = stalled.promise;
  await f.time.advance(8010);
  assert.deepEqual(f.last(), loading);
  // a valid new result resets freshness with a new 8-second window
  currentActive = running("child");
  f.event("session.created");
  await f.time.advance(25);
  assert.deepEqual(f.last(), ready([row("child")]));
  await f.time.advance(7999);
  assert.deepEqual(f.last(), ready([row("child")]));
  await f.time.advance(1);
  assert.deepEqual(f.last(), loading);
  f.tracker.dispose();
});

test("unlisted session selection while retained emits immediate loading with no cross-scope rows", async () => {
  let currentActive;
  const pending = deferred();
  currentActive = pending.promise;
  const f = fixture({
    activeFn: () => currentActive,
    sessions: {
      root: { id: "root" },
      child: { id: "child", parentID: "root" },
      other: { id: "other", parentID: "root" },
    },
    intervalMs: 900000,
    deadlineMs: 900000,
  });
  f.tracker.setSession("root");
  await f.time.advance(25);
  pending.resolve(running("root", "child", "other"));
  await f.time.advance(1);
  assert.deepEqual(f.last(), ready([row("child"), row("other")]));
  f.event("session.created");
  assert.deepEqual(f.last(), ready([row("child"), row("other")])); // retained
  f.tracker.setSession("unlisted"); // hard: not in displayed family
  assert.deepEqual(f.last(), loading);
  await f.time.advance(25);
  // unlisted is not in the active snapshot -> no rows, no cross-scope leakage
  assert.deepEqual(f.last(), ready([], true));
  f.tracker.dispose();
});

test("failed replacement while retained publishes unavailable", async () => {
  let currentActive;
  const pending = deferred();
  currentActive = pending.promise;
  const f = fixture({
    activeFn: () => currentActive,
    sessions: { child: { id: "child", parentID: "s" } },
    intervalMs: 900000,
    deadlineMs: 900000,
  });
  f.tracker.setSession("s");
  await f.time.advance(25);
  pending.resolve(running("child"));
  await f.time.advance(1);
  assert.deepEqual(f.last(), ready([row("child")]));
  const failing = deferred();
  currentActive = failing.promise;
  f.event("session.created"); // retained: replacement in flight, old rows stay visible
  assert.deepEqual(f.last(), ready([row("child")]));
  await f.time.advance(25); // the stalled replacement round is live
  failing.reject(Error("credential"));
  await flush();
  // a failed active snapshot publishes unavailable
  assert.deepEqual(f.last(), unavailable);
  f.tracker.dispose();
});
