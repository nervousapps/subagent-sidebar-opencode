import assert from "node:assert/strict";

// Deliberately manual Solid scheduler doubles shared by the TUI test suites;
// this is not Solid or OpenTUI rendering. createSolidDoubles() returns fresh
// state per call so multiple test files can use these doubles in the same
// process without sharing module-level mutable state.
export function createSolidDoubles() {
  const elements = [];
  const effects = [];
  const rootCleanups = [];
  let revision = 0;
  let currentEffect;
  let currentRowCleanups;
  return {
    elements,
    effects,
    Plugin: { define: (plugin) => plugin },
    Show: Symbol("Show"),
    getRevision: () => revision,
    jsxDEV(type, props) {
      const element = { type, props };
      elements.push(element);
      // Keep the component observation, but return its rendered value like Solid.
      return typeof type === "function" ? type(props) : element;
    },
    createSignal(initial) {
      let value = initial;
      return [
        () => value,
        (next) => {
          const updated = typeof next === "function" ? next(value) : next;
          if (!Object.is(value, updated)) revision++;
          return (value = updated);
        },
      ];
    },
    createEffect(fn) {
      effects.push({ fn, cleanups: [] });
    },
    untrack(fn) {
      return fn();
    },
    batch(fn) {
      return fn();
    },
    onCleanup(fn) {
      (
        currentRowCleanups ||
        (currentEffect ? currentEffect.cleanups : rootCleanups)
      ).push(fn);
    },
    runRow(callback, row) {
      const cleanups = [];
      currentRowCleanups = cleanups;
      try {
        return { box: callback(row), cleanups };
      } finally {
        currentRowCleanups = undefined;
      }
    },
    runEffect(index) {
      const effect = effects[index];
      if (!effect) throw new Error("missing effect " + index);
      for (const cleanup of effect.cleanups.splice(0).reverse()) cleanup();
      currentEffect = effect;
      try {
        effect.fn();
      } finally {
        currentEffect = undefined;
      }
    },
    disposeRoot() {
      for (const effect of effects) {
        for (const cleanup of effect.cleanups.splice(0).reverse()) cleanup();
      }
      for (const cleanup of rootCleanups.splice(0).reverse()) cleanup();
    },
  };
}

// Returns the source of a doubles.mjs module that re-exports one fresh
// doubles instance. The generated module binds `doubles` (the state object),
// so test-specific extraExports appended here can reference it.
export function doublesModuleSource(extraExports = "") {
  return `import { createSolidDoubles } from ${JSON.stringify(import.meta.url)};
const doubles = createSolidDoubles();
export const Plugin = doubles.Plugin;
export const Show = doubles.Show;
export const jsxDEV = doubles.jsxDEV;
export const createSignal = doubles.createSignal;
export const createEffect = doubles.createEffect;
export const untrack = doubles.untrack;
export const batch = doubles.batch;
export const onCleanup = doubles.onCleanup;
export const runRow = doubles.runRow;
export const runEffect = doubles.runEffect;
export const disposeRoot = doubles.disposeRoot;
export const elements = doubles.elements;
export const effects = doubles.effects;
${extraExports}`;
}

export function replaceOnce(source, expected, replacement) {
  assert.equal(
    source.split(expected).length - 1,
    1,
    `expected exactly one occurrence of: ${expected}`,
  );
  return source.replace(expected, replacement);
}
