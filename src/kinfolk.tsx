import React, {
  createContext as createReactContext,
  useState,
  useEffect,
  useContext,
  useCallback,
  useMemo,
  useSyncExternalStore,
  type Context,
  type DependencyList,
  type ReactNode,
} from 'react'

const atomType = Symbol('atom')
const selectorType = Symbol('selector')
declare const atomValue: unique symbol

export interface Atom<T> {
  (): T
  label?: string
  readonly [atomType]: true
  readonly [atomValue]?: (value: T) => T
}

export interface Selector<T, A = void> {
  (...args: SelectorArgs<A>): T
  label?: string
  readonly [selectorType]: true
}

type SelectorArgs<A> = undefined extends A ? [arg?: A] : [arg: A]
type SelectorFn = (arg: never) => unknown
type SelectorArgument<F extends SelectorFn> =
  Parameters<F> extends [] ? void : Parameters<F>[0]
type Readable = (() => unknown) &
  ({ readonly [atomType]: true } | { readonly [selectorType]: true })

export type Update<T> = T | ((state: T) => T)
export interface AtomOptions {
  label?: string
}
export interface SelectorOptions<T> extends AtomOptions {
  equal?: (previous: T, next: T) => boolean
  persist?: boolean
}
export type UseSelectorOptions<T> = Omit<SelectorOptions<T>, 'persist'>
export interface ProviderProps {
  store?: Store
  children?: ReactNode
}

// Each store contains differently typed references. Values are erased only here,
// and restored at the public boundary associated with the same reference.
type Ref = { label?: string }
type SelectorRef = Ref & { readonly [selectorType]: true }
type AtomMeta = { kind: 'atom'; initialState: unknown }
type SelectorMeta = {
  kind: 'selector'
  selectorFn: (arg: unknown) => unknown
  equal: (previous: unknown, next: unknown) => boolean
  persist: boolean
}
type Meta = AtomMeta | SelectorMeta
type Input = { atomRef: Ref; arg: unknown; value: unknown }
type Memo = { value: unknown; inputs: Input[] }
type Result = Memo | { error: unknown; inputs: Input[] }
type Read = (ref: Ref, arg: unknown) => Result
type CommonState = {
  listeners: Set<() => void>
  parents: Set<Ref>
  children: Set<Ref>
  label: string
}
type AtomState = CommonState & { kind: 'atom'; state: unknown }
type SelectorState = CommonState & SelectorMeta & { memo: Map<unknown, Memo> }
type State = AtomState | SelectorState
class AtomStates extends Map<Ref, State> {
  readonly pending = new WeakMap<Ref, SelectorState>()
}
type ContextState = { atomStates: AtomStates; serverAtomStates: AtomStates }
type KinfolkContext = Context<ContextState | undefined>
type Getter = (ref: Ref, arg?: unknown) => unknown

export interface Store {
  /** Internal maps exposed for debugging, not a stable public API. */
  atomMetas: WeakMap<object, Meta>
  atomStates: AtomStates
  get<R extends Readable>(ref: R): ReturnType<R>
  get<T, A>(ref: Selector<T, A>, arg: A): T
  set<T>(ref: Atom<T>, value: Update<T>): void
  clearCache<T, A>(ref: Selector<T, A>, ...args: [] | [arg: A]): void
  debug(): Record<string, unknown> & { __selectors: Record<string, unknown> }
}

const atomMetas = new WeakMap<object, Meta>()
let atomLabel = 0
let selectorLabel = 0
let currentGet: Getter = () => {
  throw new Error('Atoms can only be read in selectors')
}

function withGetter<T>(get: Getter, fn: () => T): T {
  const previousGet = currentGet
  currentGet = get
  try {
    return fn()
  } finally {
    currentGet = previousGet
  }
}

function evaluateSelectorFn(
  read: Read,
  atom: SelectorState,
  arg: unknown,
): Result {
  const inputs: Input[] = []
  const seen = new Map<Ref, Set<unknown>>()
  function record(input: Input) {
    let args = seen.get(input.atomRef)
    if (!args) {
      args = new Set()
      seen.set(input.atomRef, args)
    }
    if (!args.has(input.arg)) {
      args.add(input.arg)
      inputs.push(input)
    }
  }
  const get: Getter = (atomRef, arg) => {
    const result = read(atomRef, arg)
    if ('error' in result) {
      // A caller that catches the error depends on the reads before the throw.
      result.inputs.forEach(record)
      throw result.error
    }
    record({ atomRef, arg, value: result.value })
    return result.value
  }
  try {
    const value = withGetter(get, () => atom.selectorFn(arg))
    return { value, inputs }
  } catch (error) {
    return { error, inputs }
  }
}

