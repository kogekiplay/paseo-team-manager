// The server answers with new objects every time, also where nothing has changed. These helpers
// keep the earlier objects in that case, so that a memoized view can compare by reference.

type Fields = Readonly<Record<string, unknown>>;

/** What tells the items of a list apart. The first group that an item has in full counts. */
const ID_FIELDS: readonly (readonly string[])[] = [
  ["key"],
  ["seq"],
  ["claimId"],
  ["messageId"],
  ["workerId"],
  ["agentId"],
  ["contractKey", "version"],
  ["path", "taskId"],
  ["taskId"],
  ["fromAgentId", "toAgentId"],
  ["edgeId"],
  ["id"],
  ["roleId"],
];

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isPlainObject(value: object): value is Fields {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function readId(item: unknown): string | null {
  if (!isObject(item)) return null;
  const fields = item as Fields;
  const names = ID_FIELDS.find((group) =>
    group.every((name) => fields[name] != null),
  );
  return names
    ? names.map((name) => `${name}:${String(fields[name])}`).join(" ")
    : null;
}

function hasSameItems(
  prev: readonly unknown[],
  next: readonly unknown[],
): boolean {
  return (
    prev.length === next.length &&
    next.every((item, index) => Object.is(item, prev[index]))
  );
}

/**
 * Returns a function that takes one value after another. It answers with the value
 * before where the new one says the same, and otherwise with the new one, in which
 * every part that still says the same is the object from before.
 *
 * - Items of a list are matched by their ID, so they keep their object when they move.
 * - An object that a value contains twice stays one object.
 * - Fields in `ignoredFields` can differ and the object still counts as the same.
 */
export function createKeeper<Value>(
  ignoredFields?: ReadonlySet<string>,
): (next: Value) => Value {
  const keptByObject = new WeakMap<object, unknown>();
  let latest: unknown;

  function keepList(prev: readonly unknown[], next: readonly unknown[]) {
    let prevById: Map<string | null, unknown> | undefined;
    const kept = next.map((item, index) => {
      let match = prev[index];
      if (Object.is(item, match)) return item;
      const id = readId(item);
      if (id !== null && id !== readId(match)) {
        prevById ??= new Map(prev.map((entry) => [readId(entry), entry]));
        match = prevById.get(id);
      }
      return keep(match, item);
    });
    return hasSameItems(prev, kept) ? prev : kept;
  }

  function keepFields(prev: Fields, next: Fields) {
    const names = Object.keys(next);
    let isSame = names.length === Object.keys(prev).length;
    const kept = names.map((name) => {
      const value = keep(prev[name], next[name]);
      if (
        !Object.hasOwn(prev, name) ||
        (!Object.is(value, prev[name]) && !ignoredFields?.has(name))
      ) {
        isSame = false;
      }
      return [name, value] as const;
    });
    return isSame ? prev : Object.fromEntries(kept);
  }

  function keepMap(
    prev: ReadonlyMap<unknown, unknown>,
    next: ReadonlyMap<unknown, unknown>,
  ) {
    const kept = new Map(
      [...next].map(([key, value]) => [key, keep(prev.get(key), value)]),
    );
    return hasSameItems([...prev.keys()], [...kept.keys()]) &&
      hasSameItems([...prev.values()], [...kept.values()])
      ? prev
      : kept;
  }

  function keepObject(prev: object, next: object): unknown {
    if (Array.isArray(next)) {
      return Array.isArray(prev) ? keepList(prev, next) : next;
    }
    if (next instanceof Map) {
      return prev instanceof Map ? keepMap(prev, next) : next;
    }
    if (next instanceof Set) {
      return prev instanceof Set && hasSameItems([...prev], [...next])
        ? prev
        : next;
    }
    return isPlainObject(prev) && isPlainObject(next)
      ? keepFields(prev, next)
      : next;
  }

  function keep(prev: unknown, next: unknown): unknown {
    if (Object.is(prev, next) || !isObject(next)) return next;
    let kept = keptByObject.get(next);
    if (kept === undefined) {
      kept = isObject(prev) ? keepObject(prev, next) : next;
      keptByObject.set(next, kept);
    }
    return kept;
  }

  return (next) => {
    latest = keep(latest, next);
    return latest as Value;
  };
}

type IsSame<Value> = (prev: Value, next: Value) => boolean;

/** Compares two values by what `read` lists of each: the parts that a view shows. */
export function compareBy<Value>(
  read: (value: Value) => readonly unknown[],
): IsSame<Value> {
  return (prev, next) =>
    Object.is(prev, next) || hasSameItems(read(prev), read(next));
}

/**
 * Compares two objects by the fields in `names` only. Give the prop a `Pick` type from the
 * same list, and the view can't read a field that the comparison leaves out.
 */
export function compareFields<Name extends PropertyKey>(
  names: readonly Name[],
): IsSame<{ readonly [Field in Name]?: unknown } | null | undefined> {
  return compareBy((value) => (value ? names.map((name) => value[name]) : []));
}

/**
 * A comparison for `memo`. Props are equal when each of them is the same reference, or
 * equal by its own entry in `comparisons`. Such an entry has to cover everything that the
 * view reads of the prop: what it leaves out can change without the view showing it.
 */
export function compareProps<Props extends object>(comparisons: {
  readonly [Name in keyof Props]?: IsSame<Props[Name]>;
}): IsSame<Readonly<Props>> {
  return (prev, next) => {
    const names = new Set([...Object.keys(prev), ...Object.keys(next)]);
    return ([...names] as (keyof Props)[]).every((name) => {
      const isSame: IsSame<Props[typeof name]> = comparisons[name] ?? Object.is;
      return isSame(prev[name], next[name]);
    });
  };
}
