import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compareBy, compareFields, compareProps, createKeeper } from "../stable-data.ts";

function keepBoth<Value>(first: Value, second: Value, ignoredFields?: readonly string[]) {
  const keep = createKeeper<Value>(ignoredFields && new Set(ignoredFields));
  return [keep(first), keep(second)] as const;
}

const createTask = (taskId: string, title = taskId) => ({ taskId, title, dependsOn: ["root"], seat: { count: 1 } });

describe("createKeeper", () => {
  it("returns the first value as it is", () => {
    const value = { tasks: [createTask("a")] };
    assert.equal(createKeeper()(value), value);
  });

  it("returns the value before when the new one says the same", () => {
    const create = () => ({
      status: "active",
      nothing: null,
      missing: undefined,
      tasks: [createTask("a"), createTask("b")],
      titles: new Map([["agent", { title: "Backend" }]]),
      ids: new Set(["a", "b"]),
      nested: [[1, 2], [3]],
    });
    const [first, second] = keepBoth(create(), create());
    assert.equal(second, first);
  });

  it("keeps every part that has not changed", () => {
    const [first, second] = keepBoth(
      { tasks: [createTask("a"), createTask("b")], counts: { done: 1 } },
      { tasks: [createTask("a"), createTask("b", "New title")], counts: { done: 1 } },
    );
    assert.notEqual(second, first);
    assert.notEqual(second.tasks, first.tasks);
    assert.equal(second.tasks[0], first.tasks[0]);
    assert.notEqual(second.tasks[1], first.tasks[1]);
    assert.equal(second.tasks[1]!.seat, first.tasks[1]!.seat);
    assert.equal(second.counts, first.counts);
    assert.deepEqual(second.tasks[1], createTask("b", "New title"));
  });

  it("finds an item by its ID after it has moved", () => {
    const samples = [
      { seq: 1 }, { claimId: "1" }, { messageId: "1" }, { workerId: "1" }, { agentId: "1" }, { taskId: "1" }, { id: "1" },
      { contractKey: "api", version: 1 }, { path: "a.ts", taskId: "1" }, { fromAgentId: "a", toAgentId: "b" },
      { key: "1" }, { edgeId: "1" }, { roleId: "1" },
    ];
    for (const sample of samples) {
      const create = () => ({ ...sample, text: "same" });
      const other = Object.fromEntries(Object.keys(sample).map((name) => [name, "other"]));
      const [first, second] = keepBoth<object[]>([other, create()], [create()]);
      assert.equal(second[0], first[1], Object.keys(sample).join());
      const [before, after] = keepBoth<object[]>([create()], [{ ...other }, create()]);
      assert.equal(after[1], before[0], Object.keys(sample).join());
    }
  });

  it("does not take two items with a common owner for the same one", () => {
    const [, second] = keepBoth(
      [{ agentId: "a", taskId: "1", status: "idle" }],
      [{ agentId: "b", taskId: "1", status: "idle" }],
    );
    assert.deepEqual(second, [{ agentId: "b", taskId: "1", status: "idle" }]);
  });

  it("always says the same as the new value", () => {
    const pairs: [unknown, unknown][] = [
      [[1, 2, 3], [1, 2]],
      [[1, 2], [1, 2, 3]],
      [{ a: 1, b: 2 }, { a: 1 }],
      [{ a: undefined }, { b: undefined }],
      [{ a: undefined }, {}],
      [new Map([["a", 1], ["b", 2]]), new Map([["b", 2], ["a", 1]])],
      [new Map([["a", 1]]), new Map([["a", 2]])],
      [new Set(["a", "b"]), new Set(["b", "a"])],
      [new Set(["a"]), new Set(["a", "b"])],
      [[], {}], [{}, []], [{}, new Map()], [new Map(), new Set()], [new Set(), []], [null, {}], [{}, null], ["a", { a: 1 }],
      [[createTask("a"), createTask("b")], [createTask("b"), createTask("a")]],
      [[createTask("a"), createTask("a", "Twice")], [createTask("a", "Twice")]],
    ];
    for (const [first, second] of pairs) {
      const [, kept] = keepBoth(first, second);
      assert.deepEqual(kept, second);
      assert.equal(kept instanceof Map && [...kept.keys()].join(), second instanceof Map && [...second.keys()].join());
      assert.equal(kept instanceof Set && [...kept].join(), second instanceof Set && [...second].join());
    }
  });

  it("compares functions and class instances by reference", () => {
    const date = new Date(0);
    const run = () => {};
    const [first, second] = keepBoth({ date, run }, { date, run });
    assert.equal(second, first);
    const [, changed] = keepBoth({ date, run }, { date: new Date(0), run: () => {} });
    assert.notEqual(changed.date, date);
    assert.notEqual(changed.run, run);
  });

  it("keeps an object that a value contains twice as one object", () => {
    const create = (title: string) => {
      const task = createTask("a", title);
      return { tasks: [task], byId: new Map([["a", task]]) };
    };
    const [first, second] = keepBoth(create("Old"), create("New"));
    assert.notEqual(second.tasks[0], first.tasks[0]);
    assert.equal(second.byId.get("a"), second.tasks[0]);
    const [, same] = keepBoth({ ...create("Old"), count: 1 }, { ...create("Old"), count: 2 });
    assert.equal(same.byId.get("a"), same.tasks[0]);
  });

  it("does not count an ignored field as a change", () => {
    const create = (atMs: number, count: number) => ({ watchdog: { atMs, count } });
    const [first, second] = keepBoth(create(1, 0), create(2, 0), ["atMs"]);
    assert.equal(second, first);
    const [, changed] = keepBoth(create(1, 0), create(2, 1), ["atMs"]);
    assert.deepEqual(changed, create(2, 1));
  });

  it("follows a value through several changes", () => {
    const keep = createKeeper<{ taskId: string; title: string }[]>();
    const original = [createTask("a")];
    keep(original);
    const second = keep([createTask("a", "New")]);
    const third = keep([createTask("a", "New"), createTask("b")]);
    assert.equal(third[0], second[0]);
    assert.deepEqual(keep(original), [createTask("a")]);
    assert.deepEqual(keep([createTask("b")]), [createTask("b")]);
  });
});