export function createContext() {
  const KinfolkContext = createReactContext<ContextState | undefined>(undefined)
  return {
    atom,
    selector,
    Provider: createProvider(KinfolkContext),
    useSelector: createUseSelector(KinfolkContext),
    useSetter: createUseSetter(KinfolkContext),
    useReducer: createUseReducer(KinfolkContext),
  }
}

export const { Provider, useSelector, useSetter, useReducer } = createContext()

function createProvider(KinfolkContext: KinfolkContext) {
  return function Provider({ store, children }: ProviderProps) {
    const [defaultStore] = useState(createStore)
    const { atomStates } = store ?? defaultStore
    // Suspense boundaries may hydrate after the live store has already changed.
    const value = useMemo(
      () => ({ atomStates, serverAtomStates: snapshotAtoms(atomStates) }),
      [atomStates],
    )
    return (
      <KinfolkContext.Provider value={value}>
        {children}
      </KinfolkContext.Provider>
    )
  }
}

function snapshotAtoms(atomStates: AtomStates): AtomStates {
  const snapshot = new AtomStates()
  for (const [ref, atom] of atomStates) {
    if (atom.kind === 'atom') {
      snapshot.set(ref, {
        ...atom,
        listeners: new Set(),
        parents: new Set(),
        children: new Set(),
      })
    }
  }
  return snapshot
}

export function atom<T>(initialState: T, { label }: AtomOptions = {}): Atom<T> {
  const atomRef: Atom<T> = Object.assign(() => currentGet(atomRef) as T, {
    [atomType]: true as const,
  })
  if (label) atomRef.label = label
  atomMetas.set(atomRef, { kind: 'atom', initialState })
  return atomRef
}

export function selector<F extends SelectorFn>(
  selectorFn: F,
  { label, equal, persist = true }: SelectorOptions<ReturnType<F>> = {},
): Selector<ReturnType<F>, SelectorArgument<F>> {
  type T = ReturnType<F>
  type A = SelectorArgument<F>
  const selectorRef: Selector<T, A> = Object.assign(
    (...[arg]: SelectorArgs<A>) => currentGet(selectorRef, arg) as T,
    { [selectorType]: true as const },
  )
  if (label) selectorRef.label = label
  atomMetas.set(selectorRef, {
    kind: 'selector',
    selectorFn: (arg) => selectorFn(arg as never),
    equal: equal ? (a, b) => equal(a as T, b as T) : shallowEqual,
    persist,
  })
  return selectorRef
}

function getAtom(atomStates: AtomStates, atomRef: Ref): State {
  const existing = atomStates.get(atomRef) || atomStates.pending.get(atomRef)
  if (existing) return existing
  const meta = atomMetas.get(atomRef)
  if (!meta) throw new Error('Expected a Kinfolk atom or selector')
  const common: CommonState = {
    listeners: new Set(),
    parents: new Set(),
    children: new Set(),
    label:
      atomRef.label ||
      (meta.kind === 'selector'
        ? `selector${++selectorLabel}`
        : `atom${++atomLabel}`),
  }
  const state: State =
    meta.kind === 'atom'
      ? { ...common, kind: 'atom', state: meta.initialState }
      : { ...common, ...meta, memo: new Map() }
  // React may discard this render before subscribing. Keep its selector cache weak.
  if (state.kind === 'selector' && !state.persist)
    atomStates.pending.set(atomRef, state)
  else atomStates.set(atomRef, state)
  return state
}

function dispose(atomStates: AtomStates, atomRef: Ref) {
  const atom = getAtom(atomStates, atomRef)
  if (
    atom.kind === 'selector' &&
    atom.listeners.size === 0 &&
    atom.children.size === 0
  ) {
    if (!atom.persist) {
      atomStates.delete(atomRef)
      atomStates.pending.delete(atomRef)
    }
    for (const parentAtomRef of atom.parents) {
      getAtom(atomStates, parentAtomRef).children.delete(atomRef)
      dispose(atomStates, parentAtomRef)
    }
  }
}

function getSnapshot(
  atomStates: AtomStates,
  atomRef: Ref,
  arg?: unknown,
): unknown {
  // Share validation across branches, but never across independent store reads.
  const checked = new Map<Ref, Map<unknown, Result>>()
  const read: Read = (ref, key) => {
    let entries = checked.get(ref)
    if (!entries) {
      entries = new Map()
      checked.set(ref, entries)
    }
    const cached = entries.get(key)
    if (cached) return cached
    const atom = getAtom(atomStates, ref)
    const result =
      atom.kind === 'atom'
        ? { value: atom.state, inputs: [] }
        : readSelector(atomStates, ref, atom, key, read)
    entries.set(key, result)
    return result
  }
  const result = read(atomRef, arg)
  if ('error' in result) throw result.error
  return result.value
}

