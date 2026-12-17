import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { doublesModuleSource, replaceOnce } from "./fixtures/solid-double.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

// This is a deliberately manual Solid scheduler, not Solid or OpenTUI rendering.
// The shared subset lives in tests/fixtures/solid-double.mjs; the sidebar-only
// extras (For, createMemo, tracker double) are appended to the generated module.
function sidebarDoublesSource() {
  return doublesModuleSource(`export const For = Symbol("For");
// Recompute on signal writes, threading the previous result. This is not dependency tracking.
export function createMemo(fn, previous) {
  let lastRevision = -1;
  return () => {
    if (lastRevision !== doubles.getRevision()) {
      previous = fn(previous);
      lastRevision = doubles.getRevision();
    }
    return previous;
  };
}
export const trackers = [];
let initialState;
let executionEvents = false;
export function setInitialState(state) { initialState = state; }
export function setExecutionEvents(value) { executionEvents = value; }
export function createTracker({ publish, subscribe }) {
  const types = executionEvents ? ["session.created", "session.deleted", "session.renamed", "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "server.connected"] : ["session.updated"];
  const callbackCalls = [];
  const unsubs = types.map((type) => subscribe(type, (event) => {
    callbackCalls.push({ type, event });
    if (executionEvents) publish({ kind: "loading", rows: [] });
  }));
  const tracker = {
    publish, callbackCalls,
    sessions: [],
    disposals: 0,
    setSession(id) { this.sessions.push(id); },
    dispose() { this.disposals++; unsubs.forEach((unsubscribe) => unsubscribe?.()); },
  };
  trackers.push(tracker);
  if (initialState) publish(initialState);
  return tracker;
}
`);
}

function assertFallbackTraversal(findPastelColor) {
  const capacity = 65 ** 3;
  class ProbeSet extends Set {
    probes = 0;
    has(rgb) {
      if (++this.probes > capacity)
        assert.fail("fallback probed more than one full cube");
      return super.has(rgb);
    }
  }

  const last = 0xe0e0e0;
  const wrapUsed = new ProbeSet([last, 0xa0a0a0]);
  assert.deepEqual(findPastelColor(wrapUsed, capacity - 1), {
    rgb: 0xa0a0a1,
    nextIndex: 2,
  });
  assert.equal(wrapUsed.probes, 3);

  const used = new ProbeSet();
  for (let r = 160; r <= 224; r++) {
    for (let g = 160; g <= 224; g++) {
      for (let b = 160; b <= 224; b++) used.add(r * 0x10000 + g * 0x100 + b);
    }
  }
  assert.equal(used.size, capacity);
  assert.ok(used.delete(last));
  const final = findPastelColor(used, 0);
  assert.deepEqual(final, { rgb: last, nextIndex: 0 });
  assert.equal(used.probes, capacity);
  assert.equal(used.size, capacity - 1);
  used.add(final.rgb);
  assert.equal(used.size, capacity);

  used.probes = 0;
  assert.equal(findPastelColor(used, final.nextIndex), undefined);
  assert.equal(used.size, capacity);
}

function installedOpenTuiSolid() {
  if (process.env.SUBAGENT_SIDEBAR_OPENTUI_SOLID_DIR)
    return process.env.SUBAGENT_SIDEBAR_OPENTUI_SOLID_DIR;
  try {
    return path.dirname(fileURLToPath(import.meta.resolve("@opentui/solid")));
  } catch (error) {
    if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  }
}

