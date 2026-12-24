function freezeNested(value: unknown) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value))
    return

  Object.freeze(value)

  for (const child of Object.values(value))
    freezeNested(child)
}

export function frozenSnapshot<T>(value: T): T {
  const copy = structuredClone(value)

  freezeNested(copy)

  return copy
}