function readSelector(
  atomStates: AtomStates,
  atomRef: Ref,
  atom: SelectorState,
  arg: unknown,
  read: Read,
): Result {
  const memo = atom.memo.get(arg)
  if (memo && !isDirty(read, memo.inputs)) return memo
  const next = evaluateSelectorFn(read, atom, arg)
  if ('error' in next) return next
  if (memo && atom.equal(memo.value, next.value)) next.value = memo.value
  atom.memo.set(arg, next)
  connectParents(atomStates, atomRef, atom)
  return next
}

// Only subscribed selectors and their dependencies are retained strongly.
function connectParents(
  atomStates: AtomStates,
  atomRef: Ref,
  atom: SelectorState,
) {
  const parents = new Set<Ref>()
  for (const { inputs } of atom.memo.values()) {
    for (const { atomRef: parentRef } of inputs) parents.add(parentRef)
  }
  for (const parentRef of atom.parents) {
    if (!parents.has(parentRef)) {
      getAtom(atomStates, parentRef).children.delete(atomRef)
      dispose(atomStates, parentRef)
    }
  }
  atom.parents = parents
  if (atom.listeners.size > 0 || atom.children.size > 0) {
    atomStates.set(atomRef, atom)
    for (const parentRef of parents) {
      const parent = getAtom(atomStates, parentRef)
      if (parent.children.has(atomRef)) continue
      parent.children.add(atomRef)
      if (parent.kind === 'selector')
        connectParents(atomStates, parentRef, parent)
    }
  }
}

function isDirty(read: Read, inputs: Input[]) {
  return inputs.some((input) => {
    const result = read(input.atomRef, input.arg)
    return 'error' in result || !Object.is(result.value, input.value)
  })
}

function notify(
  atomStates: AtomStates,
  atomRef: Ref,
  visited = new Set<Ref>(),
) {
  if (visited.has(atomRef)) return
  visited.add(atomRef)
  const atom = getAtom(atomStates, atomRef)
  atom.listeners.forEach((listener) => listener())
  // Snapshot the edges because listener reads may reconnect children during notification.
  // oxlint-disable-next-line unicorn/no-useless-spread
  for (const childRef of [...atom.children])
    notify(atomStates, childRef, visited)
}

function subscribe(
  atomStates: AtomStates,
  atomRef: SelectorRef,
  fn: () => void,
) {
  const atom = getAtom(atomStates, atomRef) as SelectorState
  atom.listeners.add(fn)
  connectParents(atomStates, atomRef, atom)
  return function unsubscribe() {
    atom.listeners.delete(fn)
    dispose(atomStates, atomRef)
  }
}

// Keep React's subscription stable. Attach the next selector before releasing
// the previous one so shared nonpersistent dependencies survive the handoff.
function createSubscription() {
  let listen: (fn: () => void) => () => void
  let listener: (() => void) | undefined
  let unsubscribe: () => void
  return {
    select(states: AtomStates, ref: SelectorRef) {
      listen = (fn) => subscribe(states, ref, fn)
      if (listener) {
        const previous = unsubscribe
        unsubscribe = listen(listener)
        previous()
      }
    },
    subscribe(fn: () => void) {
      listener = fn
      unsubscribe = listen(fn)
      return () => {
        listener = undefined
        unsubscribe()
      }
    },
  }
}

function useContextState(context: KinfolkContext): ContextState {
  const states = useContext(context)
  if (!states)
    throw new Error('Kinfolk hooks must be used within their Provider')
  return states
}

function isDependencyList(value: unknown): value is DependencyList {
  return Array.isArray(value)
}

function createUseSelector(KinfolkContext: KinfolkContext) {
  return function useSelector<F extends () => unknown>(
    selectorFnOrRef: F,
    ...[depsOrOptions, options = {}]:
      | [options?: UseSelectorOptions<ReturnType<F>>]
      | [
          deps: DependencyList | undefined,
          options?: UseSelectorOptions<ReturnType<F>>,
        ]
  ): ReturnType<F> {
    const hasDeps = isDependencyList(depsOrOptions)
    const deps = hasDeps ? depsOrOptions : undefined
    const { label, equal } = hasDeps ? options : (depsOrOptions ?? options)
    const { atomStates, serverAtomStates } = useContextState(KinfolkContext)
    const isRef = atomMetas.has(selectorFnOrRef)
    const callback = useMemo(
      () => (isRef || !deps ? undefined : selectorFnOrRef),
      // oxlint-disable-next-line react-hooks/exhaustive-deps
      [isRef, deps !== undefined, ...(deps ?? [])],
    )
    const selectorFn = callback ?? selectorFnOrRef
    const atomRef = useMemo(
      () => selector(selectorFn, { label, equal, persist: false }),
      [selectorFn, label, equal],
    )
    const [subscription] = useState(createSubscription)
    useEffect(() => {
      subscription.select(atomStates, atomRef)
    }, [subscription, atomStates, atomRef])
    const { getSnapshot_, getServerSnapshot_ } = useMemo(
      () => ({
        getSnapshot_: () => getSnapshot(atomStates, atomRef) as ReturnType<F>,
        getServerSnapshot_: () =>
          getSnapshot(serverAtomStates, atomRef) as ReturnType<F>,
      }),
      [atomStates, serverAtomStates, atomRef],
    )
    return useSyncExternalStore(
      subscription.subscribe,
      getSnapshot_,
      getServerSnapshot_,
    )
  }
}

