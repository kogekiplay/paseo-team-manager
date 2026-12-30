import assert from "node:assert/strict";
import { test } from "node:test";
import { sampleWorkspace } from "./helpers/samples.ts";
import { settle, byAccessibility, byText, collectNodesByPredicate, findNodeByTestId, input, press, textContent } from "./helpers/renderer.ts";

type Name = keyof ReturnType<typeof sampleWorkspace>["samples"];
for (const name of Object.keys(sampleWorkspace().samples) as Name[]) {
  test(name + " mounts, responds and disposes", async () => {
    const { clock, renderer, samples, opened, subscriptions, directorySubscriptions, rpcCalls } = sampleWorkspace();
    const [file, props] = samples[name];
    const component = renderer.load<Record<string, (props: object) => unknown>>(file + ".tsx")[name];
    const view = renderer.mount<object>(component, props);
    try {
      for (let i = 0; i < 4; i++) {
        await settle();
        assert.ok(view.tree);
      }
      const button = (label: string) => collectNodesByPredicate(view.tree,
        node => typeof node.props.onPress === "function" && textContent(node) === label)[0];
      const byId = (id: string) => findNodeByTestId(view.tree, id);
      switch (name) {
        case "SwarmDashboardPanel":
          assert.ok(subscriptions.size > 0);
          assert.ok(directorySubscriptions.size > 0);
          press(button("dashboard.tabGraph"));
          assert.ok(byId("swarm-graph-root"));
          view.rerender({ revision: 2, params: { ...samples.SwarmDashboardPanel[1].params, taskId: "task" } });
          await settle();
          assert.ok(clock.delays.includes(2400), "Expected dashboard task highlight");
          break;
        case "TeamWorkspacePanel": {
          const calls = rpcCalls.filter(key => key === "team.workspace_state").length;
          press(button("panel.refreshAction"));
          await settle();
          assert.ok(rpcCalls.filter(key => key === "team.workspace_state").length > calls);
          const refreshed = rpcCalls.filter(key => key === "team.workspace_state").length;
          view.rerender({ revision: 2 });
          assert.ok(clock.delays.includes(250), JSON.stringify(clock.delays));
          clock.advance(249);
          assert.equal(rpcCalls.filter(key => key === "team.workspace_state").length, refreshed);
          clock.advance(1);
          await settle();
          assert.equal(rpcCalls.filter(key => key === "team.workspace_state").length, refreshed + 1);
          assert.ok(clock.delays.includes(29_750), JSON.stringify(clock.delays));
          const renders = renderer.renders.get("TeamPanelView")!;
          clock.advance(29_750);
          assert.ok(renderer.renders.get("TeamPanelView")! > renders);
          assert.ok(clock.delays.includes(30_000));
          // Unmount with both the next countdown tick and a refresh pending.
          view.rerender({ revision: 3 });
          assert.ok(clock.delays.includes(250));
          break;
        }
        case "SwarmPanelSection":
          press(button("panel.openDashboardAction"));
          assert.deepEqual(opened, ["dashboard"]);
          break;
        case "TeamSettingsScreen": {
          const general = () => byAccessibility(view.tree, { accessibilityRole: "tab" })
            .find(node => textContent(node) === "settings.tabs.general");
          press(general()!);
          assert.deepEqual(general()?.props.accessibilityState, { selected: true });
          break;
        }
        case "SwarmMembersView":
          press(byId("swarm-member-open-worker"));
          assert.deepEqual(opened, ["worker"]);
          break;
        case "SwarmGraph": {
          const active = () => byId("swarm-graph-filter-active-only");
          const previous = active()?.props.accessibilityState;
          press(active());
          assert.notDeepEqual(active()?.props.accessibilityState, previous);
          break;
        }
        case "SwarmMessageBoard": {
          input(byId("swarm-message-board-search-input"), "review");
          press(byId("swarm-message-board-search-clear"));
          assert.equal(byId("swarm-message-board-search-input")?.props.value, "");
          const card = "board-message-card-note";
          for (const id of ["swarm-message-board-list", card]) {
            const layout = byId(id)?.props.onLayout;
            assert.ok(typeof layout === "function");
            layout({ nativeEvent: { layout: { y: 50 } } });
          }
          const normal = byId(card)?.props.style;
          const jump = (nonce: number) => view.rerender({ jumpRequest: { kind: "message", revision: 1, nonce } });
          jump(1);
          assert.notDeepEqual(byId(card)?.props.style, normal);
          assert.ok(clock.delays.includes(2400));
          clock.advance(2400);
          assert.deepEqual(byId(card)?.props.style, normal);
          jump(2);
          assert.ok(clock.delays.includes(2400));
          // A fresh scope has no measured list or card offsets yet.
          view.rerender({ scopeKey: "unmeasured", jumpRequest: { kind: "message", revision: 1, nonce: 3 } });
          assert.ok(clock.delays.includes(600), "Expected pending message scroll retry");
          break;
        }
        case "MemberEditorModal":
          assert.ok(byText(view.tree, "memberModal.cancelAction").length);
          press(button("memberModal.cancelAction"));
          assert.deepEqual(opened, ["close"]);
          break;
      }
      clock.advance(100);
      await settle();
      assert.ok(view.tree);
      assert.ok(renderer.renders.get(name));
    } finally {
      view.unmount();
    }
    await settle();
    assert.equal(renderer.subscriptions.size + subscriptions.size, 0);
    assert.equal(directorySubscriptions.size, 0);
    assert.equal(clock.size, 0);
  });
}

test("memo respects context and subscription changes and cleans up on removal", () => {
  const { renderer, clock } = sampleWorkspace();
  const { react } = renderer;
  const context = react.createContext("initial");
  let value = 0;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const Counter = react.memo(function Counter() {
    const prefix = react.useContext(context);
    const snapshot = react.useSyncExternalStore(subscribe, () => value);
    react.useEffect(() => {
      const timer = clock.globals.setTimeout(() => {
        value++;
        for (const listener of listeners) listener();
      }, 50);
      return () => clock.globals.clearTimeout(timer);
    }, [prefix]);
    return react.createElement("Text", {}, prefix + snapshot);
  });
  const view = renderer.mount(({ prefix, show }) =>
    react.createElement(context.Provider, { value: prefix }, show && react.createElement(Counter, {})),
    { prefix: "count", show: true });
  assert.equal(textContent(view.rerender({})), "count0");
  assert.equal(renderer.renders.get("Counter"), 1);
  clock.advance(50);
  assert.equal(textContent(view.tree), "count1");
  assert.equal(textContent(view.rerender({ prefix: "total" })), "total1");
  assert.equal(renderer.renders.get("Counter"), 3);
  assert.equal(clock.size, 1);
  view.rerender({ show: false });
  assert.equal(clock.size + listeners.size, 0);
  view.unmount();
});
