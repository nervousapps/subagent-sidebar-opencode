const EVENTS = [
  "session.created",
  "session.deleted",
  "session.renamed",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "server.connected",
];

const record = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const validID = (value) => typeof value === "string" && value.length > 0;
const clean = (value) =>
  typeof value === "string"
    ? value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/gu, " ")
        .trim()
    : "";
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function createTracker({
  client,
  subscribe,
  publish,
  schedule = setTimeout,
  cancel = clearTimeout,
  intervalMs = 5000,
  deadlineMs = 3000,
}) {
  let disposed = false;
  let selected;
  let generation = 0;
  let nextTimer;
  let expiryTimer;
  let expired = true;
  let displayed;
  let round;
  let running = 0;
  const queue = [];

  function emit(state) {
    if (state.kind !== "ready") displayed = undefined;
    publish(state);
  }

  function pump() {
    while (!disposed && running < 8 && queue.length) {
      const item = queue.shift();
      if (item.signal.aborted) {
        item.resolve(undefined);
        continue;
      }
      running++;
      Promise.resolve()
        .then(() =>
          disposed || item.signal.aborted
            ? undefined
            : client.session.get(
                { sessionID: item.sessionID },
                { signal: item.signal },
              ),
        )
        .then(item.resolve, () => item.resolve(undefined))
        .finally(() => {
          running--;
          pump();
        });
    }
  }
  function discardQueued(signal) {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].signal === signal) queue.splice(i, 1)[0].resolve(undefined);
    }
  }
  function clearDeadline(current) {
    if (current.deadlineTimer === undefined) return;
    const timer = current.deadlineTimer;
    current.deadlineTimer = undefined;
    cancel(timer);
  }

  function clearNext() {
    if (nextTimer !== undefined) cancel(nextTimer);
    nextTimer = undefined;
  }
  function clearExpiry() {
    if (expiryTimer !== undefined) cancel(expiryTimer);
    expiryTimer = undefined;
    expired = true;
  }
  function invalidateRound() {
    const current = round;
    if (!current) return;
    round = undefined;
    clearDeadline(current);
    discardQueued(current.controller.signal);
    current.invalidate();
    current.controller.abort();
  }
  function invalidate(mode) {
    if (disposed) return;
    const captured = ++generation;
    clearNext();
    const retain = mode === "event" && selected && displayed && !expired;
    if (!retain) clearExpiry();
    invalidateRound();
    if (disposed || generation !== captured) return;
    if (!selected) {
      emit({ kind: "unavailable", rows: [] });
      return;
    }
    if (!retain) emit({ kind: "loading", rows: [] });
    if (disposed || generation !== captured) return;
    nextTimer = schedule(() => {
      nextTimer = undefined;
      void reconcile();
    }, 25);
  }

  async function reconcile() {
    if (disposed || !selected) return;
    const id = selected;
    const captured = generation;
    const controller = new AbortController();
    let invalidate;
    const invalidated = new Promise((resolve) => {
      invalidate = () => resolve("invalidated");
    });
    const current = { controller, invalidate };
    round = current;
    let snapshotValid = false;
    let incomplete = false;
    let anchor = id;
    const rows = [];
    const deadline = new Promise((resolve) => {
      current.deadlineTimer = schedule(() => {
        current.deadlineTimer = undefined;
        controller.abort();
        discardQueued(controller.signal);
        resolve("deadline");
      }, deadlineMs);
    });

    const work = (async () => {
      try {
        const active = await client.session.active({
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (
          !record(active) ||
          !Reflect.ownKeys(active).every(
            (key) =>
              validID(key) &&
              record(active[key]) &&
              active[key].type === "running",
          )
        )
          return;
        snapshotValid = true;
        const memo = new Map();
        function get(sessionID) {
          if (!memo.has(sessionID)) {
            memo.set(
              sessionID,
              new Promise((resolve) => {
                queue.push({ sessionID, resolve, signal: controller.signal });
                pump();
              }),
            );
          }
          return memo.get(sessionID);
        }
        try {
          let cursor = id;
          const visited = new Set([id]);
          while (true) {
            const value = await get(cursor);
            if (controller.signal.aborted) return;
            if (!record(value) || value.id !== cursor) {
              incomplete = true;
              break;
            }
            const parent = value.parentID;
            if (parent === undefined) break;
            if (!validID(parent) || visited.has(parent)) {
              incomplete = true;
              break;
            }
            visited.add(parent);
            anchor = parent;
            cursor = parent;
          }
        } catch {
          incomplete = true;
        }
        if (controller.signal.aborted) return;
        const candidates = Object.getOwnPropertyNames(active).filter(
          (key) => key !== anchor,
        );
        await Promise.all(
          candidates.map(async (candidate) => {
            try {
              const visited = new Set();
              let cursor = candidate;
              let first;
              while (!controller.signal.aborted) {
                if (visited.has(cursor)) {
                  incomplete = true;
                  return;
                }
                visited.add(cursor);
                const value = await get(cursor);
                if (controller.signal.aborted) return;
                if (!record(value) || value.id !== cursor) {
                  incomplete = true;
                  return;
                }
                if (!first) first = value;
                const parent = value.parentID;
                if (parent === undefined) return;
                if (!validID(parent)) {
                  incomplete = true;
                  return;
                }
                if (parent === anchor) {
                  rows.push({
                    id: candidate,
                    agent: clean(first.agent),
                    title: clean(first.title),
                  });
                  return;
                }
                cursor = parent;
              }
            } catch {
              incomplete = true;
            }
          }),
        );
      } catch {
        if (snapshotValid) incomplete = true;
      }
    })();

    const outcome = await Promise.race([
      work.then(() => "done"),
      invalidated,
      deadline,
    ]);
    if (!disposed) clearDeadline(current);
    if (round === current) round = undefined;
    if (
      disposed ||
      captured !== generation ||
      selected !== id ||
      outcome === "invalidated"
    )
      return;
    if (outcome === "deadline") incomplete = true;
    clearExpiry();
    if (!snapshotValid) {
      emit({ kind: "unavailable", rows: [] });
    } else {
      rows.sort(
        (a, b) =>
          compare(a.agent, b.agent) ||
          compare(a.title, b.title) ||
          compare(a.id, b.id),
      );
      expired = false;
      expiryTimer = schedule(() => {
        expiryTimer = undefined;
        expired = true;
        if (!disposed && displayed) emit({ kind: "loading", rows: [] });
      }, 8000);
      displayed = { anchor, ids: new Set(rows.map((row) => row.id)) };
      emit({ kind: "ready", rows, incomplete });
      if (disposed || captured !== generation || selected !== id) return;
    }
    if (!disposed && captured === generation && selected === id) {
      nextTimer = schedule(() => {
        nextTimer = undefined;
        if (expired) emit({ kind: "loading", rows: [] });
        if (disposed || generation !== captured || selected !== id) return;
        void reconcile();
      }, intervalMs);
    }
  }

  const unsubscribers = EVENTS.map((type) =>
    subscribe(type, () => invalidate("event")),
  );
  return {
    setSession(sessionID) {
      if (disposed) return;
      const next = validID(sessionID) ? sessionID : undefined;
      if (next !== undefined && next === selected) return;
      const soft =
        next !== undefined &&
        displayed &&
        !expired &&
        (next === displayed.anchor || displayed.ids.has(next));
      selected = next;
      if (!soft) {
        invalidate();
        return;
      }
      const captured = ++generation;
      clearNext();
      invalidateRound();
      if (disposed || generation !== captured) return;
      nextTimer = schedule(() => {
        nextTimer = undefined;
        void reconcile();
      }, 25);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      displayed = undefined;
      generation++;
      clearNext();
      clearExpiry();
      invalidateRound();
      for (const unsubscribe of unsubscribers) unsubscribe();
    },
  };
}
