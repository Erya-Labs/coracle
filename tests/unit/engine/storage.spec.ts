import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {Repository, Tracker} from "@welshman/net"

// The browser's IndexedDB in memory: just the calls src/engine/storage.ts makes.
const databases = new Map<string, {version: number; stores: Map<string, Map<string, any>>}>()

vi.mock("idb", () => ({
  openDB: async (name: string, version?: number, {upgrade}: any = {}) => {
    const db = databases.get(name) ?? {version: 0, stores: new Map()}
    const keyPaths: Record<string, string> = {relays: "url", handles: "nip05", zappers: "lnurl"}
    const handle = {
      get version() {
        return db.version
      },
      get objectStoreNames() {
        return Object.assign([...db.stores.keys()], {contains: (n: string) => db.stores.has(n)})
      },
      createObjectStore: (n: string) => db.stores.set(n, new Map()),
      deleteObjectStore: (n: string) => db.stores.delete(n),
      close: () => {},
      transaction: (table: string) => ({
        done: Promise.resolve(),
        objectStore: () => ({
          getAll: async () => [...db.stores.get(table)!.values()],
          put: (item: any) =>
            db.stores.get(table)!.set(item[keyPaths[table] ?? "id"], structuredClone(item)),
          delete: async (id: string) => db.stores.get(table)!.delete(id),
        }),
      }),
    }

    databases.set(name, db)

    if ((version ?? 1) > db.version) {
      db.version = version ?? 1
      upgrade?.(handle)
    }

    return handle
  },
  deleteDB: async (name: string) => databases.delete(name),
}))

const item = {set: () => {}, get: () => undefined, load: async () => {}, onItem: () => () => {}}

const makeApp = (pubkey: string) =>
  ({
    user: {pubkey},
    repository: new Repository(),
    tracker: new Tracker(),
    use: () => item,
    wrapManager: {load: () => {}, on: () => {}, off: () => {}},
  }) as any

const wrap = (id: string): any => ({
  id: id.repeat(64),
  kind: 1059,
  pubkey: "a".repeat(64),
  created_at: 1,
  tags: [["p", "b".repeat(64)]],
  content: "sealed",
  sig: "c".repeat(128),
})

describe("the place order messages are kept in", () => {
  beforeEach(() => {
    const storage = new Map<string, string>()

    databases.clear()
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    })
  })

  afterEach(() => vi.unstubAllGlobals())

  const open = async (pubkey: string, app = makeApp(pubkey)) => {
    const {Storage} = await import("src/engine/storage")
    const storage = new Storage(app)

    await storage.ready

    return storage
  }

  it("keeps each account's messages apart, through a reload and a full event store", async () => {
    const first = await open("1".repeat(64))
    const second = await open("2".repeat(64))

    await first.orderMessages.bulkPut([wrap("d")])
    await second.orderMessages.bulkPut([wrap("e"), wrap("f")])

    first.cleanup()
    second.cleanup()

    const ids = async (pubkey: string) =>
      (await (await open(pubkey)).orderMessages.getAll()).map(e => e.id[0])

    expect(await ids("1".repeat(64))).toEqual(["d"])
    expect(await ids("2".repeat(64))).toEqual(["e", "f"])
  })

  it("is added to the database an older version of the app left behind, and keeps its events", async () => {
    const pubkey = "1".repeat(64)
    const old = ["events", "relays", "handles", "zappers", "plaintext", "wraps"]

    databases.set(`coracle-${pubkey}`, {
      version: 7,
      stores: new Map(old.map(name => [name, new Map()])),
    })
    databases
      .get(`coracle-${pubkey}`)!
      .stores.get("events")!
      .set(wrap("d").id, {id: wrap("d").id, event: wrap("d"), relays: []})

    const app = makeApp(pubkey)
    const storage = await open(pubkey, app)

    expect(app.repository.query([{kinds: [1059]}]).length).toBe(1)

    await storage.orderMessages.bulkPut([wrap("d")])

    expect((await storage.orderMessages.getAll()).length).toBe(1)
  })

  it("holds on to a message its sender deletes, which the event store then drops", async () => {
    const app = makeApp("1".repeat(64))
    const storage = await open("1".repeat(64), app)
    const message = wrap("d")

    app.repository.publish(message)
    await storage.orderMessages.bulkPut([message])
    app.repository.publish({
      ...wrap("e"),
      kind: 5,
      created_at: 2,
      tags: [["e", message.id]],
      content: "",
    })

    expect(app.repository.query([{kinds: [1059]}])).toEqual([])
    expect((await storage.orderMessages.getAll()).map(e => e.id)).toEqual([message.id])
  })

  it("is cleared by logging out", async () => {
    const {storage: current, clearStorage} = await import("src/engine/storage")
    const storage = await open("1".repeat(64))

    current.set(storage)
    await storage.orderMessages.bulkPut([wrap("d")])
    await clearStorage()

    expect(databases.has(`coracle-${"1".repeat(64)}`)).toBe(false)
  })
})