function update(
  atomStates: AtomStates,
  atomRef: Ref,
  updater: (state: unknown) => unknown,
) {
  const atom = getAtom(atomStates, atomRef)
  if (atom.kind === 'selector') throw new Error('Only atoms can be updated')
  const curr = atom.state
  atom.state = updater(atom.state)
  if (!Object.is(curr, atom.state)) notify(atomStates, atomRef)
}

function createUseReducer(KinfolkContext: KinfolkContext) {
  return function useReducer<T, A = void>(
    atomRef: Atom<T>,
    reducer: (state: T, action: A) => T,
  ) {
    const { atomStates } = useContextState(KinfolkContext)
    return useCallback(
      function dispatch(action: A) {
        update(atomStates, atomRef, (state) => reducer(state as T, action))
      },
      [atomStates, atomRef, reducer],
    ) as [A] extends [void] ? () => void : (action: A) => void
  }
}

function createUseSetter(KinfolkContext: KinfolkContext) {
  const useReducer = createUseReducer(KinfolkContext)
  return function useSetter<T>(atomRef: Atom<T>): (value: Update<T>) => void {
    return useReducer(atomRef, setReducer<T>)
  }
}

function setReducer<T>(state: T, update: Update<T>): T {
  // Function values use the same updater convention as React's state setters.
  return typeof update === 'function'
    ? (update as (state: T) => T)(state)
    : update
}

export function createStore(): Store {
  const atomStates = new AtomStates()
  return {
    atomMetas,
    atomStates,
    get<T>(atomRef: Ref, arg?: unknown): T {
      return getSnapshot(atomStates, atomRef, arg) as T
    },
    set<T>(atomRef: Atom<T>, value: Update<T>) {
      update(atomStates, atomRef, (state) => setReducer(state as T, value))
    },
    clearCache(atomRef: Ref, ...args: [] | [unknown]) {
      const atom = getAtom(atomStates, atomRef)
      if (atom.kind !== 'selector')
        throw new Error('Expected a Kinfolk selector')
      if (args.length > 0) {
        if (!atom.memo.delete(args[0])) return
      } else {
        if (atom.memo.size === 0) return
        atom.memo.clear()
      }
      connectParents(atomStates, atomRef, atom)
      notify(atomStates, atomRef)
    },
    debug() {
      const result: Record<string, unknown> & {
        __selectors: Record<string, unknown>
      } = { __selectors: {} }
      const groups = new Map<object, Map<string, unknown[]>>()
      for (const atomState of atomStates.values()) {
        const { label } = atomState
        const dest = atomState.kind === 'selector' ? result.__selectors : result
        const val =
          atomState.kind === 'selector' ? atomState.memo : atomState.state
        let labels = groups.get(dest)
        if (!labels) {
          labels = new Map()
          groups.set(dest, labels)
        }
        const group = labels.get(label)
        if (group) {
          group.push(val)
          dest[label] = group
        } else {
          labels.set(label, [val])
          dest[label] = val
        }
      }
      return result
    },
  }
}

function shallowEqual(a: unknown, b: unknown) {
  return Object.is(a, b) || objEqual(a, b) || arrEqual(a, b)
}

function objEqual(a: unknown, b: unknown) {
  if (!isObject(a) || !isObject(b)) return false
  const keys = enumerableKeys(a)
  if (keys.length !== enumerableKeys(b).length) return false
  return keys.every(
    (key) =>
      Object.prototype.propertyIsEnumerable.call(b, key) &&
      Object.is(a[key], b[key]),
  )
}

function enumerableKeys(value: object) {
  return Reflect.ownKeys(value).filter((key) =>
    Object.prototype.propertyIsEnumerable.call(value, key),
  )
}

function arrEqual(a: unknown, b: unknown) {
  if (!a || !b) return false
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
  return true
}

function isObject(obj: unknown): obj is Record<PropertyKey, unknown> {
  return (
    typeof obj === 'object' &&
    Object.prototype.toString.call(obj) === '[object Object]'
  )
}