describe("compareFields", () => {
  const isSame = compareFields(["tasks", "status"]);
  const tasks = ["a"];

  it("goes by the listed fields only", () => {
    const run = { tasks, status: "active", revision: 1 };
    const next = { ...run, revision: 2 };
    assert.ok(isSame(run, next));
    assert.ok(!isSame(run, { ...run, status: "stopped" }));
    assert.ok(!isSame(run, { ...run, tasks: ["a"] }));
    assert.ok(!isSame(run, { tasks }));
  });

  it("tells a value that is missing from one without any of the fields", () => {
    assert.ok(isSame(null, null));
    assert.ok(isSame(undefined, null));
    assert.ok(!isSame(null, {}));
    assert.ok(!isSame({}, null));
  });
});

describe("compareProps", () => {
  interface Props {
    readonly board: { readonly tasks: readonly string[]; readonly revision: number } | null;
    readonly count?: number;
  }
  const isSame = compareProps<Props>({ board: compareBy((board) => board?.tasks ?? [null]) });
  const tasks = ["a", "b"];

  it("goes by what the reader lists of a prop, item by item", () => {
    assert.ok(isSame({ board: { tasks, revision: 1 } }, { board: { tasks: [...tasks], revision: 2 } }));
    assert.ok(!isSame({ board: { tasks, revision: 1 } }, { board: { tasks: ["a"], revision: 1 } }));
    assert.ok(!isSame({ board: { tasks, revision: 1 } }, { board: { tasks: ["b", "a"], revision: 1 } }));
    assert.ok(!isSame({ board: { tasks, revision: 1 } }, { board: null }));
    assert.ok(!isSame({ board: null }, { board: { tasks, revision: 1 } }));
    assert.ok(isSame({ board: null }, { board: null }));
  });

  it("compares every other prop by reference, also one that is missing", () => {
    assert.ok(!isSame({ board: null, count: 1 }, { board: null, count: 2 }));
    assert.ok(!isSame({ board: null, count: 1 }, { board: null }));
    assert.ok(!isSame({ board: null }, { board: null, count: 1 }));
    assert.ok(isSame({ board: null, count: 1 }, { board: null, count: 1 }));
  });

  it("can stand in for a prop that is itself a set of props", () => {
    const isSamePanel = compareProps<{ readonly left: Props; readonly title: string }>({ left: isSame });
    const left = { board: { tasks, revision: 1 } };
    assert.ok(isSamePanel({ left, title: "a" }, { left: { board: { tasks, revision: 2 } }, title: "a" }));
    assert.ok(!isSamePanel({ left, title: "a" }, { left: { board: { tasks: [], revision: 1 } }, title: "a" }));
    assert.ok(!isSamePanel({ left, title: "a" }, { left, title: "b" }));
  });
});
