import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {Repository, Tracker} from "@welshman/net"

// The browser's IndexedDB in memory: just the calls src/engine/storage.ts makes.
const databases = new Map<string, {version: number; stores: Map<string, Map<string, any>>}>()

// A browser that lets no page save anything, as some private windows do.
let broken = false

// The open connections. A browser can close them by itself.
let connections: {open: boolean}[] = []

const closeAll = () => {
  for (const connection of connections.splice(0)) connection.open = false
}

vi.mock("idb", () => ({
  openDB: async (name: string, version?: number, {upgrade}: any = {}) => {
    if (broken) throw new Error("SecurityError")

    const connection = {open: true}

    connections.push(connection)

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
      transaction: (table: string) => {
        if (!connection.open) throw new Error("InvalidStateError")

        return {
          done: Promise.resolve(),
          objectStore: () => ({
            getAll: async () => [...db.stores.get(table)!.values()],
            put: (item: any) =>
              db.stores.get(table)!.set(item[keyPaths[table] ?? "id"], structuredClone(item)),
            delete: async (id: string) => db.stores.get(table)!.delete(id),
          }),
        }
      },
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

const kept = (id: string) => ({id: wrap(id).id, wrap: wrap(id), seen: 1})

describe("the place order messages are kept in", () => {
  beforeEach(() => {
    const storage = new Map<string, string>()

    databases.clear()
    connections = []
    broken = false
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

    await first.orderMessages.bulkPut([kept("d")])
    await second.orderMessages.bulkPut([kept("e"), kept("f")])

    first.cleanup()
    second.cleanup()

    const ids = async (pubkey: string) =>
      (await (await open(pubkey)).orderMessages.getAll()).map(e => e.id[0])

    expect(await ids("1".repeat(64))).toEqual(["d"])
    expect(await ids("2".repeat(64))).toEqual(["e", "f"])
  })

  it("is out of reach of another version of the app, which removes the tables it does not know", async () => {
    const {IDB} = await import("src/engine/storage")
    const pubkey = "1".repeat(64)
    const storage = await open(pubkey)

    await storage.orderMessages.bulkPut([kept("d")])
    storage.cleanup()

    // A tab of another version, opening what it knows of this account.
    const tables = ["events", "relays"].map(name => ({name, keyPath: "id"}))
    const name = `coracle-${pubkey}`

    await new IDB({name, stores: tables}).connect()

    expect([...databases.get(name)!.stores.keys()]).toEqual(["events", "relays"])
    expect(await (await open(pubkey)).orderMessages.getAll()).toEqual([kept("d")])
  })

  it("holds on to a message its sender deletes, which the event store then drops", async () => {
    const app = makeApp("1".repeat(64))
    const storage = await open("1".repeat(64), app)
    const message = wrap("d")

    app.repository.publish(message)
    await storage.orderMessages.bulkPut([kept("d")])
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

  it("numbers each message once, in the order they counted, whichever tab it came from", async () => {
    const tabs = [await open("1".repeat(64)), await open("1".repeat(64))]

    // Kept by an older version, which gave no numbers.
    await tabs[0].orderMessages.bulkPut([kept("a")])
    await tabs[0].orderMessages.append([kept("f"), kept("d")])
    await tabs[1].orderMessages.append([kept("b"), kept("d"), kept("a")])
    await tabs[0].orderMessages.append([kept("b"), kept("c")])

    const places = (await tabs[1].orderMessages.getAll()).map(m => [m.id[0], m.n])

    expect(Object.fromEntries(places)).toEqual({a: undefined, f: 1, d: 2, b: 3, c: 4})
  })

  it("gets a place for the listings next to the messages an older version kept", async () => {
    const {IDB} = await import("src/engine/storage")
    const pubkey = "1".repeat(64)
    const name = `coracle-orders-${pubkey}`
    const older = new IDB({name, stores: [{name: "orderMessages", keyPath: "id"}], required: true})

    await older.append("orderMessages", [kept("d")])

    const {orderMessages, orderListings} = await open(pubkey)
    const listing = {id: "ab", title: "Lighthouse", content: "A print", priceMsat: "21000"}

    expect((await orderMessages.getAll()).map(m => m.id)).toEqual([kept("d").id])

    await orderListings.append([listing])
    await orderListings.append([{...listing, title: "Postcard"}])
    expect(await orderListings.getAll()).toEqual([{...listing, n: 1}])

    // An older version, still open in another tab, loses none of the messages.
    expect(await older.getAll("orderMessages")).toHaveLength(1)
    expect(await orderMessages.getAll()).toHaveLength(1)
  })

  it("is an error, and not an empty list, in a browser that can't open it", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})

    broken = true

    // The app itself starts without its event store.
    const {orderMessages} = await open("1".repeat(64))

    expect(logged).not.toHaveBeenCalledWith("Failed to initialize storage", expect.anything())
    await expect(orderMessages.getAll()).rejects.toThrow()
    await expect(orderMessages.append([kept("d")])).rejects.toThrow()

    logged.mockRestore()
  })

  it("is opened again after the browser closed it", async () => {
    const {orderMessages} = await open("1".repeat(64))

    await orderMessages.append([kept("d")])
    closeAll()
    await orderMessages.append([kept("e")])
    closeAll()

    const [first, second] = await Promise.all([orderMessages.getAll(), orderMessages.getAll()])

    expect(first).toEqual(second)
    expect(first.map(m => [m.id[0], m.n])).toEqual([
      ["d", 1],
      ["e", 2],
    ])
  })

  it("is tried again with each write while it can't be opened again", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    const {orderMessages} = await open("1".repeat(64))

    await orderMessages.append([kept("d")])
    closeAll()
    broken = true
    await expect(orderMessages.append([kept("e")])).rejects.toThrow()
    await expect(orderMessages.append([kept("e")])).rejects.toThrow()
    broken = false
    await orderMessages.append([kept("e")])

    expect((await orderMessages.getAll()).map(m => m.id[0])).toEqual(["d", "e"])

    logged.mockRestore()
  })

  it("is cleared for every account by logging out", async () => {
    const {storage: current, clearStorage} = await import("src/engine/storage")
    const {sessions} = await import("src/engine/core")
    const [first, second] = ["1".repeat(64), "2".repeat(64)]

    for (const pubkey of [second, first]) {
      const storage = await open(pubkey)

      await storage.orderMessages.bulkPut([kept("d")])
      storage.cleanup()
    }

    expect([...databases.keys()].sort()).toEqual([
      `coracle-${first}`,
      `coracle-${second}`,
      `coracle-orders-${first}`,
      `coracle-orders-${second}`,
    ])

    sessions.set({[first]: {}, [second]: {}} as any)
    current.set(await open(first))
    await clearStorage()
    sessions.set({})

    expect([...databases.keys()]).toEqual([])
  })
})
