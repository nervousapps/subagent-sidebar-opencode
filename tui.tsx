import { Plugin } from "@opencode/plugin/tui";
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import { createTracker } from "./tracker.mjs";

const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const pastelMin = 160;
const pastelSide = 65;
const pastelSpace = pastelSide ** 3;
const panelName = "subagent-sidebar.running";

type Row = { id: string; agent: string; title: string };
type Color = { rgb: number; hue?: number };
type State =
  | { kind: "loading" | "unavailable"; rows: Row[] }
  | { kind: "ready"; rows: Row[]; incomplete: boolean };

// A sequential traversal from a random start visits the entire pastel cube.
function findPastelColor(used: ReadonlySet<number>, index: number) {
  for (let attempts = 0; attempts < pastelSpace; attempts++) {
    const r = pastelMin + Math.floor(index / (pastelSide * pastelSide));
    const g = pastelMin + (Math.floor(index / pastelSide) % pastelSide);
    const b = pastelMin + (index % pastelSide);
    const rgb = (r << 16) | (g << 8) | b;
    index = (index + 1) % pastelSpace;
    if (!used.has(rgb)) return { rgb, nextIndex: index };
  }
  return undefined;
}

export default Plugin.define({
  id: "subagent-sidebar",
  setup(context) {
    const theme = context.theme;
    const cancelLists = new Set<() => void>();
    const cachedColors = new Map<string, Color>();
    const cachedRows = new Map<string, Row>();
    const prune = <T,>(
      cache: Map<string, T>,
      listed: ReadonlyMap<string, Row>,
    ) => {
      if (cache.size <= 256) return;
      for (const id of cache.keys()) {
        if (!listed.has(id)) cache.delete(id);
        if (cache.size <= 256) break;
      }
    };
    const rgbForHue = (hue: number) => {
      const chroma = (1 - Math.abs(2 * 0.75 - 1)) * 0.45;
      const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
      const [r, g, b] =
        hue < 60
          ? [chroma, x, 0]
          : hue < 120
            ? [x, chroma, 0]
            : hue < 180
              ? [0, chroma, x]
              : hue < 240
                ? [0, x, chroma]
                : hue < 300
                  ? [x, 0, chroma]
                  : [chroma, 0, x];
      const offset = 0.75 - chroma / 2;
      const byte = (channel: number) => Math.round((channel + offset) * 255);
      return (byte(r) << 16) | (byte(g) << 8) | byte(b);
    };

    const SubagentList = (
      props: {
        sessionID: string;
        presentation?: () => "panel" | "fullscreen" | undefined;
      },
      presentation: () =>
        "panel" | "fullscreen" | undefined = props.presentation ??
        (() => undefined),
    ) => {
      type Frozen = { id: string; label: string; color: string };
      type Surface = NonNullable<typeof theme.background.raised.base>;
      type Evidence = Frozen & {
        width: number;
        height: number;
        surface: Surface;
        background: string;
        presentation: "panel" | "fullscreen";
      };
      type Ghost = Evidence & { ghost: true; started: number };
      const [ghosts, setGhosts] = createSignal<Ghost[]>([]);
      const [clock, setClock] = createSignal(0);
      let disposed = false;
      const routeKey = () => {
        const route = context.ui.router.current?.();
        return route ? `${route.type}:${route.sessionID ?? ""}` : "";
      };
      const coherent = () =>
        typeof context.ui.router.current !== "function" ||
        routeKey() === `session:${props.sessionID}`;
      const loading: State = { kind: "loading", rows: [] };
      let scope = { sessionID: props.sessionID, route: routeKey() };
      const [snapshot, setSnapshot] = createSignal({
        scope,
        value: loading as State,
      });
      let dropped = false;
      // Returning to the same inputs does not validate a snapshot if a tracker
      // publication was dropped. Wait for the scope effect to restart the round.
      const matchesScope = () =>
        !dropped &&
        coherent() &&
        scope.sessionID === props.sessionID &&
        scope.route === routeKey();
      const state = () => {
        const current = snapshot();
        return !disposed && current.scope === scope && matchesScope()
          ? current.value
          : loading;
      };
      const setState = (value: State) => setSnapshot({ scope, value });
      let baseline: Frozen[] = [];
      let order: string[] = [];
      let pending = new Map<string, Evidence>();
      let viewportWidth = 0;
      const rowHeights = new Map<string, number>();
      let geometryQueued = false;
      let geometryInvalidated = false;
      const surface = () => {
        const kind = presentation();
        const token =
          kind === "panel"
            ? context.theme.background?.raised?.base
            : kind === "fullscreen"
              ? context.theme.background?.base
              : undefined;
        if (!token || token.a !== 1 || typeof token.toInts !== "function")
          return;
        try {
          const bytes = token.toInts();
          if (
            !Array.isArray(bytes) ||
            bytes.length !== 4 ||
            !bytes.every(
              (value) => Number.isInteger(value) && value >= 0 && value <= 255,
            ) ||
            bytes[3] !== 255
          )
            return;
          return {
            token,
            background: `#${bytes
              .slice(0, 3)
              .map((value) => value.toString(16).padStart(2, "0"))
              .join("")}`,
          };
        } catch {
          return;
        }
      };
      const eligible = (item: Evidence) => {
        const current = surface();
        return (
          viewportWidth === item.width &&
          presentation() === item.presentation &&
          current?.token === item.surface &&
          current.background === item.background
        );
      };
      const queueGeometryCheck = () => {
        if (geometryQueued || disposed) return;
        geometryQueued = true;
        queueMicrotask(() => {
          geometryQueued = false;
          if (disposed) return;
          const invalidated = geometryInvalidated;
          geometryInvalidated = false;
          if (
            invalidated ||
            [...pending.values()].some((item) => !eligible(item)) ||
            ghosts().some((item) => !eligible(item))
          )
            clearEvidence();
        });
      };
      const sizeChanged = (width: number) => {
        if (disposed) return;
        const measured = Number.isSafeInteger(width) && width > 0 ? width : 0;
        if (viewportWidth !== measured) {
          viewportWidth = measured;
          queueGeometryCheck();
        }
      };
      const rowSizeChanged = (id: string, height: number) => {
        if (disposed) return;
        const measured =
          Number.isSafeInteger(height) && height > 0 ? height : 0;
        const previous = rowHeights.get(id);
        if (previous !== measured) {
          rowHeights.set(id, measured);
          if (
            previous !== undefined &&
            (pending.has(id) || ghosts().some((item) => item.id === id))
          ) {
            geometryInvalidated = true;
            queueGeometryCheck();
          }
        }
      };
      let deadline = 0;
      const sequences = new Map<string, number>();
      let timer: ReturnType<typeof setInterval> | undefined;
      let spinnerTimer: ReturnType<typeof setInterval> | undefined;
      let disposeTracker = () => {};
      let capture = () => {};
      const stopTimer = () => {
        if (timer !== undefined) clearInterval(timer);
        timer = undefined;
      };
      const clearEvidence = () => {
        baseline = [];
        order = [];
        pending.clear();
        deadline = 0;
        stopTimer();
        setGhosts([]);
      };
      const checkScope = () => {
        if (matchesScope()) return true;
        // A callback from the previous selection cannot adopt the new scope.
        clearEvidence();
        rowHeights.clear();
        return false;
      };
      const stopSpinner = () => {
        if (spinnerTimer !== undefined) clearInterval(spinnerTimer);
        spinnerTimer = undefined;
      };
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        clearEvidence();
        stopSpinner();
        rowHeights.clear();
        sequences.clear();
        viewportWidth = 0;
        geometryInvalidated = false;
        cancelLists.delete(dispose);
        disposeTracker();
      };
      cancelLists.add(dispose);
      const startTimer = () => {
        if (timer !== undefined) return;
        timer = setInterval(() => {
          if (disposed) return;
          if (!checkScope()) return;
          if (ghosts().some((item) => !eligible(item))) {
            clearEvidence();
            return;
          }
          const now = performance.now();
          setClock(now);
          setGhosts((current) => {
            const remaining = current.filter(
              (ghost) => now - ghost.started < 320,
            );
            if (!remaining.length) {
              stopTimer();
              order = [];
            }
            return remaining;
          });
        }, 80);
      };
      const inspect = (type: string, event: unknown) => {
        if (disposed || !checkScope()) return;
        if (deadline && performance.now() >= deadline) {
          pending.clear();
          deadline = 0;
          baseline = [];
        }
        if (!event || typeof event !== "object" || Array.isArray(event))
          return clearEvidence();
        const item = event as {
          type?: unknown;
          data?: { sessionID?: unknown };
          durable?: { seq?: unknown };
        };
        if (item.type !== type) return clearEvidence();
        if (
          type === "server.connected" ||
          type === "session.created" ||
          type === "session.deleted" ||
          type === "session.renamed"
        ) {
          clearEvidence();
          return;
        }
        if (
          !item.data ||
          typeof item.data !== "object" ||
          Array.isArray(item.data)
        )
          return clearEvidence();
        const id = item.data.sessionID;
        if (typeof id !== "string" || !id.trim()) return clearEvidence();
        const seq = item.durable?.seq;
        const hasSequence =
          typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0;
        const duplicate = hasSequence && seq <= (sequences.get(id) ?? -1);
        if (hasSequence && !duplicate) {
          sequences.delete(id);
          sequences.set(id, seq);
          if (sequences.size > 256)
            sequences.delete(sequences.keys().next().value!);
        }
        const row = baseline.find((item) => item.id === id);
        const exiting = ghosts().some((ghost) => ghost.id === id);
        if (!row && !exiting) return clearEvidence();
        if (type === "session.execution.started") {
          pending.clear();
          deadline = 0;
          baseline = [];
          setGhosts((current) => {
            const remaining = current.filter((ghost) => ghost.id !== id);
            if (!remaining.length) {
              stopTimer();
              order = [];
            }
            return remaining;
          });
          return;
        }
        if (duplicate) return;
        if (
          type !== "session.execution.succeeded" &&
          type !== "session.execution.failed" &&
          type !== "session.execution.interrupted"
        )
          return clearEvidence();
        if (!row || pending.has(id)) return;
        const token = surface(),
          kind = presentation(),
          height = rowHeights.get(id);
        if (
          !token ||
          (kind !== "panel" && kind !== "fullscreen") ||
          viewportWidth < 4 ||
          !height
        )
          return;
        if (!deadline) deadline = performance.now() + 3000;
        pending.set(id, {
          ...row,
          width: viewportWidth,
          height,
          surface: token.token,
          background: token.background,
          presentation: kind,
        });
      };
      const tracker = createTracker({
        client: context.client,
        subscribe: (type, callback) =>
          context.data.on(type, (event) => {
            if (disposed) return;
            try {
              inspect(type, event);
            } catch {
              if (!disposed) clearEvidence();
            } finally {
              if (!disposed) callback(event);
            }
          }),
        publish: (next: State) => {
          if (disposed) return;
          if (!checkScope()) {
            dropped = true;
            return;
          }
          if (
            [...pending.values()].some((item) => !eligible(item)) ||
            ghosts().some((item) => !eligible(item))
          )
            clearEvidence();
          if (next.kind === "ready" && !next.incomplete) {
            if (deadline && performance.now() < deadline) {
              const active = new Set(next.rows.map((row) => row.id));
              const exits = [...pending.values()].filter(
                (row) => !active.has(row.id),
              );
              if (exits.length) {
                if (!ghosts().length) order = baseline.map((row) => row.id);
                const now = performance.now();
                setClock(now);
                setGhosts((current) =>
                  [
                    ...current.filter((ghost) => !active.has(ghost.id)),
                    ...exits.map((row) => ({
                      ...row,
                      ghost: true as const,
                      started: now,
                    })),
                  ].slice(-256),
                );
                startTimer();
              } else {
                setGhosts((current) => {
                  const remaining = current.filter(
                    (ghost) => !active.has(ghost.id),
                  );
                  if (!remaining.length) {
                    stopTimer();
                    order = [];
                  }
                  return remaining;
                });
              }
            } else if (ghosts().length) {
              const active = new Set(next.rows.map((row) => row.id));
              setGhosts((current) => {
                const remaining = current.filter(
                  (ghost) => !active.has(ghost.id),
                );
                if (!remaining.length) {
                  stopTimer();
                  order = [];
                }
                return remaining;
              });
            }
            pending.clear();
            deadline = 0;
            setState(next);
            capture();
          } else {
            if (next.kind !== "loading") clearEvidence();
            setState(next);
          }
        },
      });
      let trackerDisposed = false;
      disposeTracker = () => {
        if (trackerDisposed) return;
        trackerDisposed = true;
        tracker.dispose();
      };
      // Setup disposal can happen inside a synchronous subscription callback.
      if (disposed) disposeTracker();
      const ready = () => {
        const current = state();
        return current.kind === "ready" ? current : undefined;
      };

      const [spinner, setSpinner] = createSignal(0);
      const [hovered, setHovered] = createSignal<string>();
      const currentRows = createMemo(
        () =>
          new Map((ready()?.rows ?? []).map((row) => [row.id, row] as const)),
      );
      const rows = createMemo(() => {
        const listed = currentRows();
        const stable = Array.from(listed.values(), (row) => {
          const previous = cachedRows.get(row.id);
          if (previous) return previous;
          cachedRows.set(row.id, row);
          return row;
        });
        prune(cachedRows, listed);
        return stable;
      });
      const colors = createMemo((previous: Map<string, Color>) => {
        const listed = currentRows();
        const assigned = new Map<string, Color>();
        const used = new Set<number>();
        const hues: number[] = [];
        let gap: { start: number; size: number } | undefined;
        const reserve = (id: string, color: Color) => {
          assigned.set(id, color);
          cachedColors.set(id, color);
          used.add(color.rgb);
          if (color.hue !== undefined) {
            hues.push(color.hue);
            gap = undefined;
          }
        };
        // A returning cached ID must not take a color from a still-visible row.
        for (const id of listed.keys()) {
          const color = previous.get(id);
          if (color) reserve(id, color);
        }
        for (const id of listed.keys()) {
          if (assigned.has(id)) continue;
          const color = cachedColors.get(id);
          if (color && !used.has(color.rgb)) reserve(id, color);
        }

        const largestGap = () => {
          hues.sort((a, b) => a - b);
          let best = { start: 0, size: 0 };
          for (let i = 0; i < hues.length; i++) {
            const start = hues[i];
            const end = i + 1 < hues.length ? hues[i + 1] : hues[0] + 360;
            if (end - start > best.size) best = { start, size: end - start };
          }
          return best;
        };
        let nextIndex: number | undefined;
        for (const id of listed.keys()) {
          if (assigned.has(id)) continue;
          if (used.size >= pastelSpace) break; // Excess rows use the theme fallback.
          const random = Math.random();
          gap ??= largestGap();
          const hue =
            hues.length === 0
              ? random * 360
              : (gap.start + gap.size * (1 / 3 + random / 3)) % 360;
          const rgb = rgbForHue(hue);
          if (!used.has(rgb)) {
            reserve(id, { rgb, hue });
          } else {
            const fallback = findPastelColor(
              used,
              nextIndex ?? Math.floor(random * pastelSpace),
            );
            if (!fallback) break;
            nextIndex = fallback.nextIndex;
            reserve(id, { rgb: fallback.rgb });
          }
        }
        prune(cachedColors, listed);
        return assigned;
      }, new Map<string, Color>());
      const rowCount = createMemo(() => rows().length);
      capture = () => {
        const current = state();
        if (current.kind !== "ready" || current.incomplete) return;
        const assigned = colors();
        const clean = (value: string) =>
          typeof value === "string"
            ? value
                .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
                .replace(/\s+/gu, " ")
                .trim()
            : "";
        const retained = new Set(
          current.rows.slice(0, 256).map((row) => row.id),
        );
        for (const id of rowHeights.keys())
          if (!retained.has(id)) rowHeights.delete(id);
        baseline = current.rows.slice(0, 256).map((row) => {
          const agent = clean(row.agent),
            title = clean(row.title);
          const color = assigned.get(row.id);
          return {
            id: row.id,
            label:
              agent && title
                ? `${agent}: ${title}`
                : agent || title || clean(row.id),
            color: color
              ? `#${color.rgb.toString(16).padStart(6, "0")}`
              : theme.text.muted,
          };
        });
      };
      capture();
      const orderedRows = createMemo(() => {
        const active = rows();
        const exiting = ghosts().filter(eligible);
        if (!exiting.length) return active;
        const combined = new Map<string, Row | Ghost>([
          ...active.map((row) => [row.id, row] as const),
          ...exiting.map((row) => [row.id, row] as const),
        ]);
        const result: (Row | Ghost)[] = [];
        for (const id of order) {
          const row = combined.get(id);
          if (row) {
            result.push(row);
            combined.delete(id);
          }
        }
        return [...result, ...combined.values()];
      });

      const displayRows = () =>
        matchesScope() && !disposed ? orderedRows() : [];

      createEffect(() => {
        const next = { sessionID: props.sessionID, route: routeKey() };
        const valid = coherent();
        untrack(() =>
          batch(() => {
            if (disposed) return;
            if (!valid) {
              clearEvidence();
              return;
            }
            const changed =
              next.sessionID !== scope.sessionID || next.route !== scope.route;
            if (!changed && !dropped) {
              tracker.setSession(next.sessionID);
              return;
            }

            const previous = snapshot();
            clearEvidence();
            scope = next;
            if (dropped) {
              // Force a new generation if a publication was rejected while inputs disagreed.
              dropped = false;
              tracker.setSession("");
              setState(loading);
            }
            tracker.setSession(next.sessionID);
            if (
              changed &&
              snapshot() === previous &&
              previous.value.kind === "ready"
            ) {
              // The tracker deliberately kept its fresh, same-conversation display. Carry
              // it over for rendering only, not as completion evidence for this scope.
              setState(previous.value);
            } else {
              rowHeights.clear();
              if (snapshot() === previous) setState(loading);
            }
          }),
        );
      });
      createEffect(() => {
        if (disposed || rowCount() === 0) return;
        const interval = setInterval(() => {
          if (!disposed && matchesScope())
            setSpinner((frame) => (frame + 1) % spinnerFrames.length);
        }, 80);
        spinnerTimer = interval;
        onCleanup(() => {
          if (spinnerTimer === interval) stopSpinner();
        });
      });
      onCleanup(dispose);

      return (
        <box
          width="100%"
          minWidth={0}
          maxWidth={42}
          onSizeChange={function () {
            sizeChanged(this.width);
          }}
        >
          <text fg={theme.text.base}>
            <b>Running subagents</b>
          </text>
          <Show when={state().kind === "loading"}>
            <text fg={theme.text.muted} wrapMode="char">
              Loading…
            </text>
          </Show>
          <Show when={state().kind === "unavailable"}>
            <text fg={theme.text.muted} wrapMode="char">
              Subagents unavailable
            </text>
          </Show>
          <Show when={ready()}>
            <For each={displayRows()}>
              {(row) => {
                if ("ghost" in row)
                  return (
                    <box
                      width="100%"
                      minWidth={0}
                      height={row.height}
                      overflow="hidden"
                    >
                      <box
                        width="100%"
                        minWidth={0}
                        height={row.height}
                        backgroundColor={row.background}
                        position="relative"
                        left={Math.floor(
                          row.width *
                            Math.min(
                              1,
                              Math.max(0, (clock() - row.started) / 320),
                            ),
                        )}
                        border={true}
                        borderStyle="single"
                        borderColor={row.color}
                      >
                        <text fg={theme.text.base} wrapMode="char">
                          {row.label}
                        </text>
                      </box>
                    </box>
                  );
                const { id } = row;
                let active = true;
                const rowActive = () => active && !disposed && matchesScope();
                const clearHover = () =>
                  setHovered((current) =>
                    current === id ? undefined : current,
                  );
                onCleanup(() => {
                  active = false;
                  clearHover();
                });
                const highlighted = () =>
                  hovered() === id || props.sessionID === id;
                const label = () => {
                  const { agent, title } = currentRows().get(id) ?? row;
                  return agent && title
                    ? `${agent}: ${title}`
                    : agent || title || id;
                };
                const borderColor = () => {
                  const color = colors().get(id);
                  return color
                    ? `#${color.rgb.toString(16).padStart(6, "0")}`
                    : theme.text.muted;
                };
                return (
                  <box
                    width="100%"
                    minWidth={0}
                    border={true}
                    onSizeChange={function () {
                      if (rowActive()) rowSizeChanged(id, this.height);
                    }}
                    borderStyle={highlighted() ? "heavy" : "single"}
                    borderColor={borderColor()}
                    onMouseOver={() => {
                      if (rowActive()) setHovered(id);
                    }}
                    onMouseOut={() => {
                      if (rowActive()) clearHover();
                    }}
                    onMouseDown={(event) => {
                      if (
                        rowActive() &&
                        event.button === 0 &&
                        ready()?.rows.some((item) => item.id === id)
                      ) {
                        try {
                          context.ui.router.navigate({
                            type: "session",
                            sessionID: id,
                          });
                        } catch {
                          return;
                        }
                        const route = context.ui.router.current?.();
                        if (
                          route?.type === "session" &&
                          route.sessionID === id
                        ) {
                          context.ui.panel?.open?.(panelName, {
                            presentation: "panel",
                          });
                        }
                      }
                    }}
                  >
                    <text fg={theme.text.base} wrapMode="char">
                      <span style={{ fg: borderColor() }}>
                        {highlighted() ? (
                          <b>{spinnerFrames[spinner()]}</b>
                        ) : (
                          spinnerFrames[spinner()]
                        )}
                      </span>{" "}
                      {highlighted() ? <b>{label()}</b> : label()}
                    </text>
                  </box>
                );
              }}
            </For>
            <Show when={ready()?.incomplete}>
              <text fg={theme.text.muted} wrapMode="char">
                Some subagents unavailable
              </text>
            </Show>
            <Show
              when={
                ready()?.rows.length === 0 &&
                !ready()?.incomplete &&
                displayRows().length === 0
              }
            >
              <text fg={theme.text.muted} wrapMode="char">
                No running subagents
              </text>
            </Show>
          </Show>
        </box>
      );
    };
    const ancestryLimit = 256;
    const escapeDeadline = 3000;
    type Link = Readonly<{ id: string; parentID: string | undefined }>;
    const validID = (id: unknown): id is string =>
      typeof id === "string" && id.trim().length > 0;
    const cache = (id: string) => context.data.session?.get?.(id);
    const snapshot = (record: unknown, id: string): Link | undefined => {
      if (
        !record ||
        typeof record !== "object" ||
        Array.isArray(record) ||
        !("id" in record) ||
        record.id !== id
      )
        return;
      const parentID = "parentID" in record ? record.parentID : undefined;
      if (parentID !== undefined && (!validID(parentID) || parentID === id))
        return;
      return { id, parentID };
    };

    let setupActive = true;
    const cancelPanelAttempts = new Set<() => void>();
    let sdkBusy = false;
    const fetchLink = (
      id: string,
      signal: AbortSignal,
    ): Promise<unknown> | undefined => {
      // A logical timeout cannot free the physical slot: the SDK may ignore abort.
      if (sdkBusy) return;
      sdkBusy = true;
      try {
        return Promise.resolve(
          context.client.session.get({ sessionID: id }, { signal }),
        ).then(
          (record) => {
            sdkBusy = false;
            return record;
          },
          () => {
            sdkBusy = false;
            return undefined;
          },
        );
      } catch {
        sdkBusy = false;
      }
    };

    const PanelView = (props: {
      sessionID: string;
      presentation?: "panel" | "fullscreen";
    }) => {
      const childID = props.sessionID;
      let disposed = false;
      let attempt:
        | {
            controller: AbortController;
            timer: ReturnType<typeof setTimeout>;
            invalidate: () => void;
          }
        | undefined;
      let ctrlDPending = false;
      let ctrlDGeneration = 0;
      const active = () => {
        if (!setupActive || disposed) return false;
        const route = context.ui.router.current?.();
        const panel = context.ui.panel?.current?.();
        return (
          route?.type === "session" &&
          route.sessionID === childID &&
          panel?.name === panelName &&
          panel.sessionID === childID
        );
      };
      const cancel = () => {
        if (!attempt) return;
        const old = attempt;
        attempt = undefined;
        cancelPanelAttempts.delete(cancel);
        clearTimeout(old.timer);
        old.invalidate();
        old.controller.abort();
      };
      createEffect(() => {
        if (!active()) {
          cancel();
          ctrlDPending = false;
        }
      });
      onCleanup(() => {
        disposed = true;
        cancel();
        ctrlDPending = false;
      });
      if (typeof context.keymap?.layer === "function") {
        context.keymap.layer(() => ({
          mode: "base",
          commands: [
            {
              bind: "escape",
              run: () => {
                if (!validID(childID) || !active()) return false;
                if (attempt) return;
                let first: Link | undefined;
                try {
                  const cached = cache(childID);
                  if (cached !== undefined) {
                    first = snapshot(cached, childID);
                    if (first?.parentID === undefined) return false;
                  }
                } catch {
                  return false;
                }
                const controller = new AbortController();
                let invalidate!: () => void;
                const invalidated = new Promise<undefined>((resolve) => {
                  invalidate = () => resolve(undefined);
                });
                const deadline = performance.now() + escapeDeadline;
                const current = {
                  controller,
                  invalidate,
                  timer: setTimeout(cancel, escapeDeadline),
                };
                attempt = current;
                cancelPanelAttempts.add(cancel);
                const stillActive = () =>
                  attempt === current &&
                  performance.now() < deadline &&
                  active();
                void (async () => {
                  try {
                    const visited = new Set<string>();
                    const links = new Map<string, Link>();
                    let id: string | undefined = childID;
                    while (id !== undefined) {
                      if (
                        !stillActive() ||
                        !validID(id) ||
                        visited.has(id) ||
                        visited.size >= ancestryLimit
                      )
                        return;
                      visited.add(id);
                      let link = id === childID ? first : undefined;
                      if (!link) {
                        let record: unknown =
                          id === childID ? undefined : cache(id);
                        if (record === undefined) {
                          const request = fetchLink(id, controller.signal);
                          if (!request) return;
                          record = await Promise.race([request, invalidated]);
                          if (!stillActive()) return;
                        }
                        link = snapshot(record, id);
                        if (!link) return;
                      }
                      links.set(id, link);
                      id = link.parentID;
                    }
                    const destination = links.get(childID)?.parentID;
                    if (destination === undefined) return;
                    const nested =
                      links.get(destination)?.parentID !== undefined;
                    // Even a cache-only walk should navigate outside the key handler.
                    await Promise.resolve();
                    if (!stillActive()) return;
                    for (const link of links.values()) {
                      const cached = cache(link.id);
                      if (cached === undefined) continue;
                      const latest = snapshot(cached, link.id);
                      if (!latest || latest.parentID !== link.parentID) return;
                    }
                    if (!stillActive()) return;
                    // Navigation can synchronously dispose the old view, but not our setup lifetime check.
                    context.ui.router.navigate({
                      type: "session",
                      sessionID: destination,
                    });
                    const route = context.ui.router.current?.();
                    if (
                      nested &&
                      setupActive &&
                      route?.type === "session" &&
                      route.sessionID === destination
                    ) {
                      context.ui.panel?.open?.(panelName, {
                        presentation: "panel",
                      });
                    }
                  } catch {
                    /* Lookup or navigation errors are not shown; a panel-open failure cannot undo navigation. */
                  } finally {
                    if (attempt === current) cancel();
                  }
                })();
              },
            },
            {
              bind: "ctrl+d",
              run: () => {
                if (!validID(childID) || !active()) return false;
                if (ctrlDPending) return true;
                // Synchronous consumption decision: a consumed invocation never returns
                // false or a Promise that resolves to false, so the host never falls
                // through to global exit. The interrupt itself fires asynchronously.
                let link: Link | undefined;
                try {
                  const cached = cache(childID);
                  if (cached !== undefined) link = snapshot(cached, childID);
                } catch {
                  /* Treat cache errors as unknown ancestry; fall through to validation. */
                }
                if (link !== undefined) {
                  // Cached ancestry is known. A root (or self-parent) is not a child:
                  // return false so normal host dispatch continues.
                  if (!link.parentID || link.parentID === childID) return false;
                  // Confirmed cached child: interrupt that childID directly.
                  const generation = ++ctrlDGeneration;
                  ctrlDPending = true;
                  const clear = () => {
                    if (ctrlDGeneration === generation) ctrlDPending = false;
                  };
                  void (async () => {
                    try {
                      if (!active()) {
                        clear();
                        return;
                      }
                      if (!context.client.session?.interrupt) {
                        clear();
                        return;
                      }
                      try {
                        await context.client.session.interrupt({
                          sessionID: childID,
                        });
                      } catch {
                        /* Not reported as successful; retryable. */
                      }
                      if (!active()) {
                        clear();
                        return;
                      }
                    } finally {
                      clear();
                    }
                  })();
                  return true;
                }
                // Unknown ancestry: consume synchronously, resolve via session.get,
                // interrupt only a validated child while the same panel and route remain.
                const generation = ++ctrlDGeneration;
                ctrlDPending = true;
                const clear = () => {
                  if (ctrlDGeneration === generation) ctrlDPending = false;
                };
                void (async () => {
                  try {
                    if (!active()) {
                      clear();
                      return;
                    }
                    let record: unknown;
                    try {
                      record = await context.client.session.get({
                        sessionID: childID,
                      });
                    } catch {
                      clear();
                      return;
                    }
                    if (!active()) {
                      clear();
                      return;
                    }
                    link = snapshot(record, childID);
                    if (!link) {
                      clear();
                      return;
                    }
                    if (!link.parentID || link.parentID === childID) {
                      clear();
                      return;
                    }
                    if (!active()) {
                      clear();
                      return;
                    }
                    if (!context.client.session?.interrupt) {
                      clear();
                      return;
                    }
                    try {
                      await context.client.session.interrupt({
                        sessionID: childID,
                      });
                    } catch {
                      /* Not reported as successful; retryable. */
                    }
                    if (!active()) {
                      clear();
                      return;
                    }
                  } finally {
                    clear();
                  }
                })();
                return true;
              },
            },
          ],
        }));
      }
      return (
        <scrollbox
          height="100%"
          width="100%"
          flexGrow={1}
          minHeight={0}
          horizontalScrollbarOptions={{ visible: false }}
          verticalScrollbarOptions={{
            position: "absolute",
            right: 0,
            top: 0,
            width: 1,
            height: "100%",
            trackOptions: {
              backgroundColor:
                props.presentation === "fullscreen"
                  ? theme.background?.base
                  : (theme.background?.raised?.base ?? theme.background?.base),
              foregroundColor: theme.scrollbar?.base ?? theme.text.muted,
            },
          }}
        >
          <box flexShrink={0} paddingRight={1}>
            <SubagentList
              sessionID={childID}
              presentation={() => props.presentation}
            />
          </box>
        </scrollbox>
      );
    };
    const unregisterSidebar = context.ui.slot({
      append: "sidebar.content",
      render: (props) => untrack(() => SubagentList(props, () => "panel")),
    });
    const unregisterPanel =
      typeof context.ui.panel?.open === "function"
        ? context.ui.slot({
            append: "session.panel",
            render: (props) => (
              <Show keyed when={props.name === panelName && props.sessionID}>
                {(sessionID) =>
                  untrack(() =>
                    PanelView({
                      sessionID,
                      get presentation() {
                        return props.presentation;
                      },
                    }),
                  )
                }
              </Show>
            ),
          })
        : undefined;
    return () => {
      setupActive = false;
      for (const cancel of cancelLists) cancel();
      for (const cancel of cancelPanelAttempts) cancel();
      unregisterPanel?.();
      unregisterSidebar();
    };
  },
});