async function runHeadlessSolid(solidDir, scratch) {
  const rendererPath = path.join(solidDir, "index.js");
  const { createRequire } = await import("node:module");
  const solidPath = createRequire(rendererPath).resolve(
    "solid-js/dist/solid.js",
  );
  const { testRender } = await import(pathToFileURL(rendererPath).href);
  const { RGBA } = await import(
    pathToFileURL(createRequire(rendererPath).resolve("@opentui/core")).href
  );
  const {
    batch,
    createComponent,
    createMemo,
    createSignal,
    ErrorBoundary,
    mergeProps,
    onCleanup,
  } = await import(pathToFileURL(solidPath).href);
  const { transformSolidSource } = await import(
    pathToFileURL(path.join(solidDir, "scripts/solid-transform.js")).href
  );
  const filename = path.join(root, "tui.tsx");
  const doublesPath = path.join(scratch, "doubles.mjs");
  const source = await readFile(filename, "utf8");
  const loadPlugin = async (input, outputName, trackerPath = doublesPath) => {
    const compiled = await transformSolidSource(input, {
      filename,
      moduleName: rendererPath,
      resolvePath: (specifier) =>
        ({
          "solid-js": solidPath,
          "@opencode/plugin/tui": doublesPath,
          "./tracker.mjs": trackerPath,
        })[specifier],
    });
    const output = path.join(scratch, outputName);
    await writeFile(output, compiled);
    return (await import(pathToFileURL(output).href)).default;
  };
  const plugin = await loadPlugin(source, "solid-tui.mjs");
  const mock = await import(pathToFileURL(doublesPath).href);
  const ready = (rows) => ({ kind: "ready", rows, incomplete: false });
  const row = { id: "live", agent: "worker", title: "Build" };
  const sibling = { id: "sibling", agent: "worker", title: "Other" };
  mock.setInitialState(ready([row, sibling]));
  const slots = {};
  const events = [];
  let route = { type: "session", sessionID: "root" };
  const [routeSignal, updateRoute] = createSignal(route);
  const setRoute = (next) => {
    route = next;
    updateRoute(next);
  };
  let subscriptions = 0;
  const listeners = new Map();
  const layers = new Set();
  const records = new Map([
    ["live", { id: "live", parentID: "parent" }],
    ["parent", { id: "parent", parentID: "root" }],
    ["root", { id: "root" }],
  ]);
  let currentPanel = { name: "subagent-sidebar.running", sessionID: "live" };
  const context = {
    theme: {
      text: { base: "#ffffff", muted: "#999999" },
      background: {
        raised: { base: RGBA.fromInts(20, 20, 20, 255) },
        base: RGBA.fromInts(10, 10, 10, 255),
      },
    },
    keymap: {
      layer(factory) {
        factory();
        const layer = factory();
        layers.add(layer);
        onCleanup(() => layers.delete(layer));
      },
    },
    data: {
      on(type, callback) {
        subscriptions++;
        listeners.set(type, callback);
        return () => {
          subscriptions--;
          listeners.delete(type);
        };
      },
      session: { get: (id) => records.get(id) },
    },
    ui: {
      slot(config) {
        slots[config.append] = config;
        return () => events.push(`dispose:${config.append}`);
      },
      router: {
        current: () => routeSignal(),
        navigate(target) {
          events.push(["navigate", target]);
          setRoute(target);
        },
      },
      panel: {
        current: () => currentPanel,
        open(name, options) {
          events.push(["open", route.sessionID, name, options]);
          return true;
        },
      },
    },
  };
  const cleanup = plugin.setup(context);
  const slot = slots["sidebar.content"];
  const [sessionID, setSessionID] = createSignal("root");
  const view = await testRender(
    () =>
      slot.render({
        get sessionID() {
          return sessionID();
        },
      }),
    { width: 60, height: 15 },
  );
  const boxes = () =>
    view.renderer.root
      .getChildren()[0]
      .getChildren()
      .filter((node) => node.borderStyle);
  // OpenTUI's scrollbox getChildren() exposes content rather than internal nodes.
  const panelList = (render) => {
    const scrollbox = render.renderer.root.getChildren()[0];
    assert.ok(
      scrollbox.viewport && scrollbox.verticalScrollBar,
      "expected panel scrollbox",
    );
    const [content] = scrollbox.getChildren();
    assert.ok(content, "expected padded scrollbox content");
    const [list] = content.getChildren();
    assert.ok(list, "expected list inside padded content");
    return list;
  };
  const colorAt = (x, y, render = view) => {
    let offset = 0;
    for (const span of render.captureSpans().lines[y].spans) {
      if (x < offset + span.width) return span.fg.toInts();
      offset += span.width;
    }
    assert.fail(`missing rendered cell at ${x},${y}`);
  };
  const assertRenderedColors = (box) => {
    const y = box.y + 1;
    const border = colorAt(box.x, y);
    assert.ok(
      border.slice(0, 3).every((channel) => channel >= 160 && channel <= 224),
    );
    assert.deepEqual(colorAt(box.x + 1, y), border);
    assert.deepEqual(colorAt(box.x + 3, y), [255, 255, 255, 255]);
  };
  try {
    await view.renderOnce();
    assert.equal(view.renderer.root.getChildren()[0].width, 42);
    let [box, otherBox] = boxes();
    assertRenderedColors(box);
    assertRenderedColors(otherBox);
    assert.notDeepEqual(
      colorAt(box.x, box.y + 1),
      colorAt(otherBox.x, otherBox.y + 1),
    );
    const firstFrame = box.getChildren()[0].plainText;
    await new Promise((resolve) => setTimeout(resolve, 120));
    await view.renderOnce();
    assert.notEqual(box.getChildren()[0].plainText, firstFrame);
    assertRenderedColors(box);
    assertRenderedColors(otherBox);
    await view.mockMouse.moveTo(box.x, box.y);
    await view.renderOnce();
    assert.equal(box.borderStyle, "heavy");
    assertRenderedColors(box);
    assertRenderedColors(otherBox);
    const savedBox = box,
      savedOther = otherBox;
    const savedColors = [
      colorAt(box.x, box.y + 1),
      colorAt(otherBox.x, otherBox.y + 1),
    ];
    setSessionID(sibling.id);
    await view.renderOnce();
    assert.deepEqual(boxes(), [], "props-first mismatch hides rows");
    setRoute({ type: "session", sessionID: sibling.id });
    await view.renderOnce();
    [box, otherBox] = boxes();
    assert.notEqual(box, savedBox);
    assert.notEqual(otherBox, savedOther);
    assert.match(box.getChildren()[0].plainText, /worker: Build$/);
    assert.match(otherBox.getChildren()[0].plainText, /worker: Other$/);
    assert.deepEqual(
      [colorAt(box.x, box.y + 1), colorAt(otherBox.x, otherBox.y + 1)],
      savedColors,
    );
    assert.equal(
      box.borderStyle,
      "heavy",
      "stationary pointer remains hovered",
    );
    assert.equal(otherBox.borderStyle, "heavy");
    assertRenderedColors(otherBox);
    const updated = { ...row, agent: "reviewer", title: "Updated" };
    mock.trackers[0].publish(ready([updated, sibling]));
    await view.renderOnce();
    assert.equal(boxes()[0], box);
    assert.equal(box.borderStyle, "heavy");
    assert.match(box.getChildren()[0].plainText, /reviewer: Updated$/);
    assertRenderedColors(box);
    mock.trackers[0].publish(ready([sibling]));
    assert.ok(!boxes().includes(box));
    mock.trackers[0].publish(ready([updated, sibling]));
    assert.notEqual(boxes()[0], box);
    assert.equal(boxes()[0].borderStyle, "single");
    await view.renderOnce();
    boxes().forEach(assertRenderedColors);

    // A cached returning row yields its old color to a still-visible row.
    const savedRandom = Math.random;
    try {
      Math.random = () => 0.13;
      mock.trackers[0].publish(ready([]));
      const first = { id: "collision-first", agent: "worker", title: "First" };
      const second = {
        id: "collision-second",
        agent: "worker",
        title: "Second",
      };
      mock.trackers[0].publish(ready([first]));
      await view.renderOnce();
      const initialColor = colorAt(boxes()[0].x, boxes()[0].y + 1);
      mock.trackers[0].publish(ready([second]));
      await view.renderOnce();
      assert.deepEqual(colorAt(boxes()[0].x, boxes()[0].y + 1), initialColor);
      mock.trackers[0].publish(ready([first, second]));
      await view.renderOnce();
      const [recolored, retained] = boxes();
      assert.notDeepEqual(colorAt(recolored.x, recolored.y + 1), initialColor);
      assert.deepEqual(colorAt(retained.x, retained.y + 1), initialColor);
      boxes().forEach(assertRenderedColors);
    } finally {
      Math.random = savedRandom;
    }
  } finally {
    view.renderer.destroy();
  }
  assert.equal(mock.trackers[0].disposals, 1);
  assert.equal(subscriptions, 0);

  setRoute({ type: "session", sessionID: "root" });
  const narrowView = await testRender(
    () => slot.render({ sessionID: "root" }),
    { width: 25, height: 15 },
  );
  const narrowTracker = mock.trackers.at(-1);
  try {
    await narrowView.renderOnce();
    assert.equal(narrowView.renderer.root.getChildren()[0].width, 25);
  } finally {
    narrowView.renderer.destroy();
  }
  assert.equal(narrowTracker.disposals, 1);

  // Simulate the host replacing its native sidebar with our named panel.
  const [name, setName] = createSignal("other.plugin.panel");
  const panelProps = {
    get name() {
      return name();
    },
    get sessionID() {
      return sessionID();
    },
  };
  const panelView = await testRender(
    () => slots["session.panel"].render(panelProps),
    { width: 60, height: 15 },
  );
  try {
    await panelView.renderOnce();
    assert.equal(mock.trackers.length, 2);
    assert.equal(subscriptions, 0);
    setSessionID(row.id);
    setRoute({ type: "session", sessionID: row.id });
    setName("subagent-sidebar.running");
    await panelView.renderOnce();
    assert.equal(mock.trackers.length, 3);
    assert.equal(subscriptions, 1);
    assert.equal(layers.size, 1);
    const panelRoot = () => panelList(panelView);
    const panelBoxes = () =>
      panelRoot()
        .getChildren()
        .filter((node) => node.borderStyle);
    const retainedRoot = panelRoot(),
      oldSibling = panelBoxes()[1];
    // OpenTUI 0.5.11 has a mouse-handler setter but no corresponding getter.
    const savedClick = oldSibling._mouseListeners.down;
    assert.equal(typeof savedClick, "function");
    assert.equal([...layers][0].commands[0].run(), undefined);
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.deepEqual(events.slice(-2), [
      ["navigate", { type: "session", sessionID: "parent" }],
      ["open", "parent", "subagent-sidebar.running", { presentation: "panel" }],
    ]);
    assert.deepEqual(route, { type: "session", sessionID: "parent" });
    assert.equal(panelProps.sessionID, row.id);
    assert.equal(panelRoot(), retainedRoot);
    assert.deepEqual(
      panelBoxes(),
      [],
      "retained child slot has no rows on the parent route",
    );
    const beforeClick = events.length;
    savedClick({ button: 0 });
    assert.equal(events.length, beforeClick);
    currentPanel = { name: panelProps.name, sessionID: row.id };
    setRoute({ type: "session", sessionID: row.id });
    await panelView.renderOnce();
    assert.equal(panelRoot(), retainedRoot);
    const [selected, next] = panelBoxes();
    assert.notEqual(next, oldSibling);
    assert.ok(
      next.width > 0 &&
        next.height > 0 &&
        next.y >= selected.y + selected.height,
    );
    assert.match(selected.getChildren()[0].plainText, /worker: Build$/);
    assert.match(next.getChildren()[0].plainText, /worker: Other$/);
    assert.equal(selected.borderStyle, "heavy");
    assert.equal(next.borderStyle, "single");
    savedClick({ button: 0 });
    assert.equal(
      events.length,
      beforeClick,
      "old owner cannot navigate after route restoration",
    );
    await panelView.mockMouse.click(next.x, next.y);
    assert.deepEqual(events.slice(beforeClick), [
      ["navigate", { type: "session", sessionID: sibling.id }],
      [
        "open",
        sibling.id,
        "subagent-sidebar.running",
        { presentation: "panel" },
      ],
    ]);
    setSessionID(sibling.id);
    currentPanel = { name: "subagent-sidebar.running", sessionID: sibling.id };
    await panelView.renderOnce();
    assert.equal(layers.size, 1);
    assert.equal(panelBoxes()[1].borderStyle, "heavy");
    setName("other.plugin.panel");
    await panelView.renderOnce();
    assert.equal(layers.size, 0);
    assert.equal(mock.trackers[2].disposals, 1);
    assert.equal(mock.trackers[3].disposals, 1);
    assert.equal(subscriptions, 0);
    setName("subagent-sidebar.running");
    await panelView.renderOnce();
    assert.equal(mock.trackers.length, 5);
  } finally {
    panelView.renderer.destroy();
  }
  assert.equal(mock.trackers[4].disposals, 1);
  assert.equal(subscriptions, 0);

  // Exercise renderer clipping, the drawn thumb, and wheel input in both presentations.
  const overflowRows = Array.from({ length: 12 }, (_, index) => ({
    id: `overflow-${index}`,
    agent: "worker",
    title: `Overflow ${String(index + 1).padStart(2, "0")}`,
  }));
  setRoute({ type: "session", sessionID: "root" });
  currentPanel = { name: name(), sessionID: "root" };
  for (const presentation of ["panel", "fullscreen"]) {
    const overflowView = await testRender(
      () => slots["session.panel"].render({ ...currentPanel, presentation }),
      { width: 30, height: 8 },
    );
    const tracker = mock.trackers.at(-1);
    try {
      tracker.publish(ready(overflowRows));
      await overflowView.renderOnce();
      const [scrollbox] = overflowView.renderer.root.getChildren();
      const { viewport, verticalScrollBar, horizontalScrollBar } = scrollbox;
      assert.equal(
        viewport.height,
        8,
        `${presentation}: viewport stays bounded`,
      );
      assert.ok(
        scrollbox.scrollHeight > viewport.height,
        `${presentation}: content overflows`,
      );
      assert.equal(scrollbox.scrollTop, 0);
      assert.equal(verticalScrollBar.visible, true);
      assert.equal(horizontalScrollBar.visible, false);
      assert.equal(
        verticalScrollBar.x,
        29,
        `${presentation}: scrollbar is at the right edge`,
      );
      const lines = () =>
        overflowView
          .captureSpans()
          .lines.map((line) => line.spans.map((span) => span.text).join(""));
      const thumb = () =>
        lines()
          .map((line) => line[verticalScrollBar.x])
          .join("");
      const initialThumb = thumb();
      assert.match(
        initialThumb,
        /[█▀▄]/,
        `${presentation}: vertical thumb is painted`,
      );
      assert.match(lines().join("\n"), /worker: Overflow 01/);
      let frame = lines().join("\n");
      assert.doesNotMatch(frame, /worker: Overflow 12/);
      for (
        let notch = 0;
        notch < 48 && !frame.includes("worker: Overflow 12");
        notch++
      ) {
        await overflowView.mockMouse.scroll(
          viewport.x + 2,
          viewport.y + 2,
          "down",
        );
        await overflowView.renderOnce();
        frame = lines().join("\n");
      }
      assert.ok(
        scrollbox.scrollTop > 0,
        `${presentation}: wheel input moves the viewport`,
      );
      assert.match(
        frame,
        /worker: Overflow 12/,
        `${presentation}: wheel reveals the clipped last row`,
      );
      assert.notEqual(
        thumb(),
        initialThumb,
        `${presentation}: the drawn thumb follows the scroll position`,
      );
    } finally {
      overflowView.renderer.destroy();
    }
    assert.equal(tracker.disposals, 1);
    assert.equal(subscriptions, 0);
  }
  cleanup();
  assert.deepEqual(events.slice(-2), [
    "dispose:session.panel",
    "dispose:sidebar.content",
  ]);

  // Lower only the allocation capacity in a separate build, so the real Solid
  // renderer can show an excess row without rendering a full RGB cube of rows.
  const cappedSource = replaceOnce(
    source,
    "const pastelSpace = pastelSide ** 3",
    "const pastelSpace = 2",
  );
  const cappedPlugin = await loadPlugin(cappedSource, "solid-tui-capped.mjs");
  const cleanupCapped = cappedPlugin.setup(context);
  setRoute({ type: "session", sessionID: "root" });
  currentPanel = undefined;
  const cappedView = await testRender(
    () => slots["sidebar.content"].render({ sessionID: "root" }),
    { width: 60, height: 15 },
  );
  const cappedTracker = mock.trackers.at(-1);
  try {
    const cappedBoxes = () =>
      cappedView.renderer.root
        .getChildren()[0]
        .getChildren()
        .filter((node) => node.borderStyle);
    const borderOf = (box) => colorAt(box.x, box.y + 1, cappedView);
    await cappedView.renderOnce();
    const before = cappedBoxes().map(borderOf);
    assert.equal(before.length, 2);
    assert.notDeepEqual(before[0], before[1]);

    cappedTracker.publish(
      ready([row, sibling, { id: "excess", agent: "worker", title: "Excess" }]),
    );
    await cappedView.renderOnce();
    const after = cappedBoxes();
    assert.equal(after.length, 3);
    assert.deepEqual(after.slice(0, 2).map(borderOf), before);
    const excess = after[2];
    assert.deepEqual(borderOf(excess), [153, 153, 153, 255]);
    assert.deepEqual(
      colorAt(excess.x + 1, excess.y + 1, cappedView),
      borderOf(excess),
    );
  } finally {
    cappedView.renderer.destroy();
    cleanupCapped();
  }
  assert.equal(cappedTracker.disposals, 1);
  assert.equal(subscriptions, 0);

  // Actual simulated-host layout and clipping, at both the cap and narrow width.
  mock.setExecutionEvents(true);
  for (const width of [60, 25]) {
    setRoute({ type: "session", sessionID: "root" });
    mock.setInitialState(ready([row, sibling]));
    const animationView = await testRender(
      () => slots["sidebar.content"].render({ sessionID: "root" }),
      { width, height: 15 },
    );
    const animationTracker = mock.trackers.at(-1);
    try {
      await animationView.renderOnce();
      const container = animationView.renderer.root.getChildren()[0];
      const before = container.getChildren().filter((node) => node.borderStyle);
      const oldColor = colorAt(before[0].x, before[0].y + 1, animationView);
      const siblingColor = colorAt(before[1].x, before[1].y + 1, animationView);
      listeners.get("session.execution.failed")({
        type: "session.execution.failed",
        data: { sessionID: row.id },
        durable: { seq: 1 },
      });
      animationTracker.publish(ready([sibling]));
      await animationView.renderOnce();
      const wrapper = container
        .getChildren()
        .find((node) =>
          node
            .getChildren()
            .some(
              (child) =>
                child.borderStyle &&
                child.getChildren()[0]?.plainText === "worker: Build",
            ),
        );
      assert.ok(wrapper, "finishing wrapper exists");
      const ghost = wrapper.getChildren()[0];
      const active = container
        .getChildren()
        .find((node) =>
          node.getChildren()[0]?.plainText?.includes("worker: Other"),
        );
      assert.equal(wrapper.width, Math.min(42, width));
      assert.equal(ghost.width, wrapper.width);
      assert.deepEqual(colorAt(ghost.x, ghost.y + 1, animationView), oldColor);
      assert.deepEqual(
        colorAt(active.x, active.y + 1, animationView),
        siblingColor,
      );
      const startX = ghost.x;
      const beforeClicks = events.length;
      await animationView.mockMouse.click(ghost.x, ghost.y);
      assert.equal(events.length, beforeClicks);
      await new Promise((resolve) => setTimeout(resolve, 110));
      await animationView.renderOnce();
      const middleX = ghost.x;
      assert.ok(
        middleX > startX,
        `ghost x did not advance: ${startX}, ${middleX}`,
      );
      assert.equal(active.x, 0);
      assert.deepEqual(
        colorAt(active.x, active.y + 1, animationView),
        siblingColor,
      );
      await new Promise((resolve) => setTimeout(resolve, 110));
      await animationView.renderOnce();
      assert.ok(ghost.x > middleX);
      // The portion past the wrapper is not rendered into the wider terminal.
      if (width > 42) {
        const line = animationView.captureSpans().lines[ghost.y];
        let x = 0;
        for (const span of line.spans) {
          const chars = Array.from(span.text);
          assert.equal(
            chars.length,
            span.width,
            "border-line spans contain single-cell characters",
          );
          for (const char of chars) {
            if (x >= wrapper.x + wrapper.width) assert.equal(char, " ");
            x++;
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 180));
      await animationView.renderOnce();
      assert.ok(!container.getChildren().includes(wrapper));
    } finally {
      animationView.renderer.destroy();
    }
    assert.equal(animationTracker.disposals, 1);
    assert.equal(subscriptions, 0);
  }
  // Check clipping by terminal cells at a nonzero origin, including background.
  for (const width of [42, 25]) {
    const experiment = source.replace(
      '<box\n          width="100%"\n          minWidth={0}\n          maxWidth={42}',
      `<box width="100%" minWidth={0} maxWidth={${width}} marginLeft={5}`,
    );
    const measuredPlugin = await loadPlugin(
      experiment,
      `measured-${width}.mjs`,
    );
    const release = measuredPlugin.setup(context);
    mock.setInitialState(ready([row, sibling]));
    setRoute({ type: "session", sessionID: "root" });
    const measured = await testRender(
      () => slots["sidebar.content"].render({ sessionID: "root" }),
      { width: 70, height: 15 },
    );
    const tracker = mock.trackers.at(-1);
    const cells = (y) => {
      const result = [];
      for (const span of measured.captureSpans().lines[y].spans) {
        const chars = Array.from(span.text);
        assert.equal(
          chars.length,
          span.width,
          "sampled border row uses single-cell glyphs",
        );
        for (const char of chars)
          result.push({ char, fg: span.fg.toInts(), bg: span.bg.toInts() });
      }
      return result;
    };
    try {
      await measured.renderOnce();
      await Promise.resolve();
      const rootBox = measured.renderer.root.getChildren()[0];
      const savedBoxes = rootBox
        .getChildren()
        .filter((node) => node.borderStyle);
      const outsideBefore = cells(savedBoxes[0].y)
        .slice(0, 5)
        .concat(cells(savedBoxes[0].y).slice(5 + width));
      const siblingY = savedBoxes[1].y;
      listeners.get("session.execution.interrupted")({
        type: "session.execution.interrupted",
        data: { sessionID: row.id },
      });
      tracker.publish(ready([sibling]));
      await measured.renderOnce();
      const wrapper = rootBox
        .getChildren()
        .find((node) =>
          node
            .getChildren()
            .some(
              (child) =>
                child.borderStyle &&
                child.getChildren()[0]?.plainText === "worker: Build",
            ),
        );
      assert.ok(wrapper);
      const ghost = wrapper.getChildren()[0];
      const active = rootBox
        .getChildren()
        .find((node) =>
          node.getChildren()[0]?.plainText?.includes("worker: Other"),
        );
      assert.equal(wrapper.x, 5);
      assert.equal(wrapper.width, width);
      assert.equal(ghost.width, width);
      assert.equal(active.y, siblingY);
      const initialX = ghost.x;
      await new Promise((resolve) => setTimeout(resolve, 110));
      await measured.renderOnce();
      assert.ok(ghost.x > initialX);
      const outsideAfter = cells(ghost.y)
        .slice(0, 5)
        .concat(cells(ghost.y).slice(5 + width));
      assert.deepEqual(
        outsideAfter,
        outsideBefore,
        "foreground and background outside viewport remain unchanged",
      );
      assert.equal(active.y, siblingY);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await measured.renderOnce();
      assert.ok(!rootBox.getChildren().includes(wrapper));
    } finally {
      measured.renderer.destroy();
      release();
    }
    assert.equal(tracker.disposals, 1);
    assert.equal(listeners.size, 0);
  }
  // Below four cells there is no safe slide. Compare an exit with an ordinary
  // refresh to the same live rows, since narrow live borders are host-rendered.
  for (const width of [1, 2, 3]) {
    const sourceAtWidth = replaceOnce(
      source,
      '<box\n          width="100%"\n          minWidth={0}\n          maxWidth={42}',
      `<box width="100%" minWidth={0} maxWidth={${width}} marginLeft={5}`,
    );
    const tinyPlugin = await loadPlugin(sourceAtWidth, `tiny-${width}.mjs`);
    const release = tinyPlugin.setup(context);
    const set = globalThis.setInterval,
      clear = globalThis.clearInterval;
    const intervals = new Set();
    globalThis.setInterval = (callback, delay, ...args) => {
      const handle = set(callback, delay, ...args);
      if (delay === 80) intervals.add(handle);
      return handle;
    };
    globalThis.clearInterval = (handle) => {
      intervals.delete(handle);
      clear(handle);
    };
    let tiny;
    try {
      mock.setInitialState(ready([sibling]));
      setRoute({ type: "session", sessionID: "root" });
      tiny = await testRender(
        () => slots["sidebar.content"].render({ sessionID: "root" }),
        { width: 70, height: 40 },
      );
      const tracker = mock.trackers.at(-1);
      await tiny.renderOnce();
      const viewport = tiny.renderer.root.getChildren()[0];
      assert.equal(viewport.x, 5);
      assert.equal(viewport.width, width);
      const active = () =>
        viewport
          .getChildren()
          .filter(
            (node) => node.borderStyle && node.getChildren()[0]?.plainText,
          );
      const geometry = (box) => [box.x, box.y, box.width, box.height];
      const outside = () =>
        tiny.captureSpans().lines.map((line) => {
          let x = 0;
          return line.spans.flatMap((span) => {
            const glyphs = Array.from(span.text);
            assert.equal(
              glyphs.length,
              span.width,
              "tiny fixture uses single-cell glyphs",
            );
            return glyphs.flatMap((glyph) =>
              x++ < viewport.x || x > viewport.x + viewport.width
                ? [[glyph, span.fg.toInts(), span.bg.toInts()]]
                : [],
            );
          });
        });
      const reference = outside();
      tracker.publish(ready([sibling, row]));
      await tiny.renderOnce();
      assert.equal(active().length, 2);
      const siblingGeometry = geometry(active()[0]);
      listeners.get("session.execution.interrupted")({
        type: "session.execution.interrupted",
        data: { sessionID: row.id },
      });
      await tiny.renderOnce();
      assert.equal(intervals.size, 0, "loading stops the running spinner");
      tracker.publish(ready([sibling]));
      await tiny.renderOnce();
      assert.equal(active().length, 1);
      assert.deepEqual(geometry(active()[0]), siblingGeometry);
      assert.ok(
        !viewport
          .getChildren()
          .some((node) =>
            node
              .getChildren()
              .some(
                (child) =>
                  child.borderStyle &&
                  child.getChildren()[0]?.plainText === "worker: Build",
              ),
          ),
      );
      assert.equal(
        intervals.size,
        1,
        "only the live spinner timer is scheduled",
      );
      assert.deepEqual(
        outside(),
        reference,
        `no animation changes outside the ${width}-cell viewport`,
      );
    } finally {
      tiny?.renderer.destroy();
      release();
      globalThis.setInterval = set;
      globalThis.clearInterval = clear;
    }
    assert.equal(intervals.size, 0);
    assert.equal(subscriptions, 0);
  }
  // Full panel surfaces and geometry, including non-reactive mutation between ticks.
  const offsetSource = replaceOnce(
    source,
    '<box\n          width="100%"\n          minWidth={0}\n          maxWidth={42}',
    '<box width="100%" minWidth={0} maxWidth={42} marginLeft={5}',
  );
  const matrixPlugin = await loadPlugin(offsetSource, "solid-matrix.mjs");
  const releaseMatrix = matrixPlugin.setup(context);
  const savedNavigate = context.ui.router.navigate;
  context.ui.router.navigate = (target) => {
    events.push(["navigate", target]);
  };
  const [presentation, setPresentation] = createSignal("panel");
  const [matrixName, setMatrixName] = createSignal("subagent-sidebar.running");
  const [matrixSession, setMatrixSession] = createSignal("root");
  const matrixProps = {
    get name() {
      return matrixName();
    },
    get sessionID() {
      return matrixSession();
    },
    get presentation() {
      return presentation();
    },
  };
  const first = { id: "first", agent: "worker", title: "First" };
  const middle = {
    id: "middle",
    agent: "worker",
    title: "A long wide label 漢字 漢字 漢字 漢字 漢字 漢字 漢字 漢字 漢字",
  };
  const last = { id: "last", agent: "worker", title: "Last" };
  const all = [first, middle, last];
  const raised = RGBA.fromInts(237, 232, 224, 255);
  const base = RGBA.fromInts(9, 17, 26, 255);
  context.theme.background.raised.base = raised;
  context.theme.background.base = base;
  setRoute({ type: "session", sessionID: "root" });
  mock.setInitialState(ready(all));
  currentPanel = { name: matrixName(), sessionID: matrixSession() };
  const matrix = await testRender(
    () => slots["session.panel"].render(matrixProps),
    { width: 70, height: 30 },
  );
  const matrixTracker = mock.trackers.at(-1);
  const rootBox = () => panelList(matrix);
  const liveBoxes = () =>
    rootBox()
      .getChildren()
      .filter((node) => node.borderStyle && node.getChildren()[0]?.plainText);
  const ghostWrapper = () =>
    rootBox()
      .getChildren()
      .find((node) =>
        node
          .getChildren()
          .some(
            (child) =>
              child.borderStyle &&
              child.getChildren()[0]?.plainText &&
              !child.getChildren()[0].plainText.startsWith("⠋") &&
              all.some((item) =>
                child.getChildren()[0].plainText.includes(item.title),
              ),
          ),
      );
  const sendMatrix = (id) =>
    listeners.get("session.execution.succeeded")({
      type: "session.execution.succeeded",
      data: { sessionID: id },
    });
  const snapshotOutside = () =>
    matrix.captureSpans().lines.map((line) => {
      const result = [];
      let x = 0;
      for (const span of line.spans) {
        // Outside cells are blank in this fixture; span widths are terminal cells.
        for (let i = 0; i < span.width; i++, x++)
          if (x < 5 || x >= 5 + rootBox().width)
            result.push([span.fg.toInts(), span.bg.toInts()]);
      }
      return result;
    });
  try {
    await matrix.renderOnce();
    await Promise.resolve();
    for (const exiting of all) {
      matrixTracker.publish(ready(all));
      await matrix.renderOnce();
      await Promise.resolve();
      const before = liveBoxes();
      const initial = before.map((box) => ({
        x: box.x,
        y: box.y,
        height: box.height,
        color: colorAt(box.x, box.y + 1, matrix),
      }));
      if (exiting === middle)
        assert.ok(initial[1].height > 3, "wide Unicode label wraps");
      const listIdentity = rootBox(),
        trackerCount = mock.trackers.length,
        disposals = matrixTracker.disposals;
      sendMatrix(exiting.id);
      await matrix.renderOnce();
      assert.equal(
        rootBox(),
        listIdentity,
        "loading preserves keyed list identity",
      );
      assert.equal(
        mock.trackers.length,
        trackerCount,
        "loading does not create a tracker",
      );
      assert.equal(mock.trackers.at(-1), matrixTracker);
      assert.equal(matrixTracker.disposals, disposals);
      matrixTracker.publish(ready(all.filter((item) => item !== exiting)));
      await matrix.renderOnce();
      const wrapper = ghostWrapper();
      assert.ok(
        wrapper,
        `ghost for ${exiting.id}; nodes ${JSON.stringify(
          rootBox()
            .getChildren()
            .map((n) => ({
              x: n.x,
              y: n.y,
              width: n.width,
              children: n
                .getChildren()
                .map((c) => ({
                  border: c.borderStyle,
                  text: c.getChildren()[0]?.plainText,
                })),
            })),
        )}`,
      );
      assert.equal(wrapper.x, 5);
      assert.equal(wrapper.height, initial[all.indexOf(exiting)].height);
      assert.equal(wrapper.getChildren()[0].height, wrapper.height);
      assert.deepEqual(
        wrapper.getChildren()[0].backgroundColor.toInts(),
        raised.toInts(),
      );
      const after = liveBoxes();
      for (let i = 0; i < all.length; i++)
        if (all[i] !== exiting) {
          const box = after.find((node) =>
            node.getChildren()[0].plainText.includes(all[i].title),
          );
          assert.ok(box);
          assert.equal(box.x, initial[i].x);
          assert.equal(box.y, initial[i].y);
          assert.deepEqual(colorAt(box.x, box.y + 1, matrix), initial[i].color);
        }
      const initialX = wrapper.getChildren()[0].x;
      const outsideBeforeMove = snapshotOutside();
      await new Promise((resolve) => setTimeout(resolve, 110));
      await matrix.renderOnce();
      assert.ok(wrapper.getChildren()[0].x > initialX, "ghost moves right");
      assert.deepEqual(
        snapshotOutside(),
        outsideBeforeMove,
        "ghost remains clipped",
      );
      const beforeClick = events.length;
      await matrix.mockMouse.click(wrapper.x, wrapper.y);
      assert.equal(events.length, beforeClick, "ghost does not navigate");
      const active = after[0];
      await matrix.mockMouse.click(active.x, active.y);
      assert.equal(
        events[beforeClick][0],
        "navigate",
        "adjacent live box navigates while ghost exists",
      );
      setRoute({ type: "session", sessionID: "root" });
      await new Promise((resolve) => setTimeout(resolve, 400));
      await matrix.renderOnce();
      assert.ok(!ghostWrapper());
    }
    matrixTracker.publish(ready(all));
    await matrix.renderOnce();
    await Promise.resolve();
    sendMatrix(first.id);
    matrixTracker.publish(ready([middle, last]));
    await matrix.renderOnce();
    assert.ok(ghostWrapper());
    const presentationRoot = rootBox(),
      presentationTrackers = mock.trackers.length;
    setPresentation("fullscreen");
    await matrix.renderOnce();
    assert.equal(rootBox(), presentationRoot);
    assert.equal(mock.trackers.length, presentationTrackers);
    assert.equal(matrixTracker.disposals, 0);
    assert.ok(!ghostWrapper(), "reactive presentation change hides old ghost");
    await new Promise((resolve) => setTimeout(resolve, 90));
    await matrix.renderOnce();
    matrixTracker.publish(ready(all));
    await matrix.renderOnce();
    await Promise.resolve();
    sendMatrix(first.id);
    matrixTracker.publish(ready([middle, last]));
    await matrix.renderOnce();
    assert.deepEqual(
      ghostWrapper().getChildren()[0].backgroundColor.toInts(),
      base.toInts(),
    );
    const outside = snapshotOutside();
    base.a = 0;
    await matrix.renderOnce();
    assert.deepEqual(
      snapshotOutside(),
      outside,
      "intervening render cannot spill fg or bg after token alpha mutation",
    );
    assert.equal(ghostWrapper().getChildren()[0].backgroundColor.a, 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await matrix.renderOnce();
    assert.ok(!ghostWrapper(), "next timer removes mutated theme ghost");
    base.a = 1;
    setPresentation("panel");
    matrixTracker.publish(ready(all));
    await matrix.renderOnce();
    await Promise.resolve();
    sendMatrix(first.id);
    matrixTracker.publish(ready([middle, last]));
    await matrix.renderOnce();
    assert.ok(ghostWrapper());
    matrix.resize(25, 30);
    await matrix.renderOnce();
    await Promise.resolve();
    await matrix.renderOnce();
    assert.equal(
      rootBox().width,
      24,
      "one column is reserved for the scrollbar",
    );
    assert.ok(!ghostWrapper());
    matrixTracker.publish(ready(all));
    await matrix.renderOnce();
    await Promise.resolve();
    sendMatrix(last.id);
    matrixTracker.publish(ready([first, middle]));
    await matrix.renderOnce();
    assert.equal(ghostWrapper().width, 24);
    matrix.resize(70, 30);
    await matrix.renderOnce();
    await Promise.resolve();
    await matrix.renderOnce();
    assert.equal(rootBox().width, 42);
    assert.ok(!ghostWrapper());
    const oldRoot = rootBox(),
      oldCount = mock.trackers.length;
    currentPanel = { name: matrixName(), sessionID: "next-session" };
    setRoute({ type: "session", sessionID: "next-session" });
    setMatrixSession("next-session");
    await matrix.renderOnce();
    assert.equal(matrixTracker.disposals, 1, "key change disposes old tracker");
    assert.equal(mock.trackers.length, oldCount + 1);
    assert.notEqual(rootBox(), oldRoot);
    const replacementTracker = mock.trackers.at(-1);
    assert.deepEqual(replacementTracker.sessions.at(-1), "next-session");
    currentPanel = { name: "another.panel", sessionID: matrixSession() };
    setMatrixName("another.panel");
    await matrix.renderOnce();
    assert.equal(
      replacementTracker.disposals,
      1,
      "name change disposes keyed tracker",
    );
    assert.equal(subscriptions, 0);
  } finally {
    matrix.renderer.destroy();
    releaseMatrix();
    context.ui.router.navigate = savedNavigate;
  }
  mock.setExecutionEvents(false);

  // Use the real tracker with a manually advanced scheduler for scope transitions.
  const realTrackerPath = path.join(scratch, "scoped-tracker.mjs");
  const trackerURL = pathToFileURL(path.join(root, "tracker.mjs")).href;
  await writeFile(
    realTrackerPath,
    `
    import { createTracker as realTracker } from ${JSON.stringify(trackerURL)};
    export const trackers = [];
    export const publications = [];
    export const calls = [];
    export const timers = new Map();
    export function createTracker({ client, subscribe, publish }) {
      const tracker = realTracker({ client, subscribe,
        publish(state) { publications.push(state.kind); publish(state); },
        schedule(fn, delay) { const key = Symbol(); timers.set(key, { fn, delay }); return key; },
        cancel(key) { timers.delete(key); },
      });
      const entry = { disposals: 0,
        setSession(id) { calls.push(id); tracker.setSession(id); },
        dispose() { entry.disposals++; tracker.dispose(); },
      };
      trackers.push(entry);
      return entry;
    }
  `,
  );
  const scopeTracker = await import(pathToFileURL(realTrackerPath).href);
  const scopePlugin = await loadPlugin(
    source,
    "solid-scope.mjs",
    realTrackerPath,
  );
  let activeSessions = {
    [row.id]: { type: "running" },
    [sibling.id]: { type: "running" },
  };
  const scopeRecords = new Map(
    [row, sibling].map((item) => [item.id, { ...item, parentID: "root" }]),
  );
  scopeRecords.set("root", { id: "root" });
  scopeRecords.set("unrelated", { id: "unrelated" });
  const scopeCleanup = scopePlugin.setup({
    ...context,
    client: {
      session: {
        async active() {
          return activeSessions;
        },
        async get({ sessionID }) {
          return scopeRecords.get(sessionID);
        },
      },
    },
  });
  const sessionRoute = (sessionID) => ({ type: "session", sessionID });
  const [scopeSession, setScopeSession] = createSignal("root");
  currentPanel = undefined;
  setRoute(sessionRoute("root"));
  const scoped = await testRender(
    () =>
      slots["sidebar.content"].render({
        get sessionID() {
          return scopeSession();
        },
      }),
    { width: 60, height: 15 },
  );
  const listRoot = () => scoped.renderer.root.getChildren()[0];
  const scopedRows = () =>
    listRoot()
      .getChildren()
      .filter((node) => node.borderStyle);
  const scopedGhost = () =>
    listRoot()
      .getChildren()
      .find((node) => node.getChildren().some((child) => child.borderStyle));
  const scopedText = () =>
    listRoot()
      .getChildren()
      .map((node) => node.plainText)
      .join(" ");
  const scopedColors = () =>
    scopedRows().map((node) => colorAt(node.x, node.y + 1, scoped));
  const runRound = async () => {
    const next = [...scopeTracker.timers].find(
      ([, timer]) => timer.delay === 25,
    );
    assert.ok(next, "tracker scheduled a reconciliation");
    scopeTracker.timers.delete(next[0]);
    next[1].fn();
    for (let i = 0; i < 80; i++) await Promise.resolve();
    await scoped.renderOnce();
  };
  const changeTogether = (id) =>
    batch(() => {
      setScopeSession(id);
      setRoute(sessionRoute(id));
    });
  try {
    const savedRoot = listRoot();
    const tracker = scopeTracker.trackers[0];
    await runRound();
    assert.equal(scopedRows().length, 2);
    const palette = scopedColors();
    for (const [order, target] of [
      ["props-first", sibling.id],
      ["route-first", row.id],
      ["paired", sibling.id],
    ]) {
      let [firstRow] = scopedRows();
      // A settled completion leaves the first row active beside a ghost.
      if (order === "route-first") {
        delete activeSessions[sibling.id];
        listeners.get("session.execution.succeeded")({
          type: "session.execution.succeeded",
          data: { sessionID: sibling.id },
        });
        await runRound();
        assert.ok(scopedGhost());
        [firstRow] = scopedRows();
      }
      const old = firstRow._mouseListeners.down,
        previousCalls = scopeTracker.calls.length;
      const previousStates = scopeTracker.publications.length,
        previousEvents = events.length;
      if (order === "props-first") setScopeSession(target);
      else if (order === "route-first") setRoute(sessionRoute(target));
      else changeTogether(target);
      if (order !== "paired") {
        assert.deepEqual(
          scopedRows(),
          [],
          `${order} hides old rows synchronously`,
        );
        assert.equal(scopedGhost(), undefined, `${order} hides the ghost`);
        old({ button: 0 });
        assert.equal(events.length, previousEvents);
        await scoped.renderOnce();
        assert.equal(
          scopeTracker.calls.length,
          previousCalls,
          "selection is deferred until coherence",
        );
        if (order === "props-first") setRoute(sessionRoute(target));
        else setScopeSession(target);
      }
      await scoped.renderOnce();
      assert.deepEqual(scopeTracker.calls.slice(previousCalls), [target]);
      assert.deepEqual(
        scopeTracker.publications.slice(previousStates),
        [],
        "soft selection publishes no loading frame",
      );
      assert.doesNotMatch(scopedText(), /Loading/);
      const current = scopedRows();
      assert.equal(current.length, order === "route-first" ? 1 : 2);
      assert.notEqual(current[0], firstRow);
      assert.equal(scopedGhost(), undefined);
      assert.deepEqual(scopedColors(), palette.slice(0, current.length));
      assert.match(current[0].getChildren()[0].plainText, /worker: Build$/);
      if (current.length === 2)
        assert.match(current[1].getChildren()[0].plainText, /worker: Other$/);
      assert.equal(
        (target === row.id ? current[0] : current[1]).borderStyle,
        "heavy",
      );
      old({ button: 0 });
      assert.equal(
        events.length,
        previousEvents,
        "saved handler cannot navigate after same row ID reappears",
      );
      assert.equal(listRoot(), savedRoot);
      assert.deepEqual(scopeTracker.trackers, [tracker]);
      assert.equal(tracker.disposals, 0);
      if (order === "route-first")
        activeSessions[sibling.id] = { type: "running" };
      await runRound();
    }

    // Return to the same committed ID after a real publication was rejected.
    setRoute(sessionRoute("root"));
    listeners.get("session.execution.started")({
      type: "session.execution.started",
      data: { sessionID: row.id },
    });
    await runRound();
    assert.deepEqual(scopedRows(), []);
    const previousCalls = scopeTracker.calls.length;
    batch(() => {
      setRoute(sessionRoute(sibling.id));
      assert.deepEqual(
        scopedRows(),
        [],
        "restored inputs must not expose the stale snapshot before the effect",
      );
    });
    assert.deepEqual(
      scopeTracker.calls.slice(previousCalls),
      ["", sibling.id],
      "dropped publication forces a same-ID refresh",
    );
    await scoped.renderOnce();
    assert.match(scopedText(), /Loading/);
    await runRound();
    assert.equal(scopedRows().length, 2);
    const selected = scopedRows()[1],
      beforeClick = events.length;
    await scoped.mockMouse.click(selected.x, selected.y);
    assert.deepEqual(events.slice(beforeClick), [
      ["navigate", sessionRoute(sibling.id)],
      [
        "open",
        sibling.id,
        "subagent-sidebar.running",
        { presentation: "panel" },
      ],
    ]);

    const expiry = [...scopeTracker.timers].find(
      ([, timer]) => timer.delay === 8000,
    );
    assert.ok(expiry, "real tracker scheduled snapshot expiry");
    scopeTracker.timers.delete(expiry[0]);
    expiry[1].fn();
    changeTogether(row.id);
    await scoped.renderOnce();
    assert.deepEqual(scopedRows(), []);
    assert.match(scopedText(), /Loading/);
    activeSessions = null;
    await runRound();
    assert.match(scopedText(), /Subagents unavailable/);
    changeTogether(sibling.id);
    await scoped.renderOnce();
    assert.deepEqual(scopedRows(), []);
    assert.match(scopedText(), /Loading/);

    activeSessions = {
      [row.id]: { type: "running" },
      [sibling.id]: { type: "running" },
    };
    await runRound();
    assert.equal(scopedRows().length, 2);
    changeTogether("unrelated");
    await scoped.renderOnce();
    assert.deepEqual(scopedRows(), []);
    assert.match(scopedText(), /Loading/);
    await runRound();
    assert.deepEqual(
      scopedRows(),
      [],
      "unrelated conversation reconciles to its own rows",
    );
    assert.doesNotMatch(scopedText(), /Loading/);
    assert.equal(listRoot(), savedRoot);
    assert.deepEqual(scopeTracker.trackers, [tracker]);
  } finally {
    scoped.renderer.destroy();
    scopeCleanup();
  }
  assert.equal(scopeTracker.trackers[0].disposals, 1);
  assert.equal(scopeTracker.timers.size, 0);
  assert.equal(listeners.size, 0);
  assert.equal(subscriptions, 0);

  // Real Solid owners and the real tracker: a host component boundary and a
  // deliberately tracked parent. The red build changes only the scratch source.
  const realTracker = await import(
    pathToFileURL(path.join(root, "tracker.mjs")).href
  );
  const trackerAdapter = path.join(scratch, "host-tracker.mjs");
  await writeFile(
    trackerAdapter,
    "export const createTracker = (...args) => globalThis.sidebarHostTracker(...args);\n",
  );
  const fixedRegistration =
    'render: (props) => untrack(() => SubagentList(props, () => "panel")),';
  const redSource = replaceOnce(
    source,
    fixedRegistration,
    'render: (props) => SubagentList(props, () => "panel"),',
  );
  const hostFixed = await loadPlugin(source, "host-fixed.mjs", trackerAdapter);
  const hostRed = await loadPlugin(redSource, "host-red.mjs", trackerAdapter);
  const runHost = async (pluginUnderTest, mode, expectRed = false) => {
    const slots = new Map(),
      listeners = new Map(),
      timers = new Set(),
      intervals = new Set();
    const stats = {
      constructions: 0,
      disposals: 0,
      claims: 0,
      ready: 0,
      sessions: [],
    };
    const errors = [],
      navigation = [];
    const nativeSetTimeout = globalThis.setTimeout,
      nativeClearTimeout = globalThis.clearTimeout;
    const nativeSetInterval = globalThis.setInterval,
      nativeClearInterval = globalThis.clearInterval;
    const [route, setRoute] = createSignal({
      type: "session",
      sessionID: "root",
    });
    const [selected, setSelected] = createSignal("root");
    const records = new Map([
      ["root", { id: "root" }],
      [
        "alpha",
        { id: "alpha", parentID: "root", agent: "worker", title: "Alpha" },
      ],
      [
        "beta",
        { id: "beta", parentID: "root", agent: "worker", title: "Beta" },
      ],
    ]);
    const active = { alpha: { type: "running" }, beta: { type: "running" } };
    globalThis.sidebarHostTracker = ({ publish, ...options }) => {
      if (++stats.constructions > 2)
        throw new Error("bounded repeated tracker construction");
      const tracker = realTracker.createTracker({
        ...options,
        publish(value) {
          if (value.kind === "ready") stats.ready++;
          publish(value);
        },
        schedule(fn, delay) {
          const handle = nativeSetTimeout(() => {
            timers.delete(handle);
            fn();
          }, delay);
          timers.add(handle);
          return handle;
        },
        cancel(handle) {
          timers.delete(handle);
          nativeClearTimeout(handle);
        },
      });
      return {
        setSession(id) {
          stats.sessions.push(id);
          tracker.setSession(id);
        },
        dispose() {
          stats.disposals++;
          tracker.dispose();
        },
      };
    };
    // Instrument intervals during this isolated renderer lifetime.
    globalThis.setInterval = (fn, delay) => {
      const handle = nativeSetInterval(fn, delay);
      intervals.add(handle);
      return handle;
    };
    globalThis.clearInterval = (handle) => {
      intervals.delete(handle);
      nativeClearInterval(handle);
    };
    const release = pluginUnderTest.setup({
      theme: {
        text: { base: "#ffffff", muted: "#999999" },
        background: {
          raised: { base: RGBA.fromInts(20, 20, 20, 255) },
          base: RGBA.fromInts(10, 10, 10, 255),
        },
      },
      client: {
        session: {
          async active() {
            return { ...active };
          },
          async get({ sessionID }) {
            return records.get(sessionID);
          },
        },
      },
      data: {
        on(type, callback) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          const callbacks = listeners.get(type);
          callbacks.add(callback);
          return () => {
            callbacks.delete(callback);
            if (!callbacks.size) listeners.delete(type);
          };
        },
        session: { get: (id) => records.get(id) },
      },
      ui: {
        slot(config) {
          slots.set(config.append, config);
          return () => slots.delete(config.append);
        },
        router: {
          current: route,
          navigate(next) {
            navigation.push(["navigate", next.sessionID]);
            setRoute(next);
          },
        },
        panel: {
          open(name, options) {
            navigation.push(["open", name, options.presentation]);
            return true;
          },
        },
      },
    });
    const slot = slots.get("sidebar.content");
    const input = {
      get sessionID() {
        return selected();
      },
    };
    const claim = {
      render(props) {
        stats.claims++;
        return slot.render(props);
      },
    };
    const wrapper = () =>
      mode === "host"
        ? createComponent(claim.render, mergeProps(input))
        : createMemo(() => claim.render(mergeProps(input)));
    const boundary = () =>
      createComponent(ErrorBoundary, {
        fallback(error) {
          errors.push(String(error));
          return undefined;
        },
        get children() {
          return createComponent(wrapper, {});
        },
      });
    const waitFor = async (label, condition) => {
      const deadline = performance.now() + 1800;
      while (!condition()) {
        assert.deepEqual(errors, [], `${label}: unexpected boundary error`);
        assert.ok(
          performance.now() < deadline,
          `${label} timed out: ${JSON.stringify(stats)}`,
        );
        await new Promise((resolve) => nativeSetTimeout(resolve, 10));
      }
    };
    let hostView;
    try {
      hostView = await testRender(boundary, { width: 65, height: 18 });
      if (expectRed) {
        await waitFor("bounded red reproduction", () => errors.length > 0);
        assert.match(errors[0], /bounded repeated tracker construction/);
        assert.ok(
          stats.constructions >= 3 && stats.constructions <= 5,
          `bounded attempts: ${stats.constructions}`,
        );
        console.log(
          `tracked host red: bounded repeated construction at ${stats.constructions} attempts`,
        );
        return;
      }
      const rootNode = () => hostView.renderer.root.getChildren()[0];
      const rows = () =>
        rootNode()
          ?.getChildren()
          .filter(
            (node) => node.borderStyle && node.getChildren()[0]?.plainText,
          ) ?? [];
      const ghost = () =>
        rootNode()
          ?.getChildren()
          .flatMap((node) => node.getChildren())
          .find(
            (node) =>
              node.borderStyle &&
              node.getChildren()[0]?.plainText?.includes("Alpha"),
          );
      const show = async (labels) => {
        await hostView.renderOnce();
        assert.deepEqual(errors, []);
        const frame = hostView
          .captureSpans()
          .lines.map((line) => line.spans.map((span) => span.text).join(""))
          .join("\n");
        assert.match(frame, /Running subagents/);
        assert.deepEqual(
          rows().map(
            (box) => box.getChildren()[0].plainText.match(/worker: (.*)$/)?.[1],
          ),
          labels,
        );
        for (const label of labels)
          assert.ok(frame.includes(`worker: ${label}`));
      };
      await waitFor("root ready", () => stats.ready > 0);
      await show(["Alpha", "Beta"]);
      const list = rootNode();
      const before = stats.ready;
      delete active.alpha;
      for (const callback of [...listeners.get("session.execution.succeeded")])
        callback({
          type: "session.execution.succeeded",
          data: { sessionID: "alpha" },
          durable: { seq: 1 },
        });
      await waitFor("completion ready", () => stats.ready > before);
      await show(["Beta"]);
      assert.ok(ghost(), "confirmed completion creates a slide");
      const exiting = ghost(),
        startX = exiting.x;
      await new Promise((resolve) => nativeSetTimeout(resolve, 110));
      await hostView.renderOnce();
      assert.ok(exiting.x > startX, "completion slide advances");
      await waitFor("slide ends", () => !ghost());
      await show(["Beta"]);
      const childReady = stats.ready,
        beta = rows()[0];
      await hostView.mockMouse.click(beta.x, beta.y);
      assert.equal(route().sessionID, "beta");
      assert.equal(rows().length, 0, "route-first mismatch hides stale rows");
      setSelected("beta");
      await waitFor("child ready", () => stats.ready > childReady);
      await show(["Beta"]);
      assert.equal(
        rows()[0].borderStyle,
        "heavy",
        "selected child is highlighted",
      );
      assert.ok(
        stats.sessions.includes("beta"),
        "getter-backed session reaches tracker",
      );
      await hostView.mockMouse.moveTo(60, 17);
      const parentReady = stats.ready;
      setSelected("root");
      assert.equal(rows().length, 0, "props-first mismatch hides stale rows");
      setRoute({ type: "session", sessionID: "root" });
      await waitFor("parent ready", () => stats.ready > parentReady);
      await show(["Beta"]);
      assert.equal(rows()[0].borderStyle, "single");
      assert.equal(
        rootNode(),
        list,
        "list owner survives tracker and scope updates",
      );
      assert.equal(stats.constructions, 1);
      assert.equal(stats.claims, 1);
      assert.deepEqual(navigation, [
        ["navigate", "beta"],
        ["open", "subagent-sidebar.running", "panel"],
      ]);
      console.log(
        `${mode} host green: one tracker, completion slide and reactive child/parent`,
      );
    } finally {
      hostView?.renderer.destroy();
      release();
      globalThis.setInterval = nativeSetInterval;
      globalThis.clearInterval = nativeClearInterval;
      delete globalThis.sidebarHostTracker;
      assert.equal(listeners.size, 0, "all tracker listeners removed");
      assert.equal(timers.size, 0, "all tracker timers removed");
      assert.equal(intervals.size, 0, "all intervals removed");
      assert.equal(slots.size, 0, "all slots unregistered");
      assert.equal(stats.disposals, Math.min(stats.constructions, 2));
    }
  };
  await runHost(hostRed, "tracked", true);
  await runHost(hostFixed, "host");
  await runHost(hostFixed, "tracked");
}

if (process.argv[2] === "--headless-solid")
  await runHeadlessSolid(process.argv[3], process.argv[4]);
else
  test("sidebar callbacks and color allocation with a mocked Solid scheduler", async (t) => {
    const scratch = await mkdtemp("/tmp/opencode/sidebar-tui-test-");
    const savedSetInterval = globalThis.setInterval;
    const savedClearInterval = globalThis.clearInterval;
    const savedRandom = Math.random;
    try {
      Math.random = () => 0.13;
      const output = path.join(scratch, "tui.mjs");
      const build = spawnSync(
        "bun",
        [
          "build",
          "tui.tsx",
          "--external",
          "*",
          "--target",
          "bun",
          "--outfile",
          output,
        ],
        {
          cwd: root,
          encoding: "utf8",
        },
      );
      if (build.error?.code === "ENOENT") {
        t.skip(
          "Bun compiler is not available on PATH; no dependencies were installed",
        );
        return;
      }
      assert.ifError(build.error);
      assert.equal(
        build.status,
        0,
        `Bun build failed (signal ${build.signal}):\n${build.stdout}\n${build.stderr}`,
      );

      let source = await readFile(output, "utf8");
      for (const [expected, replacement] of [
        [
          'import { Plugin } from "@opencode/plugin/tui";',
          'import { Plugin } from "./doubles.mjs";',
        ],
        [
          'import {\n  batch,\n  createEffect,\n  createMemo,\n  createSignal,\n  For,\n  onCleanup,\n  Show,\n  untrack\n} from "solid-js";',
          'import { batch, createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "./doubles.mjs";',
        ],
        [
          'import { createTracker } from "./tracker.mjs";',
          'import { createTracker } from "./doubles.mjs";',
        ],
        [
          'import { jsxDEV } from "react/jsx-dev-runtime";',
          'import { jsxDEV } from "./doubles.mjs";',
        ],
      ])
        source = replaceOnce(source, expected, replacement);
      // Bun's development JSX evaluates props eagerly; expose the list accessor to the manual scheduler.
      source = replaceOnce(
        source,
        "each: displayRows(),",
        "get each() { return displayRows(); },",
      );
      source = replaceOnce(
        source,
        "when: ready()?.rows.length === 0 && !ready()?.incomplete && displayRows().length === 0,",
        "get when() { return ready()?.rows.length === 0 && !ready()?.incomplete && displayRows().length === 0; },",
      );
      await writeFile(
        path.join(scratch, "doubles.mjs"),
        sidebarDoublesSource(),
      );
      await writeFile(output, `${source}\nexport { findPastelColor };\n`);

      const mock = await import(
        pathToFileURL(path.join(scratch, "doubles.mjs")).href
      );
      const { default: plugin, findPastelColor } = await import(
        pathToFileURL(output).href
      );
      assertFallbackTraversal(findPastelColor);
      const intervals = new Map();
      const cleared = [];
      let nextHandle = 0;
      globalThis.setInterval = (callback, delay) => {
        const handle = ++nextHandle;
        intervals.set(handle, { callback, delay });
        return handle;
      };
      globalThis.clearInterval = (handle) => {
        cleared.push(handle);
        assert.ok(
          intervals.delete(handle),
          `clearing unknown interval ${handle}`,
        );
      };

      const navigations = [];
      const calls = [];
      const disposals = [];
      const interrupts = [];
      let interruptResult = { interrupted: true };
      const slots = {};
      let route = { type: "session", sessionID: "root" };
      let redirect = false;
      let fail = false;
      let subscriptions = 0;
      let slot;
      const context = {
        theme: {
          text: { base: "base", muted: "muted" },
          background: {
            raised: {
              base: {
                a: 1,
                toInts() {
                  return [20, 20, 20, this.a * 255];
                },
              },
            },
            base: {
              a: 1,
              toInts() {
                return [10, 10, 10, this.a * 255];
              },
            },
          },
        },
        client: {},
        data: {
          on() {
            subscriptions++;
            return () => subscriptions--;
          },
        },
        ui: {
          slot(config) {
            slots[config.append] = config;
            if (config.append === "sidebar.content") slot = config;
            return () => disposals.push(config.append);
          },
          router: {
            current() {
              return route;
            },
            navigate(target) {
              calls.push(["navigate", target]);
              navigations.push(target);
              if (fail) throw new Error("navigation failed");
              route = redirect
                ? { type: "session", sessionID: "redirected" }
                : target;
            },
          },
          panel: {
            open(name, options) {
              calls.push(["open", route.sessionID, name, options]);
              return false;
            },
          },
        },
      };
      assert.equal(plugin.id, "subagent-sidebar");
      const unregister = plugin.setup(context);
      assert.equal(slot.append, "sidebar.content");
      assert.equal(slots["session.panel"].append, "session.panel");
      unregister();
      assert.deepEqual(disposals, ["session.panel", "sidebar.content"]);
      const props = { sessionID: "root" };
      const mainStart = mock.elements.length;
      const mainList = slot.render(props);
      assert.equal(
        mainList.type,
        "box",
        "native sidebar keeps the list as its root",
      );
      assert.equal(mainList.props.width, "100%");
      assert.equal(mainList.props.maxWidth, 42);
      assert.ok(
        !mock.elements
          .slice(mainStart)
          .some((element) => element.type === "scrollbox"),
        "native sidebar is not wrapped",
      );
      assert.equal(mock.trackers.length, 1);
      const tracker = mock.trackers[0];
      assert.equal(mock.effects.length, 2);
      mock.runEffect(0);
      props.sessionID = "child";
      route = { type: "session", sessionID: "child" };
      mock.runEffect(0);
      assert.deepEqual(tracker.sessions, ["root", "child"]);

      const forElements = mock.elements.filter(
        (element) => element.type === mock.For,
      );
      assert.equal(forElements.length, 1);
      const renderRow = forElements[0].props.children;
      assert.equal(typeof renderRow, "function");
      const row = { id: "agent-1", agent: "worker", title: "Build" };
      const ready = (rows) => ({ kind: "ready", rows, incomplete: false });
      tracker.publish(ready([row]));
      // Signals do not schedule anything in this mock: execute and clean effects explicitly.
      mock.runEffect(1);
      assert.equal(intervals.size, 1);
      const [firstHandle, firstInterval] = [...intervals][0];
      assert.equal(firstInterval.delay, 80);
      const assertLine = (box, frame, label, bold = false) => {
        const text = box.props.children;
        assert.equal(text.type, "text");
        assert.equal(text.props.fg, context.theme.text.base);
        assert.equal(text.props.wrapMode, "char");
        const [spinner, separator, labelNode] = text.props.children;
        assert.equal(spinner.type, "span");
        assert.equal(spinner.props.style.fg, box.props.borderColor);
        assert.equal(separator, " ");
        if (bold) {
          assert.equal(spinner.props.children.type, "b");
          assert.equal(spinner.props.children.props.children, frame);
          assert.equal(labelNode.type, "b");
          assert.equal(labelNode.props.children, label);
        } else {
          assert.equal(spinner.props.children, frame);
          assert.equal(labelNode, label);
        }
      };
      const oldBox = renderRow(row);
      assert.equal(oldBox.type, "box");
      assert.equal(oldBox.props.border, true);
      assert.equal(oldBox.props.borderStyle, "single");
      assert.match(oldBox.props.borderColor, /^#[0-9a-f]{6}$/);
      const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
      assertLine(oldBox, frames[0], "worker: Build");
      for (const frame of [...frames.slice(1), frames[0]]) {
        firstInterval.callback();
        assertLine(renderRow(row), frame, "worker: Build");
      }

      const onMouseDown = oldBox.props.onMouseDown;
      onMouseDown({ button: 2 });
      onMouseDown({ button: 1 });
      assert.deepEqual(navigations, []);
      onMouseDown({ button: 0 });
      assert.deepEqual(navigations, [{ type: "session", sessionID: row.id }]);
      assert.deepEqual(calls, [
        ["navigate", { type: "session", sessionID: row.id }],
        ["open", row.id, "subagent-sidebar.running", { presentation: "panel" }],
      ]);
      route = { type: "session", sessionID: "child" }; // Keep the remaining click cases in the same scope.
      tracker.publish(ready([{ id: "other", agent: "", title: "Other" }]));
      onMouseDown({ button: 0 });
      for (const kind of ["loading", "unavailable"]) {
        tracker.publish({ kind, rows: [row] });
        onMouseDown({ button: 0 });
      }
      assert.deepEqual(navigations, [{ type: "session", sessionID: row.id }]);
      assert.equal(calls.length, 2);
      tracker.publish(ready([row]));
      redirect = true;
      onMouseDown({ button: 0 });
      redirect = false;
      route = { type: "session", sessionID: "child" };
      fail = true;
      onMouseDown({ button: 0 });
      fail = false;
      assert.deepEqual(calls.slice(2), [
        ["navigate", { type: "session", sessionID: row.id }],
        ["navigate", { type: "session", sessionID: row.id }],
      ]);

      tracker.publish(ready([]));
      mock.runEffect(1);
      assert.equal(intervals.size, 0);
      assert.deepEqual(cleared, [firstHandle]);
      tracker.publish(ready([row]));
      mock.runEffect(1);
      assert.equal(intervals.size, 1);
      const secondHandle = [...intervals.keys()][0];
      assert.equal(intervals.get(secondHandle).delay, 80);
      tracker.publish({ kind: "unavailable", rows: [] });
      mock.runEffect(1);
      assert.equal(intervals.size, 0);
      assert.deepEqual(cleared, [firstHandle, secondHandle]);

      tracker.publish(ready([row]));
      mock.runEffect(1);
      assert.equal(intervals.size, 1);
      const thirdHandle = [...intervals.keys()][0];
      props.sessionID = "another-root";
      route = { type: "session", sessionID: "another-root" };
      mock.runEffect(0);
      tracker.publish({ kind: "loading", rows: [] });
      mock.runEffect(1);
      assert.deepEqual(tracker.sessions, ["root", "child", "another-root"]);
      assert.equal(intervals.size, 0);
      assert.deepEqual(cleared, [firstHandle, secondHandle, thirdHandle]);
      tracker.publish(ready([row]));
      mock.runEffect(1);
      assert.equal(intervals.size, 1);
      const finalHandle = [...intervals.keys()][0];
      assert.equal(intervals.get(finalHandle).delay, 80);
      mock.disposeRoot();
      assert.equal(intervals.size, 0);
      assert.deepEqual(cleared, [
        firstHandle,
        secondHandle,
        thirdHandle,
        finalHandle,
      ]);
      assert.equal(tracker.disposals, 1);
      assert.equal(subscriptions, 0);

      // An irrelevant panel creates no list. A matching panel gets the same cached rows/colors.
      const panelProps = { name: "other.panel", sessionID: row.id };
      const beforePanel = mock.trackers.length;
      let panelShow = slots["session.panel"].render(panelProps);
      assert.equal(panelShow.props.when, false);
      assert.equal(mock.trackers.length, beforePanel);
      panelProps.name = "subagent-sidebar.running";
      route = { type: "session", sessionID: row.id };
      mock.setInitialState(
        ready([row, { id: "panel-next", agent: "worker", title: "Next" }]),
      );
      panelShow = slots["session.panel"].render(panelProps);
      assert.equal(panelShow.props.when, row.id);
      const panelScrollbox = panelShow.props.children(panelShow.props.when);
      const assertPanelScrollbox = (scrollbox, background, foreground) => {
        assert.equal(scrollbox.type, "scrollbox");
        assert.equal(scrollbox.props.width, "100%");
        assert.equal(scrollbox.props.height, "100%");
        assert.equal(scrollbox.props.flexGrow, 1);
        assert.equal(scrollbox.props.minHeight, 0);
        assert.deepEqual(scrollbox.props.horizontalScrollbarOptions, {
          visible: false,
        });
        const vertical = scrollbox.props.verticalScrollbarOptions;
        assert.equal(vertical.position, "absolute");
        assert.equal(vertical.right, 0);
        assert.equal(vertical.top, 0);
        assert.equal(vertical.width, 1);
        assert.equal(vertical.height, "100%");
        assert.notEqual(vertical.visible, false);
        assert.equal(vertical.trackOptions.backgroundColor, background);
        assert.equal(vertical.trackOptions.foregroundColor, foreground);
        const content = scrollbox.props.children;
        assert.equal(content.type, "box");
        assert.equal(content.props.flexShrink, 0);
        assert.equal(content.props.paddingRight, 1);
        assert.equal(content.props.children.type, "box");
        assert.equal(content.props.children.props.maxWidth, 42);
      };
      assertPanelScrollbox(
        panelScrollbox,
        context.theme.background.raised.base,
        context.theme.text.muted,
      );
      const panelFor = mock.elements
        .filter((element) => element.type === mock.For)
        .at(-1);
      const panelRows = panelFor.props.each;
      const selected = mock.runRow(panelFor.props.children, panelRows[0]).box;
      assert.equal(selected.props.borderStyle, "heavy");
      assert.equal(selected.props.borderColor, oldBox.props.borderColor);
      const nextBox = mock.runRow(panelFor.props.children, panelRows[1]).box;
      nextBox.props.onMouseDown({ button: 0 });
      assert.deepEqual(calls.slice(-2), [
        ["navigate", { type: "session", sessionID: "panel-next" }],
        [
          "open",
          "panel-next",
          "subagent-sidebar.running",
          { presentation: "panel" },
        ],
      ]);
      mock.disposeRoot();
      assert.equal(subscriptions, 0);

      // Both presentations use their own surface and honor the optional scrollbar token.
      for (const presentation of ["panel", "fullscreen"]) {
        for (const scrollbar of [undefined, { base: "scrollbar" }]) {
          context.theme.scrollbar = scrollbar;
          const viewProps = {
            name: panelProps.name,
            sessionID: row.id,
            presentation,
          };
          const show = slots["session.panel"].render(viewProps);
          assert.equal(show.props.when, row.id);
          const scrollbox = show.props.children(show.props.when);
          assertPanelScrollbox(
            scrollbox,
            presentation === "panel"
              ? context.theme.background.raised.base
              : context.theme.background.base,
            scrollbar?.base ?? context.theme.text.muted,
          );
          mock.disposeRoot();
          assert.equal(subscriptions, 0);
        }
      }
      delete context.theme.scrollbar;

      const background = context.theme.background;
      try {
        for (const partialBackground of [
          undefined,
          { base: background.base },
        ]) {
          context.theme.background = partialBackground;
          for (const presentation of ["panel", "fullscreen"]) {
            const show = slots["session.panel"].render({
              name: panelProps.name,
              sessionID: row.id,
              presentation,
            });
            assert.equal(
              show.props.children(show.props.when).type,
              "scrollbox",
              `${presentation}: missing optional theme surface is safe`,
            );
            mock.disposeRoot();
            assert.equal(subscriptions, 0);
          }
        }
      } finally {
        context.theme.background = background;
      }

      // Older hosts have no panel API and still navigate via the native slot.
      const oldSlots = {};
      const oldCalls = [];
      const oldContext = {
        ...context,
        ui: {
          slot(config) {
            oldSlots[config.append] = config;
            return () => oldCalls.push("dispose");
          },
          router: {
            navigate(target) {
              oldCalls.push(target);
            },
          },
        },
      };
      const oldCleanup = plugin.setup(oldContext);
      assert.deepEqual(Object.keys(oldSlots), ["sidebar.content"]);
      mock.setInitialState(ready([row]));
      oldSlots["sidebar.content"].render({ sessionID: "root" });
      const oldFor = mock.elements
        .filter((element) => element.type === mock.For)
        .at(-1);
      mock
        .runRow(oldFor.props.children, oldFor.props.each[0])
        .box.props.onMouseDown({ button: 0 });
      oldCleanup();
      assert.deepEqual(oldCalls, [
        { type: "session", sessionID: row.id },
        "dispose",
      ]);
      mock.disposeRoot();
      assert.equal(subscriptions, 0);

      // Slot remounts publish fresh objects, but setup-scoped caches retain their identity and colors.
      const siblings = [
        { id: row.id, agent: row.agent, title: row.title },
        { id: "agent-2", agent: "reviewer", title: "Review" },
        { id: "agent-3", agent: "", title: "Test" },
      ];
      mock.setInitialState(ready(siblings));
      props.sessionID = "root";
      route = { type: "session", sessionID: "root" };
      slot.render(props);
      const firstFor = mock.elements
        .filter((element) => element.type === mock.For)
        .at(-1);
      const firstRows = firstFor.props.each;
      assert.equal(firstRows[0], row);
      const draw = firstFor.props.children;
      const firstBoxes = firstRows.map((item) => mock.runRow(draw, item).box);
      const firstColors = firstBoxes.map((box) => box.props.borderColor);
      assert.ok(firstColors.every((color) => /^#[0-9a-f]{6}$/.test(color)));
      assert.equal(new Set(firstColors).size, firstColors.length);
      firstBoxes.forEach((box, i) =>
        assertLine(box, "⠋", ["worker: Build", "reviewer: Review", "Test"][i]),
      );
      assert.equal(firstColors[0], oldBox.props.borderColor);
      assert.equal(
        mock.runRow(draw, firstRows[0]).box.props.borderColor,
        firstColors[0],
      );

      const fresh = siblings.map((item) => ({ ...item }));
      const extra = { id: "agent-4", agent: "worker", title: "Extra" };
      mock.setInitialState(ready([...fresh, extra]));
      const secondScopeEffect = mock.effects.length;
      slot.render(props);
      const secondFor = mock.elements
        .filter((element) => element.type === mock.For)
        .at(-1);
      const secondRows = secondFor.props.each;
      for (let i = 0; i < firstRows.length; i++)
        assert.equal(secondRows[i], firstRows[i]);
      const drawAgain = secondFor.props.children;
      const secondBoxes = secondRows.map(
        (item) => mock.runRow(drawAgain, item).box,
      );
      assert.deepEqual(
        secondBoxes.slice(0, 3).map((box) => box.props.borderColor),
        firstColors,
      );
      assert.ok(!firstColors.includes(secondBoxes[3].props.borderColor));

      const hovered = mock.runRow(drawAgain, secondRows[0]);
      hovered.box.props.onMouseOver();
      let highlighted = mock.runRow(drawAgain, secondRows[0]).box;
      assert.equal(highlighted.props.borderStyle, "heavy");
      assertLine(highlighted, "⠋", "worker: Build", true);
      secondBoxes[1].props.onMouseOut();
      assert.equal(
        mock.runRow(drawAgain, secondRows[0]).box.props.borderStyle,
        "heavy",
      );
      hovered.box.props.onMouseOut();
      const plain = mock.runRow(drawAgain, secondRows[0]).box;
      assert.equal(plain.props.borderStyle, "single");
      assertLine(plain, "⠋", "worker: Build");
      hovered.box.props.onMouseOver();
      hovered.cleanups.forEach((cleanup) => cleanup());
      assert.equal(
        mock.runRow(drawAgain, secondRows[0]).box.props.borderStyle,
        "single",
      );

      props.sessionID = secondRows[1].id;
      assert.deepEqual(
        secondRows.map(
          (item) => mock.runRow(drawAgain, item).box.props.borderStyle,
        ),
        ["single", "heavy", "single", "single"],
      );
      assertLine(
        mock.runRow(drawAgain, secondRows[1]).box,
        "⠋",
        "reviewer: Review",
        true,
      );
      props.sessionID = secondRows[2].id;
      route = { type: "session", sessionID: props.sessionID };
      mock.runEffect(secondScopeEffect);
      assert.deepEqual(
        secondRows.map(
          (item) => mock.runRow(drawAgain, item).box.props.borderStyle,
        ),
        ["single", "single", "heavy", "single"],
      );
      const changing = mock.runRow(drawAgain, secondRows[0]);
      changing.box.props.onMouseOver();
      assert.deepEqual(
        secondRows.map(
          (item) => mock.runRow(drawAgain, item).box.props.borderStyle,
        ),
        ["heavy", "single", "heavy", "single"],
      );

      route = { type: "session", sessionID: props.sessionID };
      mock.runEffect(secondScopeEffect);
      const changed = [
        { ...secondRows[0], agent: "reviewer", title: "Updated" },
        ...secondRows.slice(1),
      ];
      const currentTracker = mock.trackers.at(-1);
      currentTracker.publish(ready(changed));
      const updatedBox = mock.runRow(drawAgain, secondRows[0]).box;
      assert.equal(updatedBox.props.borderStyle, "heavy");
      assertLine(updatedBox, "⠋", "reviewer: Updated", true);

      // The mock has no For reconciliation; explicitly run the removed row's cleanup.
      currentTracker.publish(ready(changed.slice(1)));
      changing.cleanups.forEach((cleanup) => cleanup());
      currentTracker.publish(ready(changed));
      const restoredBox = mock.runRow(drawAgain, secondRows[0]).box;
      assert.equal(restoredBox.props.borderStyle, "single");
      assertLine(restoredBox, "⠋", "reviewer: Updated");

      mock.setInitialState(ready(changed));
      slot.render(props);
      const changedRows = mock.elements
        .filter((element) => element.type === mock.For)
        .at(-1).props.each;
      assert.equal(changedRows[0], secondRows[0]);
      assert.equal(changedRows[1], secondRows[1]);

      Math.random = () => 0.86;
      plugin.setup(context);
      mock.setInitialState(ready(siblings.map((item) => ({ ...item }))));
      route = { type: "session", sessionID: "root" };
      slot.render({ sessionID: "root" });
      const otherFor = mock.elements
        .filter((element) => element.type === mock.For)
        .at(-1);
      const otherColors = otherFor.props.each.map(
        (item) =>
          mock.runRow(otherFor.props.children, item).box.props.borderColor,
      );
      assert.notDeepEqual(otherColors, firstColors);

      // Separate visits can cache the same color. The returning ID must yield to the visible ID
      // even when it comes first in display order.
      plugin.setup(context);
      mock.setInitialState(ready([row]));
      route = { type: "session", sessionID: props.sessionID };
      slot.render(props);
      const collisionFor = mock.elements
        .filter((element) => element.type === mock.For)
        .at(-1);
      const collisionTracker = mock.trackers.at(-1);
      const drawCollision = (item) =>
        mock.runRow(collisionFor.props.children, item).box.props.borderColor;
      const collisionColor = drawCollision(row);
      collisionTracker.publish(ready([extra]));
      assert.equal(drawCollision(extra), collisionColor);
      const absentBox = mock.runRow(collisionFor.props.children, row).box;
      assert.equal(absentBox.props.borderColor, context.theme.text.muted);
      assertLine(absentBox, "⠋", "worker: Build");
      collisionTracker.publish(ready([row, extra]));
      assert.equal(drawCollision(extra), collisionColor);
      assert.notEqual(drawCollision(row), collisionColor);
      assertLine(
        mock.runRow(collisionFor.props.children, row).box,
        "⠋",
        "worker: Build",
      );
      assertLine(
        mock.runRow(collisionFor.props.children, extra).box,
        "⠋",
        "worker: Extra",
      );

      const assertPastel = (color) => {
        assert.match(color, /^#[0-9a-f]{6}$/);
        for (let i = 1; i < 7; i += 2) {
          const channel = Number.parseInt(color.slice(i, i + 2), 16);
          assert.ok(
            channel >= 160 && channel <= 224,
            `non-pastel color ${color}`,
          );
        }
      };
      // Isolate normal HSL output at 30-degree intervals, including all primary hues.
      const expectedHues = [
        "#dca3a3",
        "#dcbfa3",
        "#dcdca3",
        "#bfdca3",
        "#a3dca3",
        "#a3dcbf",
        "#a3dcdc",
        "#a3bfdc",
        "#a3a3dc",
        "#bfa3dc",
        "#dca3dc",
        "#dca3bf",
      ];
      for (let i = 0; i < expectedHues.length; i++) {
        Math.random = () => i / expectedHues.length;
        plugin.setup(context);
        mock.setInitialState(ready([row]));
        slot.render(props);
        const hueFor = mock.elements
          .filter((element) => element.type === mock.For)
          .at(-1);
        const color = mock.runRow(hueFor.props.children, row).box.props
          .borderColor;
        assert.equal(color, expectedHues[i]);
        assertPastel(color);
      }
      Math.random = () => 0.13;
      plugin.setup(context);
      const crowded = Array.from({ length: 853 }, (_, i) => ({
        ...row,
        id: `crowded-${i}`,
      }));
      mock.setInitialState(ready(crowded));
      slot.render(props);
      const crowdedFor = mock.elements
        .filter((element) => element.type === mock.For)
        .at(-1);
      const readColors = (element, items = element.props.each) =>
        new Map(
          items.map((item) => [
            item.id,
            mock.runRow(element.props.children, item).box.props.borderColor,
          ]),
        );
      const crowdedColors = readColors(crowdedFor);
      [...crowdedColors.values()].forEach(assertPastel);
      assert.equal(new Set(crowdedColors.values()).size, crowded.length);
      assert.deepEqual(readColors(crowdedFor), crowdedColors);
      const reversed = crowded.map((item) => ({ ...item })).reverse();
      mock.trackers.at(-1).publish(ready(reversed));
      assert.deepEqual(readColors(crowdedFor, reversed), crowdedColors);
      mock.setInitialState(ready(reversed));
      slot.render(props);
      const reversedFor = mock.elements
        .filter((element) => element.type === mock.For)
        .at(-1);
      assert.deepEqual(readColors(reversedFor), crowdedColors);
      assert.equal(reversedFor.props.each[0], crowded.at(-1));
      assert.equal(reversedFor.props.each.at(-1), crowded[0]);

      // Exercise the real panel slot with the same crowded setup-scoped cache.
      route = { type: "session", sessionID: crowded[0].id };
      const crowdedPanel = slots["session.panel"].render({
        name: "subagent-sidebar.running",
        sessionID: crowded[0].id,
      });
      crowdedPanel.props.children(crowdedPanel.props.when);
      const crowdedPanelFor = mock.elements
        .filter((element) => element.type === mock.For)
        .at(-1);
      assert.deepEqual(readColors(crowdedPanelFor), crowdedColors);
      route = { type: "session", sessionID: props.sessionID };

      // Fixed seeds produce distinct fallback starts in the pastel cube.
      const seededFallback = (seed) => {
        Math.random = () => seed;
        plugin.setup(context);
        mock.setInitialState(ready(crowded));
        slot.render(props);
        const seededFor = mock.elements
          .filter((element) => element.type === mock.For)
          .at(-1);
        const colors = readColors(seededFor);
        const index = Math.floor(seed * 65 ** 3);
        const channels = [
          160 + Math.floor(index / 65 ** 2),
          160 + (Math.floor(index / 65) % 65),
          160 + (index % 65),
        ];
        const expected = `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
        assert.ok(
          [...colors.values()].includes(expected),
          `missing fallback ${expected}`,
        );
        [...colors.values()].forEach(assertPastel);
        assert.equal(new Set(colors.values()).size, crowded.length);
        assert.deepEqual(readColors(seededFor), colors);
        return expected;
      };
      assert.notEqual(seededFallback(0.125), seededFallback(0.875));

      mock.disposeRoot();
      assert.ok(mock.trackers.every((item) => item.disposals === 1));
      assert.equal(subscriptions, 0);

      // Capture terminal evidence before the tracker's synchronous loading publication.
      mock.setExecutionEvents(true);
      let now = 100;
      const nowMock = t.mock.method(performance, "now", () => now);
      const listeners = new Map();
      const eventContext = {
        ...context,
        data: {
          on(type, callback) {
            listeners.set(type, callback);
            return () => listeners.delete(type);
          },
        },
        ui: {
          ...context.ui,
          router: {
            current: () => ({ type: "session", sessionID: "root" }),
            navigate: context.ui.router.navigate,
          },
        },
      };
      const eventSlots = {};
      eventContext.ui.slot = (config) => {
        eventSlots[config.append] = config;
        return () => {};
      };
      const teardownEvents = plugin.setup(eventContext);
      const a = { id: "a", agent: "worker", title: "Alpha" };
      const b = { id: "b", agent: "worker", title: "Beta" };
      const c = { id: "c", agent: "worker", title: "Gamma" };
      const eventProps = { sessionID: "root" };
      mock.setInitialState(ready([a, b, c]));
      const eventScopeEffect = mock.effects.length;
      const eventRoot = eventSlots["sidebar.content"].render(eventProps);
      eventRoot.props.onSizeChange.call({ width: 42 });
      const eventTracker = mock.trackers.at(-1);
      const eventFor = mock.elements
        .filter((element) => element.type === mock.For)
        .at(-1);
      const drawEvent = (item) =>
        mock.runRow(eventFor.props.children, item).box;
      for (const item of [a, b, c])
        drawEvent(item).props.onSizeChange.call({ height: 3 });
      await Promise.resolve();
      const colorA = drawEvent(a).props.borderColor;
      const send = (type, id, seq) =>
        listeners.get(type)({
          type,
          data: { sessionID: id },
          ...(seq === undefined ? {} : { durable: { seq } }),
        });
      const success = "session.execution.succeeded",
        failed = "session.execution.failed",
        interrupted = "session.execution.interrupted",
        started = "session.execution.started";
      send(success, "a", 10);
      assert.equal(eventFor.props.each.length, 0, "loading hides old rows");
      send(success, "a", 10); // A duplicate must not discard the burst or create a second ghost.
      send(failed, "b", 11);
      send(failed, "b", 11);
      eventTracker.publish(ready([c]));
      assert.deepEqual(
        eventFor.props.each.map((item) => item.id),
        ["a", "b", "c"],
      );
      const ghostA = drawEvent(eventFor.props.each[0]);
      assert.equal(ghostA.props.overflow, "hidden");
      assert.equal(ghostA.props.children.props.borderColor, colorA);
      assert.equal(
        ghostA.props.children.props.children.props.children,
        "worker: Alpha",
      );
      assert.equal(ghostA.props.children.props.onMouseDown, undefined);
      assert.equal(ghostA.props.children.props.left, 0);
      assert.equal(intervals.size, 1);
      const animationTick = [...intervals.values()][0].callback;
      now += 80;
      animationTick();
      assert.ok(
        drawEvent(eventFor.props.each[0]).props.children.props.left > 0,
      );
      now += 80;
      animationTick();
      assert.ok(
        drawEvent(eventFor.props.each[0]).props.children.props.left >= 21,
      );
      now += 200;
      animationTick();
      assert.deepEqual(
        eventFor.props.each.map((item) => item.id),
        ["c"],
      );
      assert.equal(intervals.size, 0);
      eventTracker.publish(ready([a, b, c]));
      send(interrupted, "a", 9); // Older sequence does not generate evidence.
      eventTracker.publish(ready([b, c]));
      assert.deepEqual(
        eventFor.props.each.map((item) => item.id),
        ["b", "c"],
      );
      eventTracker.publish(ready([a, b, c]));
      send(interrupted, "a", 12);
      send(started, "a", 13);
      eventTracker.publish(ready([b, c]));
      assert.deepEqual(
        eventFor.props.each.map((item) => item.id),
        ["b", "c"],
      );
      eventTracker.publish(ready([a, b, c]));
      send(interrupted, "a", 14);
      eventTracker.publish(ready([a, b, c]));
      assert.equal(intervals.size, 0, "still-active candidate is suppressed");
      send(interrupted, "a", 15);
      now += 3001;
      eventTracker.publish(ready([b, c]));
      assert.equal(intervals.size, 0, "confirmation expires");
      eventTracker.publish(ready([a, b, c]));
      send(interrupted, "a", 16);
      eventTracker.publish({ kind: "ready", rows: [b], incomplete: true });
      eventTracker.publish(ready([b, c]));
      assert.equal(intervals.size, 0);
      eventTracker.publish(ready([a, b, c]));
      send(interrupted, "a", 17);
      eventTracker.publish({ kind: "unavailable", rows: [] });
      eventTracker.publish(ready([b, c]));
      assert.equal(intervals.size, 0);
      eventTracker.publish(ready([a, b, c]));
      send(interrupted, "a", 18);
      send("session.renamed", "b");
      eventTracker.publish(ready([b, c]));
      assert.equal(intervals.size, 0);
      eventTracker.publish(ready([a, b, c]));
      listeners.get(success)({ type: success, data: {} });
      send(success, "unknown", 1);
      send(success, "a", 18);
      eventTracker.publish(ready([b, c]));
      assert.equal(intervals.size, 0);
      eventTracker.publish(ready([a, b, c]));
      send(success, "a", 19);
      eventProps.sessionID = "other";
      eventTracker.publish(ready([b, c]));
      assert.equal(intervals.size, 0);
      assert.deepEqual(
        eventFor.props.each,
        [],
        "old publication is not displayed on the new selection",
      );
      eventProps.sessionID = "root";
      eventTracker.publish(ready([a, b, c]));
      assert.deepEqual(
        eventFor.props.each,
        [],
        "the old scope remains blocked until reconciliation restarts",
      );
      mock.runEffect(eventScopeEffect);
      eventTracker.publish(ready([a, b, c]));
      eventRoot.props.onSizeChange.call({ width: 42 });
      for (const item of [a, b, c])
        drawEvent(item).props.onSizeChange.call({ height: 3 });
      await Promise.resolve();
      send(success, "a", 20);
      eventTracker.publish(ready([b, c]));
      const queued = [...intervals.values()][0].callback;
      mock.disposeRoot();
      queued();
      assert.equal(intervals.size, 0);
      assert.equal(listeners.size, 0);
      teardownEvents();
      nowMock.mock.restore();
      mock.setExecutionEvents(false);

      // Each case uses a fresh list and explicitly drives the mock scheduler.
      mock.setExecutionEvents(true);
      let evidenceNow = 10_000;
      const evidenceClock = t.mock.method(
        performance,
        "now",
        () => evidenceNow,
      );
      const cases = async (name, body, { synchronous = false } = {}) => {
        await t.test(name, async () => {
          const callbacks = new Map();
          const caseSlots = {};
          let currentRoute = { type: "session", sessionID: "root" };
          const caseProps = { sessionID: "root" };
          const navigation = [];
          const firstEffect = mock.effects.length;
          const caseContext = {
            ...context,
            data: {
              on(type, callback) {
                callbacks.set(type, callback);
                if (synchronous)
                  callback({
                    type,
                    data: { sessionID: "a" },
                    durable: { seq: 1 },
                  });
                return () => callbacks.delete(type);
              },
            },
            ui: {
              ...context.ui,
              slot(config) {
                caseSlots[config.append] = config;
                return () => {};
              },
              router: {
                current: () => currentRoute,
                navigate(target) {
                  navigation.push(target);
                },
              },
            },
          };
          const teardown = plugin.setup(caseContext);
          const a = { id: "a", agent: "worker", title: "Alpha" };
          const b = { id: "b", agent: "worker", title: "Beta" };
          const c = { id: "c", agent: "worker", title: "Gamma" };
          mock.setInitialState(ready([a, b, c]));
          const rootBox = caseSlots["sidebar.content"].render(caseProps);
          rootBox.props.onSizeChange.call({ width: 42 });
          const tracker = mock.trackers.at(-1);
          const list = mock.elements
            .filter((element) => element.type === mock.For)
            .at(-1);
          const emptyLabel = mock.elements
            .filter((element) => element.type === mock.Show)
            .filter(
              (element) =>
                element.props.children?.props?.children ===
                "No running subagents",
            )
            .at(-1);
          assert.ok(emptyLabel, "empty-label Show is present");
          for (const item of [a, b, c])
            mock
              .runRow(list.props.children, item)
              .box.props.onSizeChange.call({ height: 3 });
          await Promise.resolve();
          const ids = () => list.props.each.map((item) => item.id);
          const draw = (id) =>
            mock.runRow(
              list.props.children,
              list.props.each.find((item) => item.id === id),
            ).box;
          const send = (type, id, seq) =>
            callbacks.get(type)({
              type,
              data: { sessionID: id },
              ...(seq === undefined ? {} : { durable: { seq } }),
            });
          const succeeded = "session.execution.succeeded";
          const failed = "session.execution.failed";
          const interrupted = "session.execution.interrupted";
          const started = "session.execution.started";
          const advance = (ms) => {
            evidenceNow += ms;
            for (const interval of [...intervals.values()]) interval.callback();
          };
          try {
            await body({
              a,
              b,
              c,
              tracker,
              list,
              ids,
              draw,
              send,
              succeeded,
              failed,
              interrupted,
              started,
              advance,
              callbacks,
              firstEffect,
              caseProps,
              rootBox,
              caseContext,
              teardown,
              navigation,
              setRoute: (route) => {
                currentRoute = route;
              },
            });
          } finally {
            teardown();
            mock.disposeRoot();
            assert.equal(intervals.size, 0, "all timers cleaned up");
            assert.equal(callbacks.size, 0, "all subscriptions cleaned up");
          }
        });
      };

      await cases(
        "synchronous subscription and exactly-once callback despite malformed or throwing events",
        ({ tracker, callbacks, succeeded, send }) => {
          assert.equal(
            tracker.callbackCalls.length,
            8,
            "synchronous callbacks reach the tracker during construction",
          );
          const callback = callbacks.get(succeeded);
          const before = tracker.callbackCalls.length;
          callback(null);
          callback({ type: "wrong", data: { sessionID: "a" } });
          callback({
            get type() {
              throw new Error("host event getter");
            },
          });
          send(succeeded, "a", 2);
          assert.equal(tracker.callbackCalls.length, before + 4);
        },
        { synchronous: true },
      );

      await t.test(
        "synchronous subscription may dispose setup while tracker is being constructed",
        () => {
          const callbacks = new Map(),
            reentrantSlots = {};
          let teardown,
            first = true;
          const reentrantContext = {
            ...context,
            data: {
              on(type, callback) {
                callbacks.set(type, callback);
                if (first) {
                  first = false;
                  callback({ type, data: { sessionID: "a" } });
                  teardown();
                }
                return () => callbacks.delete(type);
              },
            },
            ui: {
              ...context.ui,
              slot(config) {
                reentrantSlots[config.append] = config;
                return () => {};
              },
              router: {
                current: () => ({ type: "session", sessionID: "root" }),
                navigate() {
                  assert.fail("disposed list navigated");
                },
              },
            },
          };
          teardown = plugin.setup(reentrantContext);
          mock.setInitialState(
            ready([{ id: "a", agent: "worker", title: "A" }]),
          );
          const firstEffect = mock.effects.length;
          reentrantSlots["sidebar.content"].render({ sessionID: "root" });
          const tracker = mock.trackers.at(-1);
          assert.equal(tracker.disposals, 1);
          assert.equal(
            callbacks.size,
            0,
            "all subscriptions registered during construction are released",
          );
          mock.runEffect(firstEffect);
          mock.runEffect(firstEffect + 1);
          assert.equal(intervals.size, 0);
          mock.disposeRoot();
          assert.equal(tracker.disposals, 1);
        },
      );

      for (const invalidation of ["malformed", "unrelated terminal"]) {
        await cases(
          `a ${invalidation} event invalidates pending and baseline evidence`,
          ({ a, b, c, tracker, ids, send, succeeded, failed, callbacks }) => {
            send(succeeded, a.id, 1);
            if (invalidation === "malformed")
              callbacks.get(succeeded)({ type: succeeded, data: {} });
            else send(succeeded, "unrelated", 1);
            send(failed, b.id, 2); // Must not revive the invalidated baseline either.
            tracker.publish(ready([c]));
            assert.deepEqual(ids(), [c.id]);
            assert.equal(intervals.size, 0);
            assert.equal(tracker.callbackCalls.length, 3);
          },
        );
      }

      for (const change of ["selection", "route"]) {
        await cases(
          `old publication and saved click are rejected before the ${change} effect`,
          ({
            a,
            b,
            c,
            tracker,
            ids,
            draw,
            send,
            succeeded,
            setRoute,
            caseProps,
            firstEffect,
            rootBox,
            navigation,
          }) => {
            mock.runEffect(firstEffect);
            const click = draw(a.id).props.onMouseDown;
            if (change === "selection") caseProps.sessionID = "new-session";
            else setRoute({ type: "session", sessionID: "new-route" });
            assert.deepEqual(
              ids(),
              [],
              "ready display is synchronously scoped",
            );
            click({ button: 0 });
            tracker.publish(ready([a, b]));
            assert.deepEqual(
              ids(),
              [],
              "the old tracker result cannot adopt the new scope",
            );
            click({ button: 0 });
            assert.deepEqual(navigation, []);
            mock.runEffect(firstEffect);
            assert.deepEqual(
              ids(),
              [],
              "the scope effect does not relabel a rejected snapshot",
            );
            assert.equal(
              tracker.sessions.at(-1),
              "root",
              "mismatch defers selection",
            );
            if (change === "selection")
              setRoute({ type: "session", sessionID: "new-session" });
            else caseProps.sessionID = "new-route";
            mock.runEffect(firstEffect);
            assert.equal(
              tracker.sessions.at(-1),
              change === "selection" ? "new-session" : "new-route",
            );
            rootBox.props.onSizeChange.call({ width: 42 });
            send(succeeded, a.id, 1);
            tracker.publish(ready([c]));
            assert.deepEqual(
              ids(),
              [c.id],
              "a fresh ready snapshot renders without ghosts from the old scope",
            );
            assert.equal(intervals.size, 0);
            draw(c.id).props.onMouseDown({ button: 0 });
            assert.deepEqual(navigation, [
              { type: "session", sessionID: c.id },
            ]);
          },
        );
      }

      await cases(
        "a different row start invalidates pending completion evidence",
        ({ a, b, c, tracker, ids, send, succeeded, started }) => {
          send(succeeded, a.id, 1);
          send(started, b.id, 1);
          tracker.publish(ready([b, c]));
          assert.deepEqual(
            ids(),
            [b.id, c.id],
            "A cannot be confirmed after B invalidates the snapshot",
          );
          assert.equal(intervals.size, 0);
          tracker.publish(ready([a, b, c]));
          send(succeeded, a.id, 2);
          send(started, b.id, 1); // Even a duplicate start is forwarded and invalidates the tracker snapshot.
          tracker.publish(ready([b, c]));
          assert.deepEqual(ids(), [b.id, c.id]);
          tracker.publish(ready([a, b, c]));
          send(succeeded, a.id, 3);
          send(started, a.id, 4);
          tracker.publish(ready([b, c]));
          assert.deepEqual(
            ids(),
            [b.id, c.id],
            "same-ID restart also cancels pending evidence",
          );
          tracker.publish(ready([a, b, c]));
          tracker.publish(ready([b, c]));
          assert.deepEqual(
            ids(),
            [b.id, c.id],
            "disappearance alone never animates",
          );
        },
      );

      await cases(
        "removed row callbacks cannot mutate a new owner",
        async ({
          a,
          b,
          c,
          tracker,
          list,
          ids,
          send,
          succeeded,
          navigation,
        }) => {
          const old = mock.runRow(list.props.children, a);
          old.box.props.onMouseOver();
          assert.equal(
            mock.runRow(list.props.children, a).box.props.borderStyle,
            "heavy",
          );
          tracker.publish(ready([b, c]));
          old.cleanups.forEach((cleanup) => cleanup());
          const saved = old.box.props;
          const attemptOld = () => {
            saved.onMouseOver();
            saved.onMouseOut();
            saved.onSizeChange.call({ height: 9 });
            saved.onMouseDown({ button: 0 });
          };
          attemptOld();
          assert.deepEqual(navigation, []);
          tracker.publish(ready([a, b, c]));
          const current = mock.runRow(list.props.children, a).box;
          assert.equal(
            current.props.borderStyle,
            "single",
            "old hover did not leak into remount",
          );
          current.props.onMouseOver();
          assert.equal(
            mock.runRow(list.props.children, a).box.props.borderStyle,
            "heavy",
          );
          attemptOld();
          assert.equal(
            mock.runRow(list.props.children, a).box.props.borderStyle,
            "heavy",
            "old out cannot remove current hover",
          );
          current.props.onMouseOut();
          assert.equal(
            mock.runRow(list.props.children, a).box.props.borderStyle,
            "single",
          );
          current.props.onSizeChange.call({ height: 3 });
          current.props.onMouseDown({ button: 1 });
          current.props.onMouseDown({ button: 2 });
          current.props.onMouseDown({ button: 0 });
          assert.deepEqual(navigation, [{ type: "session", sessionID: a.id }]);
          send(succeeded, a.id, 1);
          attemptOld();
          tracker.publish(ready([b, c]));
          await Promise.resolve();
          assert.deepEqual(
            ids(),
            [a.id, b.id, c.id],
            "old measurement must not invalidate pending geometry",
          );
          const ghost = mock.runRow(
            list.props.children,
            list.props.each[0],
          ).box;
          assert.equal(
            ghost.props.height,
            3,
            "new owner's measurement controls ghost height",
          );
          assert.equal(intervals.size, 1);
        },
      );

      await cases(
        "the first pending event fixes the confirmation deadline",
        ({ a, b, c, tracker, ids, send, succeeded, failed, advance }) => {
          send(succeeded, a.id, 1);
          advance(2900);
          send(failed, b.id, 1);
          advance(101);
          tracker.publish(ready([c]));
          assert.deepEqual(
            ids(),
            [c.id],
            "a later event must not extend the three-second window",
          );
          assert.equal(intervals.size, 0);
        },
      );

      await cases(
        "sequence cache is bounded and retains recent IDs",
        ({ a, b, c, tracker, ids, send, succeeded }) => {
          send(succeeded, a.id, 10);
          tracker.publish(ready([a, b, c]));
          for (let i = 0; i < 256; i++) send(succeeded, `unmatched-${i}`, 100);
          tracker.publish(ready([a, b, c]));
          send(succeeded, a.id, 9); // The oldest of 257 IDs has been evicted.
          tracker.publish(ready([b, c]));
          assert.deepEqual(ids(), [a.id, b.id, c.id]);
          assert.equal(intervals.size, 1);
        },
      );

      await cases(
        "a restart cancels only its own confirmed ghost",
        ({ a, b, c, tracker, ids, send, succeeded, failed, started }) => {
          send(succeeded, a.id, 1);
          send(failed, b.id, 1);
          tracker.publish(ready([c]));
          send(started, a.id, 2);
          tracker.publish(ready([a, c]));
          assert.deepEqual(ids(), [a.id, b.id, c.id]);
          assert.equal(
            intervals.size,
            1,
            "unrelated ghost keeps its animation timer",
          );
          assert.equal(ids().filter((id) => id === a.id).length, 1);
        },
      );

      await cases(
        "route changes cancel a confirmed ghost and queued animation tick",
        ({ a, b, c, tracker, ids, send, succeeded, setRoute }) => {
          send(succeeded, a.id, 1);
          tracker.publish(ready([b, c]));
          const tick = [...intervals.values()][0].callback;
          setRoute({ type: "session", sessionID: "different" });
          tick();
          assert.equal(intervals.size, 0);
          assert.deepEqual(ids(), [], "old rows disappear with the ghost");
          tick();
          assert.deepEqual(ids(), []);
        },
      );

      await cases(
        "plugin teardown disposes a mounted list and all queued work exactly once",
        async ({
          a,
          b,
          c,
          tracker,
          list,
          ids,
          send,
          succeeded,
          teardown,
          firstEffect,
          callbacks,
          rootBox,
          draw,
          navigation,
        }) => {
          send(succeeded, a.id, 1);
          tracker.publish(ready([b, c]));
          mock.runEffect(firstEffect + 1);
          assert.equal(
            intervals.size,
            2,
            "ghost and live spinner are both scheduled",
          );
          const queued = [...intervals.values()].map((timer) => timer.callback);
          const oldRow = draw(b.id),
            event = callbacks.get(succeeded);
          rootBox.props.onSizeChange.call({ width: 25 }); // Queue a geometry check.
          const forwarded = tracker.callbackCalls.length,
            clears = cleared.length;
          teardown();
          assert.equal(intervals.size, 0);
          assert.equal(tracker.disposals, 1);
          assert.equal(callbacks.size, 0);
          assert.equal(cleared.length, clears + 2);
          for (const tick of queued) tick();
          event({ type: succeeded, data: { sessionID: b.id } });
          tracker.publish(ready([a, b, c]));
          oldRow.props.onMouseOver();
          oldRow.props.onMouseOut();
          oldRow.props.onSizeChange.call({ height: 99 });
          oldRow.props.onMouseDown({ button: 0 });
          rootBox.props.onSizeChange.call({ width: 42 });
          await Promise.resolve();
          assert.deepEqual(ids(), []);
          assert.deepEqual(navigation, []);
          assert.equal(tracker.callbackCalls.length, forwarded);
          assert.equal(intervals.size, 0);
          mock.runEffect(firstEffect + 1);
          mock.disposeRoot();
          assert.equal(
            tracker.disposals,
            1,
            "later owner cleanup does not dispose tracker twice",
          );
          assert.equal(
            cleared.length,
            clears + 2,
            "later owner cleanup does not clear an unknown interval",
          );
        },
      );

      await cases(
        "confirmed ghosts survive a later unrelated terminal burst",
        ({ a, b, c, tracker, ids, send, succeeded, failed }) => {
          send(succeeded, a.id, 1);
          tracker.publish(ready([b, c]));
          send(failed, b.id, 1);
          assert.deepEqual(ids(), [a.id], "tracker loading hides active rows");
          tracker.publish(ready([c]));
          assert.deepEqual(ids(), [a.id, b.id, c.id]);
          assert.equal(intervals.size, 1);
        },
      );

      await cases(
        "finishing label and color stay frozen after source mutation",
        ({ a, b, c, tracker, draw, send, succeeded }) => {
          const color = draw(a.id).props.borderColor;
          send(succeeded, a.id, 1);
          a.agent = "changed";
          a.title = "changed";
          tracker.publish(ready([b, c]));
          const ghost = draw(a.id).props.children;
          assert.equal(ghost.props.borderColor, color);
          assert.equal(ghost.props.children.props.children, "worker: Alpha");
        },
      );

      await cases(
        "new rows append during animation, then tracker order resumes",
        ({ a, b, c, tracker, ids, send, succeeded, advance }) => {
          const d = { id: "d", agent: "worker", title: "Delta" };
          send(succeeded, b.id, 1);
          tracker.publish(ready([c, d, a]));
          assert.deepEqual(ids(), [a.id, b.id, c.id, d.id]);
          advance(321);
          assert.deepEqual(ids(), [c.id, d.id, a.id]);
          assert.equal(intervals.size, 0);
        },
      );

      await cases(
        "completion ghosts suppress the empty label until the final frame",
        ({ a, tracker, list, ids, draw, send, succeeded, advance }) => {
          tracker.publish(ready([a]));
          draw(a.id).props.onSizeChange.call({ height: 3 });
          send(succeeded, a.id, 1);
          tracker.publish(ready([]));
          assert.deepEqual(ids(), [a.id]);
          const ghost = mock.runRow(
            list.props.children,
            list.props.each[0],
          ).box;
          assert.equal(
            ghost.props.children.props.children.props.children,
            "worker: Alpha",
          );
          const emptyLabel = mock.elements
            .filter((element) => element.type === mock.Show)
            .filter(
              (element) =>
                element.props.children?.props?.children ===
                "No running subagents",
            )
            .at(-1);
          assert.equal(
            emptyLabel.props.when,
            false,
            "visible ghost suppresses empty label",
          );
          advance(321);
          assert.deepEqual(ids(), []);
          assert.equal(
            emptyLabel.props.when,
            true,
            "empty label appears after ghost expires",
          );
          tracker.publish(ready([]));
          assert.equal(
            emptyLabel.props.when,
            true,
            "complete empty snapshot without ghost shows label",
          );
          tracker.publish({ kind: "ready", rows: [], incomplete: true });
          assert.equal(
            emptyLabel.props.when,
            false,
            "incomplete empty snapshot does not show complete-empty label",
          );
        },
      );

      await cases(
        "ghosts neither run the spinner nor count as running rows",
        ({
          a,
          b,
          c,
          tracker,
          ids,
          draw,
          send,
          succeeded,
          failed,
          interrupted,
          firstEffect,
        }) => {
          send(succeeded, a.id, 1);
          send(failed, b.id, 1);
          send(interrupted, c.id, 1);
          tracker.publish(ready([]));
          assert.deepEqual(ids(), [a.id, b.id, c.id]);
          mock.runEffect(firstEffect + 1);
          assert.equal(
            intervals.size,
            1,
            "only the ghost animation timer runs",
          );
          for (const id of ids()) {
            const ghost = draw(id).props.children;
            assert.equal(ghost.props.onMouseDown, undefined);
            assert.equal(ghost.props.onMouseOver, undefined);
            assert.equal(typeof ghost.props.children.props.children, "string");
          }
        },
      );
      await cases(
        "missing and non-opaque surfaces suppress ghosts",
        ({ a, b, c, tracker, ids, send, succeeded, caseContext }) => {
          const raised = caseContext.theme.background.raised;
          const savedBase = raised.base;
          try {
            for (const token of [
              undefined,
              { a: 0 },
              { a: 0.5 },
              {},
              "#000000",
            ]) {
              raised.base = token;
              tracker.publish(ready([a, b, c]));
              send(succeeded, a.id);
              tracker.publish(ready([b, c]));
              assert.deepEqual(ids(), [b.id, c.id]);
              assert.equal(intervals.size, 0);
            }
          } finally {
            raised.base = savedBase;
          }
        },
      );

      await cases(
        "surface replacement or in-place alpha mutation cancels a ghost",
        ({ a, b, c, tracker, ids, send, succeeded, advance, caseContext }) => {
          const raised = caseContext.theme.background.raised;
          const savedBase = raised.base;
          try {
            send(succeeded, a.id);
            tracker.publish(ready([b, c]));
            raised.base = {
              a: 1,
              toInts() {
                return [30, 30, 30, this.a * 255];
              },
            };
            advance(80);
            assert.deepEqual(ids(), [b.id, c.id]);
            assert.equal(intervals.size, 0);
            tracker.publish(ready([a, b, c]));
            send(succeeded, a.id);
            tracker.publish(ready([b, c]));
            raised.base.a = 0.5;
            advance(80);
            assert.deepEqual(ids(), [b.id, c.id]);
            assert.equal(intervals.size, 0);
          } finally {
            raised.base = savedBase;
          }
        },
      );

      await cases(
        "resize cancels pending and confirmed geometry",
        async ({ a, b, c, tracker, ids, send, succeeded, rootBox }) => {
          send(succeeded, a.id);
          rootBox.props.onSizeChange.call({ width: 25 });
          await Promise.resolve();
          tracker.publish(ready([b, c]));
          assert.deepEqual(ids(), [b.id, c.id]);
          assert.equal(intervals.size, 0);
          rootBox.props.onSizeChange.call({ width: 42 });
          await Promise.resolve();
          tracker.publish(ready([a, b, c]));
          send(succeeded, a.id);
          tracker.publish(ready([b, c]));
          rootBox.props.onSizeChange.call({ width: 25 });
          await Promise.resolve();
          assert.deepEqual(ids(), [b.id, c.id]);
          assert.equal(intervals.size, 0);
        },
      );

      await cases(
        "queued size callback after disposal cannot restart animation",
        async ({ a, b, c, tracker, send, succeeded, rootBox, teardown }) => {
          send(succeeded, a.id);
          tracker.publish(ready([b, c]));
          rootBox.props.onSizeChange.call({ width: 25 });
          teardown();
          mock.disposeRoot();
          await Promise.resolve();
          assert.equal(intervals.size, 0);
        },
      );

      await cases(
        "measured row height and viewport width determine the slide",
        ({ a, b, c, tracker, draw, send, succeeded, advance, rootBox }) => {
          rootBox.props.onSizeChange.call({ width: 25 });
          draw(a.id).props.onSizeChange.call({ height: 5 });
          send(succeeded, a.id);
          tracker.publish(ready([b, c]));
          const wrapper = draw(a.id);
          assert.equal(wrapper.props.height, 5);
          assert.equal(wrapper.props.children.props.height, 5);
          assert.equal(wrapper.props.children.props.backgroundColor, "#141414");
          advance(160);
          assert.equal(draw(a.id).props.children.props.left, 12);
        },
      );

      await cases(
        "unmeasured rows do not animate",
        ({ a, b, c, tracker, ids, send, succeeded, rootBox }) => {
          rootBox.props.onSizeChange.call({ width: 0 });
          send(succeeded, a.id);
          tracker.publish(ready([b, c]));
          assert.deepEqual(ids(), [b.id, c.id]);
          assert.equal(intervals.size, 0);
        },
      );
      evidenceClock.mock.restore();
      mock.setExecutionEvents(false);

      // This dispatch simulates mode replacement, not OpenCode's keyboard or focus routing.
      const panelName = "subagent-sidebar.running";
      const layers = new Set();
      const sessions = new Map();
      const requests = [];
      const parentsVisited = [];
      const opens = [];
      const timers = new Map();
      let timerID = 0;
      const setDeadline = t.mock.method(
        globalThis,
        "setTimeout",
        (fn, delay) => {
          assert.equal(delay, 3000);
          const id = ++timerID;
          timers.set(id, fn);
          return id;
        },
      );
      const clearDeadline = t.mock.method(globalThis, "clearTimeout", (id) =>
        assert.ok(timers.delete(id)),
      );
      let mode = "base",
        panel,
        keyRoute,
        cleanupKeys;
      let navigateMode = "normal";
      let getSession = (id) => Promise.resolve(sessions.get(id));
      const keySlots = {};
      const keyContext = {
        ...context,
        data: { ...context.data, session: { get: (id) => sessions.get(id) } },
        client: {
          session: {
            get({ sessionID }, { signal } = {}) {
              requests.push({ sessionID, signal });
              return getSession(sessionID);
            },
            interrupt({ sessionID }) {
              interrupts.push(sessionID);
              return Promise.resolve(interruptResult);
            },
          },
        },
        keymap: {
          layer(factory) {
            const initial = factory();
            assert.deepEqual(Object.keys(initial).sort(), ["commands", "mode"]);
            assert.equal(initial.mode, "base");
            assert.equal(initial.commands.length, 2);
            const escapeCommand = initial.commands.find(
              (command) => command.bind === "escape",
            );
            const ctrlDCommand = initial.commands.find(
              (command) => command.bind === "ctrl+d",
            );
            assert.ok(escapeCommand, "escape command is registered");
            assert.ok(ctrlDCommand, "ctrl+d command is registered");
            assert.notEqual(escapeCommand, ctrlDCommand);
            const layer = factory();
            layers.add(layer);
            mock.onCleanup(() => layers.delete(layer));
          },
        },
        ui: {
          slot(config) {
            keySlots[config.append] = config;
            return () => delete keySlots[config.append];
          },
          router: {
            current: () => keyRoute,
            navigate(target) {
              parentsVisited.push(target.sessionID);
              if (navigateMode === "throw") throw Error("navigation");
              if (navigateMode === "no-op") return;
              keyRoute =
                navigateMode === "redirect"
                  ? { type: "session", sessionID: "elsewhere" }
                  : target;
              if (navigateMode === "dispose") {
                mock.disposeRoot();
                assert.equal(layers.size, 0);
                assert.equal(subscriptions, 0);
              }
              if (navigateMode === "teardown") cleanupKeys();
            },
          },
          panel: {
            current: () => panel,
            open(name, options) {
              opens.push({ name, options, sessionID: keyRoute.sessionID });
            },
          },
        },
      };
      cleanupKeys = plugin.setup(keyContext);
      const mount = (id = "child") => {
        panel = { name: panelName, sessionID: id };
        keyRoute = { type: "session", sessionID: id };
        const before = mock.effects.length;
        keySlots["session.panel"]
          .render({ name: panelName, sessionID: id })
          .props.children(id);
        mock.runEffect(before);
        return before;
      };
      const getEscape = () =>
        [...layers]
          .at(-1)
          ?.commands.find((command) => command.bind === "escape")?.run;
      const getCtrlD = () =>
        [...layers]
          .at(-1)
          ?.commands.find((command) => command.bind === "ctrl+d")?.run;
      const dispatch = (binding) =>
        mode === "base"
          ? binding === "ctrl+d"
            ? getCtrlD()?.()
            : getEscape()?.()
          : false;
      const flush = async () => {
        for (let i = 0; i < 12; i++) await Promise.resolve();
      };
      const deferred = () => Promise.withResolvers();
      const unmount = () => {
        mock.disposeRoot();
        assert.equal(layers.size, 0);
        assert.equal(subscriptions, 0);
        assert.equal(timers.size, 0);
      };
      const reset = () => {
        unmount();
        sessions.clear();
        requests.length =
          parentsVisited.length =
          opens.length =
          interrupts.length =
            0;
        navigateMode = "normal";
        getSession = (id) => Promise.resolve(sessions.get(id));
      };
      const put = (...records) =>
        records.forEach((record) => sessions.set(record.id, record));
      const child = { id: "child", parentID: "parent" };
      const rootParent = { id: "parent" };
      const nestedParent = { id: "parent", parentID: "grandparent" };
      const rootGrandparent = { id: "grandparent" };
      const parentPanel = {
        name: panelName,
        options: { presentation: "panel" },
        sessionID: "parent",
      };
      const assertNoNavigation = () => {
        assert.deepEqual(parentsVisited, []);
        assert.deepEqual(opens, []);
        assert.equal(timers.size, 0);
      };

      put(child, rootParent);
      mount();
      assert.equal(dispatch("escape"), undefined);
      await flush();
      assert.equal(keyRoute.sessionID, "parent");
      assert.equal(opens.length, 0);
      reset();

      put(child, nestedParent, rootGrandparent);
      mount();
      for (mode of ["modal", "autocomplete"])
        assert.equal(dispatch("escape"), false);
      assertNoNavigation();
      mode = "base";
      navigateMode = "dispose";
      assert.equal(dispatch("escape"), undefined);
      await flush();
      assert.deepEqual(parentsVisited, ["parent"]);
      assert.deepEqual(opens, [parentPanel]);
      reset();

      put({ id: "grandparent", parentID: "root" }, { id: "root" });
      mount();
      const dChild = deferred(),
        dParent = deferred();
      getSession = (id) => (id === "child" ? dChild.promise : dParent.promise);
      assert.equal(dispatch("escape"), undefined);
      const [deadline] = timers.keys();
      assert.equal(dispatch("escape"), undefined);
      assert.deepEqual(
        requests.map(({ sessionID }) => sessionID),
        ["child"],
      );
      dChild.resolve(child);
      await flush();
      assert.deepEqual(
        requests.map(({ sessionID }) => sessionID),
        ["child", "parent"],
      );
      assert.deepEqual(
        [...timers.keys()],
        [deadline],
        "the SDK hops share one deadline",
      );
      dParent.resolve(nestedParent);
      await flush();
      assert.deepEqual(parentsVisited, ["parent"]);
      assert.deepEqual(opens, [parentPanel]);
      reset();

      for (const bad of [
        undefined,
        { id: "wrong", parentID: "parent" },
        { id: "child" },
        { id: "child", parentID: "" },
        { id: "child", parentID: "child" },
        { id: "child", parentID: 1 },
      ]) {
        mount();
        getSession = () => Promise.resolve(bad);
        dispatch("escape");
        await flush();
        assertNoNavigation();
        reset();
      }
      for (const bad of [
        undefined,
        { id: "wrong" },
        { id: "parent", parentID: "child" },
        { id: "parent", parentID: "parent" },
        { id: "parent", parentID: null },
        { id: "parent", parentID: "" },
      ]) {
        put(child);
        mount();
        getSession = () => Promise.resolve(bad);
        dispatch("escape");
        await flush();
        assertNoNavigation();
        reset();
      }
      put({ id: "child" });
      mount();
      assert.equal(dispatch("escape"), false);
      reset();
      mount();
      getSession = () => Promise.reject(Error("private"));
      dispatch("escape");
      await flush();
      assertNoNavigation();
      reset();
      put(child, nestedParent, { id: "grandparent", parentID: "child" });
      mount();
      dispatch("escape");
      await flush();
      assertNoNavigation();
      assert.equal(requests.length, 0);
      reset();
      for (const size of [256, 257]) {
        for (let i = 0; i < size; i++)
          put({
            id: `link-${i}`,
            parentID: i === size - 1 ? undefined : `link-${i + 1}`,
          });
        mount("link-0");
        dispatch("escape");
        await flush();
        assert.deepEqual(parentsVisited, size === 256 ? ["link-1"] : []);
        assert.equal(opens.length, size === 256 ? 1 : 0);
        assert.equal(requests.length, 0);
        reset();
      }
      for (navigateMode of ["throw", "redirect", "no-op"]) {
        put(child, nestedParent, rootGrandparent);
        mount();
        dispatch("escape");
        await flush();
        assert.deepEqual(parentsVisited, ["parent"], navigateMode);
        assert.notEqual(keyRoute.sessionID, "parent");
        assert.equal(opens.length, 0);
        reset();
      }
      mount();
      const staleChild = deferred();
      getSession = () => staleChild.promise;
      dispatch("escape");
      put({ id: "child", parentID: "changed" }, rootParent);
      staleChild.resolve(child);
      await flush();
      assertNoNavigation();
      reset();
      for (const conflict of [
        "parent mutated",
        "ancestor mutated",
        "ancestor populated",
        "ancestor mismatched",
        "ancestor malformed",
      ]) {
        const cachedParent = { ...nestedParent };
        const deeper = { id: "grandparent", parentID: "root" };
        put(child, cachedParent);
        if (conflict.endsWith("mutated")) put(deeper);
        mount();
        const pendingRoot = deferred();
        getSession = (id) =>
          id === "grandparent" ? Promise.resolve(deeper) : pendingRoot.promise;
        dispatch("escape");
        await flush();
        assert.equal(requests.at(-1)?.sessionID, "root");
        if (conflict === "parent mutated") delete cachedParent.parentID;
        if (conflict === "ancestor mutated") deeper.parentID = "other-root";
        if (conflict === "ancestor populated") put(rootGrandparent);
        if (conflict === "ancestor mismatched")
          sessions.set("grandparent", { id: "wrong" });
        if (conflict === "ancestor malformed")
          put({ id: "grandparent", parentID: 123 });
        pendingRoot.resolve({ id: "root" });
        await flush();
        assertNoNavigation();
        reset();
      }
      for (const change of [
        "route",
        "close",
        "replacement",
        "dispose",
        "teardown",
      ]) {
        const effect = mount();
        const retained = getEscape();
        const pending = deferred();
        getSession = () => pending.promise;
        dispatch("escape");
        const signal = requests[0].signal;
        if (change === "route")
          keyRoute = { type: "session", sessionID: "sibling" };
        if (change === "close") panel = undefined;
        if (change === "replacement")
          panel = { name: "other", sessionID: "child" };
        if (change === "dispose") unmount();
        else if (change === "teardown") cleanupKeys();
        else mock.runEffect(effect);
        assert.equal(signal.aborted, true);
        assert.equal(retained(), false);
        pending.resolve(child);
        await flush();
        assertNoNavigation();
        reset();
        if (change === "teardown") cleanupKeys = plugin.setup(keyContext);
      }
      mount();
      panel = { name: "other", sessionID: "child" };
      assert.equal(dispatch("escape"), false);
      panel = { name: panelName, sessionID: "child" };
      keyRoute = { type: "session", sessionID: "sibling" };
      assert.equal(dispatch("escape"), false);
      reset();

      for (const settle of ["resolve", "reject"]) {
        const pending = deferred();
        getSession = () => pending.promise; // Ignores abort; physical slot remains occupied.
        mount();
        dispatch("escape");
        dispatch("escape");
        assert.equal(requests.length, 1);
        assert.equal(timers.size, 1);
        [...timers.values()][0]();
        assert.equal(requests[0].signal.aborted, true);
        assertNoNavigation();
        dispatch("escape");
        await flush(); // Retry before even remounting.
        assertNoNavigation();
        for (let i = 0; i < 3; i++) {
          unmount();
          mount();
          dispatch("escape");
          dispatch("escape");
          await flush();
          assert.equal(requests.length, 1);
          assertNoNavigation();
        }
        put(child, rootParent);
        dispatch("escape");
        await flush();
        assert.deepEqual(
          parentsVisited,
          ["parent"],
          "the occupied SDK slot does not block cache-only navigation",
        );
        assert.equal(requests.length, 1);
        unmount();
        mount();
        sessions.delete("child");
        parentsVisited.length = 0;
        pending[settle](
          settle === "resolve" ? child : Error("late SDK rejection"),
        );
        await flush();
        assertNoNavigation();
        getSession = () => Promise.resolve(child);
        dispatch("escape");
        await flush();
        assert.deepEqual(
          requests.map(({ sessionID }) => sessionID),
          ["child", "child"],
        );
        assert.deepEqual(
          parentsVisited,
          ["parent"],
          "settlement frees the SDK slot for a new attempt",
        );
        reset();
      }
      put(child, nestedParent, rootGrandparent);
      mount();
      navigateMode = "teardown";
      dispatch("escape");
      await flush();
      assert.deepEqual(parentsVisited, ["parent"]);
      assert.equal(
        opens.length,
        0,
        "setup teardown during navigation prevents reopening",
      );
      reset();

      // ---- Ctrl+D: child-only interrupt ----
      cleanupKeys = plugin.setup(keyContext);
      const assertNoInterrupt = () => {
        assert.deepEqual(parentsVisited, []);
        assert.deepEqual(opens, []);
        assert.deepEqual(interrupts, []);
      };

      put(child, rootParent);
      mount();
      // Active panel, cached child: interrupt immediately with the exact child ID.
      interruptResult = { interrupted: true };
      assert.equal(dispatch("ctrl+d"), true);
      assert.deepEqual(interrupts, ["child"]);
      assert.deepEqual(parentsVisited, []);
      assert.deepEqual(opens, []);
      reset();

      put({ id: "child" });
      mount();
      // Cached root (no parentID) on the viewed session: return false so normal
      // host dispatch continues; no interrupt and no lookup.
      interruptResult = { interrupted: true };
      assert.equal(dispatch("ctrl+d"), false);
      assertNoInterrupt();
      assert.deepEqual(requests, [], "a known root skips the lookup");
      reset();

      put(rootParent);
      mount();
      // Unknown ancestry: consume the key, look up the child (not cached), then its parent.
      interruptResult = { interrupted: true };
      const unknownGet = (id) =>
        Promise.resolve(id === "child" ? child : sessions.get(id));
      getSession = unknownGet;
      assert.equal(dispatch("ctrl+d"), true);
      assertNoInterrupt();
      await flush();
      assert.deepEqual(
        requests.map(({ sessionID }) => sessionID),
        ["child"],
      );
      assert.deepEqual(interrupts, ["child"]);
      reset();
      getSession = (id) => Promise.resolve(sessions.get(id));

      put(child, rootParent);
      mount();
      // Cached validated child (via lookup): interrupt directly, no further lookup.
      interruptResult = { interrupted: true };
      assert.notEqual(
        dispatch("ctrl+d"),
        false,
        "a consumed press never falls through",
      );
      await flush();
      assert.deepEqual(interrupts, ["child"]);
      assert.deepEqual(
        requests.map(({ sessionID }) => sessionID),
        [],
        "cached child interrupts without a lookup",
      );
      assert.deepEqual(
        parentsVisited,
        [],
        "no navigation for a cached child interrupt",
      );
      assert.deepEqual(opens, [], "no panel open for a cached child interrupt");
      reset();

      put(child, rootParent);
      mount();
      // Inactive route: return false so host dispatch continues; no interrupt.
      keyRoute = { type: "session", sessionID: "sibling" };
      assert.equal(dispatch("ctrl+d"), false);
      assertNoInterrupt();
      reset();
      keyRoute = { type: "session", sessionID: "child" };

      put(child, rootParent);
      mount();
      // Panel closed: return false so normal host dispatch continues; no interrupt.
      panel = undefined;
      assert.equal(dispatch("ctrl+d"), false);
      assertNoInterrupt();
      reset();
      panel = { name: panelName, sessionID: "child" };

      put(child, rootParent);
      mount();
      // Disposal before interrupt settles: the call was already initiated; no
      // further interrupt after settlement, and the flag is cleared for retry.
      interruptResult = { interrupted: true };
      const interruptPending = { interrupted: true };
      const pendingInterrupt = Promise.withResolvers();
      const interruptingContext = {
        ...keyContext,
        client: {
          session: {
            get({ sessionID }) {
              return Promise.resolve(sessions.get(sessionID));
            },
            interrupt() {
              interrupts.push("child");
              return pendingInterrupt.promise;
            },
          },
        },
      };
      const ctrlDContext = {
        ...keyContext,
        client: {
          session: {
            get({ sessionID }) {
              return Promise.resolve(sessions.get(sessionID));
            },
            interrupt() {
              interrupts.push("child");
              return pendingInterrupt.promise;
            },
          },
        },
      };
      cleanupKeys = plugin.setup(ctrlDContext);
      mount();
      assert.equal(dispatch("ctrl+d"), true);
      assert.deepEqual(interrupts, ["child"]);
      unmount();
      pendingInterrupt.resolve({ interrupted: true });
      await flush();
      assert.deepEqual(
        interrupts,
        ["child"],
        "disposal does not trigger a second interrupt",
      );
      assert.deepEqual(parentsVisited, [], "no navigation after disposal");
      assert.deepEqual(opens, [], "no panel open after disposal");
      reset();
      cleanupKeys = plugin.setup(keyContext);

      put(child, rootParent);
      mount();
      // Repeated presses while pending: at most one interrupt at a time.
      interruptResult = { interrupted: true };
      const pending2 = Promise.withResolvers();
      const pending2Context = {
        ...keyContext,
        client: {
          session: {
            get({ sessionID }) {
              return Promise.resolve(sessions.get(sessionID));
            },
            interrupt() {
              interrupts.push("child");
              return pending2.promise;
            },
          },
        },
      };
      cleanupKeys = plugin.setup(pending2Context);
      mount();
      assert.equal(dispatch("ctrl+d"), true);
      const whilePending = dispatch("ctrl+d"); // consumed while pending
      assert.notEqual(
        whilePending,
        false,
        "a repeated press is consumed, not passed through",
      );
      assert.ok(
        !(whilePending instanceof Promise),
        "a repeated press returns synchronously",
      );
      assert.equal(
        interrupts.length,
        1,
        "only one interrupt is issued while pending",
      );
      pending2.resolve({ interrupted: true });
      await flush();
      assert.deepEqual(interrupts, ["child"]);
      reset();
      cleanupKeys = plugin.setup(keyContext);

      put(child, rootParent);
      mount();
      // Rejected interrupt: not reported as successful, retryable.
      interruptResult = { interrupted: true };
      const rejectedContext = {
        ...keyContext,
        client: {
          session: {
            get({ sessionID }) {
              return Promise.resolve(sessions.get(sessionID));
            },
            interrupt() {
              interrupts.push("child");
              return Promise.reject(Error("boom"));
            },
          },
        },
      };
      cleanupKeys = plugin.setup(rejectedContext);
      mount();
      assert.equal(dispatch("ctrl+d"), true);
      await flush();
      assert.deepEqual(interrupts, ["child"]);
      reset();
      cleanupKeys = plugin.setup(keyContext);
      // Retry after a rejected interrupt.
      put(child, rootParent);
      mount();
      interruptResult = { interrupted: true };
      assert.equal(dispatch("ctrl+d"), true);
      assert.deepEqual(interrupts, ["child"]);
      reset();

      put(child, rootParent);
      mount();
      // { interrupted: false }: not reported as successful, retryable.
      interruptResult = { interrupted: false };
      assert.equal(dispatch("ctrl+d"), true);
      await flush();
      assert.deepEqual(interrupts, ["child"]);
      interruptResult = { interrupted: true };
      assert.equal(
        dispatch("ctrl+d"),
        true,
        "the pending flag cleared after settlement, so a retry is issued",
      );
      await flush();
      assert.deepEqual(interrupts, ["child", "child"]);
      reset();

      // Missing interrupt method: consume the key, never interrupt, no fall-through.
      const noInterruptContext = {
        ...keyContext,
        client: {
          session: {
            get({ sessionID }) {
              return Promise.resolve(sessions.get(sessionID));
            },
          },
        },
      };
      cleanupKeys = plugin.setup(noInterruptContext);
      put(child, rootParent);
      mount();
      assert.equal(dispatch("ctrl+d"), true);
      await flush();
      assertNoInterrupt();
      reset();
      cleanupKeys = plugin.setup(keyContext);

      // Route switch before lookup resolves: no stale completion.
      const routeSwitch = Promise.withResolvers();
      const routeSwitchContext = {
        ...keyContext,
        client: {
          session: {
            get({ sessionID }, { signal } = {}) {
              requests.push({ sessionID, signal });
              return routeSwitch.promise;
            },
            interrupt() {
              interrupts.push("child");
              return Promise.resolve({ interrupted: true });
            },
          },
        },
      };
      cleanupKeys = plugin.setup(routeSwitchContext);
      put(rootParent);
      mount(); // Child is not cached, so a lookup is required.
      assert.equal(dispatch("ctrl+d"), true);
      assert.deepEqual(
        requests.map(({ sessionID }) => sessionID),
        ["child"],
      );
      keyRoute = { type: "session", sessionID: "sibling" };
      routeSwitch.resolve(child);
      await flush();
      assertNoInterrupt();
      reset();
      cleanupKeys = plugin.setup(keyContext);

      // A throwing context.data.session.get is treated as unknown ancestry:
      // the press is consumed and the lookup path validates the child.
      {
        const throwingCache = {
          ...keyContext.data,
          session: {
            get() {
              throw Error("cache exploded");
            },
          },
        };
        const throwingCacheContext = { ...keyContext, data: throwingCache };
        cleanupKeys = plugin.setup(throwingCacheContext);
        put(child, rootParent); // Only the cache is broken; the lookup sees the real child.
        mount();
        assert.notEqual(
          dispatch("ctrl+d"),
          false,
          "a cache throw is consumed, not fallen through",
        );
        await flush();
        assert.deepEqual(
          requests.map(({ sessionID }) => sessionID),
          ["child"],
          "the lookup path validates despite the cache throw",
        );
        assert.deepEqual(
          interrupts,
          ["child"],
          "only the validated child is interrupted",
        );
        assert.deepEqual(parentsVisited, [], "no navigation");
        reset();
        cleanupKeys = plugin.setup(keyContext);
      }

      // A throwing cache plus a failing lookup: still consumed, never interrupted.
      {
        const throwingCache = {
          ...keyContext.data,
          session: {
            get() {
              throw Error("cache exploded");
            },
          },
        };
        const throwingCacheContext = {
          ...keyContext,
          data: throwingCache,
          client: {
            session: {
              get() {
                return Promise.reject(Error("lookup failed"));
              },
              interrupt() {
                interrupts.push("child");
                return Promise.resolve({ interrupted: true });
              },
            },
          },
        };
        cleanupKeys = plugin.setup(throwingCacheContext);
        mount();
        assert.notEqual(
          dispatch("ctrl+d"),
          false,
          "a failed lookup is still consumed",
        );
        await flush();
        assertNoInterrupt();
        // The pending flag cleared, so a later press can retry.
        assert.notEqual(
          dispatch("ctrl+d"),
          false,
          "a retry after a failed lookup is consumed",
        );
        await flush();
        assertNoInterrupt();
        reset();
        cleanupKeys = plugin.setup(keyContext);
      }

      // Interrupt retains its receiver: `this` must be context.client.session.
      // Asserting inside interrupt() would be swallowed as a retryable rejection,
      // so record the observed receiver and assert it after settlement.
      {
        const probe = { observed: "unset", calls: 0 };
        const sessionApi = {
          get({ sessionID }) {
            requests.push({ sessionID, signal: undefined });
            return Promise.resolve(sessions.get(sessionID));
          },
          interrupt(arg) {
            probe.observed = this;
            probe.calls++;
            interrupts.push(arg.sessionID);
            return Promise.resolve({ interrupted: true });
          },
        };
        // Cached child: the interrupt is issued on the first microtask.
        cleanupKeys = plugin.setup({
          ...keyContext,
          client: { session: sessionApi },
        });
        put(child, rootParent);
        mount();
        assert.equal(dispatch("ctrl+d"), true);
        await flush();
        assert.deepEqual(interrupts, ["child"]);
        assert.equal(probe.calls, 1);
        assert.ok(
          probe.observed === sessionApi,
          "the cached-path interrupt keeps the client session as its receiver",
        );
        reset();
        cleanupKeys = plugin.setup(keyContext);
        // Uncached child: a fresh setup whose client lookup validates the child.
        {
          const uncachedSessionApi = {
            get({ sessionID }, { signal } = {}) {
              requests.push({ sessionID, signal });
              return Promise.resolve(child);
            },
            interrupt(arg) {
              probe.observed = this;
              probe.calls++;
              interrupts.push(arg.sessionID);
              return Promise.resolve({ interrupted: true });
            },
          };
          probe.calls = 0;
          probe.observed = "unset";
          cleanupKeys = plugin.setup({
            ...keyContext,
            client: { session: uncachedSessionApi },
          });
          put(rootParent); // The child is not in the data cache.
          mount();
          assert.equal(dispatch("ctrl+d"), true);
          await flush();
          assert.deepEqual(interrupts, ["child"]);
          assert.equal(probe.calls, 1);
          assert.ok(
            probe.observed === uncachedSessionApi,
            "the uncached-path interrupt keeps the client session as its receiver",
          );
          reset();
        }
        cleanupKeys = plugin.setup(keyContext);
      }

      // Malformed or self-referential ancestry never interrupts any session.
      for (const [label, cachedChild, resolved] of [
        ["cached self-parent", { id: "child", parentID: "child" }, undefined],
        ["cached malformed parent", { id: "child", parentID: 7 }, undefined],
        ["cached blank parent", { id: "child", parentID: " " }, undefined],
        ["cached wrong id", { id: "other", parentID: "parent" }, undefined],
        ["uncached self-parent", undefined, { id: "child", parentID: "child" }],
        ["uncached malformed parent", undefined, { id: "child", parentID: 7 }],
        ["uncached wrong id", undefined, { id: "other", parentID: "parent" }],
      ]) {
        if (cachedChild) put(cachedChild, rootParent);
        else {
          put(rootParent);
          getSession = () => Promise.resolve(resolved);
        }
        mount();
        assert.notEqual(
          dispatch("ctrl+d"),
          false,
          `${label}: an active-panel press is consumed, never a global exit`,
        );
        await flush();
        assertNoInterrupt();
        reset();
        getSession = (id) => Promise.resolve(sessions.get(id));
      }

      // Disposal before a pending lookup resolves: no interrupt, no stale effect.
      {
        const lookupPending = Promise.withResolvers();
        const pendingLookupContext = {
          ...keyContext,
          client: {
            session: {
              get({ sessionID }, { signal } = {}) {
                requests.push({ sessionID, signal });
                return lookupPending.promise;
              },
              interrupt() {
                interrupts.push("child");
                return Promise.resolve({ interrupted: true });
              },
            },
          },
        };
        cleanupKeys = plugin.setup(pendingLookupContext);
        put(rootParent);
        mount();
        assert.equal(dispatch("ctrl+d"), true);
        assert.deepEqual(
          requests.map(({ sessionID }) => sessionID),
          ["child"],
        );
        unmount();
        lookupPending.resolve(child);
        await flush();
        assertNoInterrupt();
        reset();
        cleanupKeys = plugin.setup(keyContext);
      }

      // A stale settlement cannot clear a later pending attempt's flag.
      {
        const staleLookup = Promise.withResolvers(),
          freshLookup = Promise.withResolvers();
        let lookupCount = 0;
        const staleRaceContext = {
          ...keyContext,
          client: {
            session: {
              get({ sessionID }, { signal } = {}) {
                requests.push({ sessionID, signal });
                return ++lookupCount === 1
                  ? staleLookup.promise
                  : freshLookup.promise;
              },
              interrupt() {
                interrupts.push("child");
                return Promise.resolve({ interrupted: true });
              },
            },
          },
        };
        cleanupKeys = plugin.setup(staleRaceContext);
        put(rootParent);
        const staleEffect = mount();
        assert.equal(dispatch("ctrl+d"), true);
        assert.equal(requests.length, 1);
        // The route effect clears the pending flag, allowing a fresh attempt while
        // the first lookup is still physically in flight.
        keyRoute = { type: "session", sessionID: "sibling" };
        mock.runEffect(staleEffect); // PanelView's activity effect: not active -> clear the flag.
        keyRoute = { type: "session", sessionID: "child" };
        mock.runEffect(staleEffect);
        assert.equal(
          dispatch("ctrl+d"),
          true,
          "the second attempt is issued while the first is in flight",
        );
        assert.equal(requests.length, 2);
        // Resolve the first (stale) lookup as a non-child while the second is
        // pending: its clear() must be generation-guarded and leave the fresh
        // attempt's pending flag intact.
        staleLookup.resolve({ id: "other", parentID: "parent" });
        await flush();
        assertNoInterrupt();
        assert.equal(
          dispatch("ctrl+d"),
          true,
          "the still-pending second attempt consumes while the flag is intact",
        );
        assert.equal(
          requests.length,
          2,
          "no new lookup is issued while the second attempt is pending",
        );
        freshLookup.resolve(child);
        await flush();
        assert.deepEqual(
          interrupts,
          ["child"],
          "only the fresh attempt's validated child is interrupted",
        );
        assert.equal(
          dispatch("ctrl+d"),
          true,
          "after settlement the flag cleared for a new attempt",
        );
        assert.equal(requests.length, 3);
        await flush();
        reset();
        cleanupKeys = plugin.setup(keyContext);
      }

      setDeadline.mock.restore();
      clearDeadline.mock.restore();

      // An older host can render the panel without a keymap API.
      const noKeySlots = {};
      const noKeyContext = {
        ...keyContext,
        keymap: undefined,
        ui: {
          ...keyContext.ui,
          slot(config) {
            noKeySlots[config.append] = config;
            return () => {};
          },
        },
      };
      plugin.setup(noKeyContext);
      noKeySlots["session.panel"]
        .render({ name: panelName, sessionID: "child" })
        .props.children("child");
      assert.equal(layers.size, 0);
      unmount();

      const solidDir = installedOpenTuiSolid();
      if (solidDir) {
        const headless = spawnSync(
          "bun",
          [
            "--no-install",
            fileURLToPath(import.meta.url),
            "--headless-solid",
            solidDir,
            scratch,
          ],
          {
            cwd: root,
            encoding: "utf8",
            timeout: 20_000,
          },
        );
        assert.ifError(headless.error);
        assert.equal(
          headless.status,
          0,
          `Headless Solid render failed (signal ${headless.signal}):\n${headless.stdout}\n${headless.stderr}`,
        );
        t.diagnostic(
          `Headless OpenTUI/Solid simulated host: real tracker, tracked-owner red/green, panel/Escape ownership, panel/fullscreen wheel scrolling, palette, 42/25 clipping and 1/2/3 no-slide verified\n${headless.stdout.trim()}`,
        );
      } else {
        t.diagnostic(
          "Headless OpenTUI/Solid check not run: no installed renderer resolved; set SUBAGENT_SIDEBAR_OPENTUI_SOLID_DIR to an installed package",
        );
      }
    } finally {
      globalThis.setInterval = savedSetInterval;
      globalThis.clearInterval = savedClearInterval;
      Math.random = savedRandom;
      await rm(scratch, { recursive: true, force: true });
    }
  });
