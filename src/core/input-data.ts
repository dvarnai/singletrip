// Inspect data fields only. Inputs may contain aliases, cycles, getters or
// user-defined iterators, none of which should run during validation.
export function* inputData(value: unknown, seen = new Set<object>()): Generator {
  const pending = [value];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null) {
      yield current;
      continue;
    }
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);
    yield current;
    const proto: unknown = Object.getPrototypeOf(current);
    if (proto !== null && proto !== Object.prototype && !Array.isArray(current)) {
      continue;
    }
    for (const key of Reflect.ownKeys(current)) {
      const field = Object.getOwnPropertyDescriptor(current, key);
      if (field && "value" in field) {
        pending.push(field.value);
      }
    }
  }
}
