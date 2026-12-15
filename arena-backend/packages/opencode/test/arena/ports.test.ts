import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { ArenaPorts } from "@/arena/ports"
import { connectLocalStore } from "@/arena/local-store"
import type { RunDocument, TurnDocument } from "@/arena/records"

const environment: ArenaPorts.Environment = {
  ports: { PASEO_PORT: 20113, PASEO_PORT2: 20114, PASEO_PORT3: 20115 },
  urls: {
    PASEO_PORT: "http://turn2-a--abcdef01.localhost:6768",
    PASEO_PORT2: "http://port2--turn2-a--abcdef01.localhost:6768",
  },
  retiredPorts: new Set([20000, 20001, 20002, 20003]),
  retiredHosts: new Set([
    "turn1-a--abcdef01.localhost",
    "turn1-b--abcdef01.localhost",
    "port2--turn1-a--abcdef01.localhost",
  ]),
}

describe("Arena contestant ports", () => {
  test("refuses any mention of a retired port and names this round's values", () => {
    for (const command of [
      "npx vite --host 127.0.0.1 --port 20000 --strictPort",
      "npx vite --port=20001",
      "PORT=20002 npm run dev",
      "E2E_PORT=20003 npm run e2e",
      "nohup npm run dev -- -p 20000 &",
      'HOST=127.0.0.1 PORT="20000" nohup npm run dev > log 2>&1 &',
      "python3 -m http.server 20000 --bind 127.0.0.1",
      "nohup python3 -m http.server 20001 > /tmp/server.log 2>&1 &",
      "php -S 127.0.0.1:20000",
      "python manage.py runserver 127.0.0.1:20000",
      "npx serve -l 20000",
      "P=20000; npx vite --port $P",
      `node -e "require('http').createServer().listen(20000)"`,
      "socat TCP-LISTEN:20000,fork -",
      "curl -s http://127.0.0.1:20000/",
      "lsof -iTCP:20000 -sTCP:LISTEN",
    ]) {
      const refusal = ArenaPorts.violation(environment, command)
      expect(refusal).toContain("earlier round")
      expect(refusal).toContain("PASEO_PORT=20113")
      expect(refusal).toContain("ARENA_PREVIEW_URL=http://turn2-a--abcdef01.localhost:6768")
    }
  })

  test("lets a current port, an unrelated port and a retired port inside a name through", () => {
    for (const command of [
      "npx vite --port 20113",
      "PORT=$PASEO_PORT npm run dev",
      "npx vite preview --port 4317",
      "cat logs/web-20000.txt",
      "ls /proc/20000",
      "git show v1.20000.0",
      "echo req-20000-ab12 build_20000",
    ]) {
      expect(ArenaPorts.violation(environment, command)).toBeUndefined()
    }
  })

  test("retires only the bank ports a server listened on", () => {
    const listening = (...ports: number[]) => ({ listeners: ports.map((port) => ({ port })) })
    const ports = ArenaPorts.retired(new Set([20113, 20114, 20115]), [
      // A server on the bank's first port, an unused second and third, and the project's own 5173.
      {
        portAliases: { PASEO_PORT: 20000, PASEO_PORT2: 20001, PASEO_PORT3: 20002 },
        services: [listening(20000, 5173)],
      },
      // The current bank handed out a port this run listened on again.
      {
        portAliases: { PASEO_PORT: 20113, PASEO_PORT2: 20004, PASEO_PORT3: 20005 },
        services: [listening(20113, 20004)],
      },
      { portAliases: { PASEO_PORT: 20006, PASEO_PORT2: 20007, PASEO_PORT3: 20008 } },
    ])
    expect([...ports].toSorted()).toEqual([20000, 20004])
  })

  test("refuses a retired preview hostname and names the current URL", () => {
    const refusal = ArenaPorts.violation(environment, "curl -s http://turn1-a--abcdef01.localhost:6768/")
    expect(refusal).toContain("earlier round")
    expect(refusal).toContain("http://turn2-a--abcdef01.localhost:6768")
    expect(ArenaPorts.violation(environment, "curl -s http://turn2-a--abcdef01.localhost:6768/")).toBeUndefined()
    expect(ArenaPorts.violation(environment, "curl http://turn1-a--ffffffff.localhost:6768/")).toBeUndefined()
  })
})

describe("Arena contestant port lookup", () => {
  test("finds the run by its ID and reads the chat's earlier rounds once per run", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "arena-port-rounds-"))
    const store = await connectLocalStore({ directory })
    try {
      const turn = (_id: string, turnIndex: number) => ({ _id, chatID: "chat", turnIndex }) as unknown as TurnDocument
      for (const document of [turn("first", 1), turn("second", 2), turn("current-turn", 3)])
        await store.turns.insertOne(document)
      for (const document of [
        {
          _id: "first-a",
          turnID: "first",
          portAliases: { PASEO_PORT: 20000 },
          services: [{ listeners: [{ port: 20000 }] }],
        },
        {
          _id: "second-a",
          turnID: "second",
          portAliases: { PASEO_PORT: 20010 },
          services: [{ listeners: [{ port: 20010 }] }],
        },
        {
          _id: "current",
          turnID: "current-turn",
          rootSessionID: "root",
          descendantSessionIDs: ["child"],
          worktree: directory,
          portAliases: { PASEO_PORT: 20113 },
        },
      ] as unknown as RunDocument[])
        await store.runs.insertOne(document)
      const reads: Record<string, unknown[]> = {}
      const count = <T extends object>(name: string, target: T, method: keyof T & string) => {
        const original = (target[method] as (...args: unknown[]) => unknown).bind(target)
        reads[name] = []
        Object.assign(target, { [method]: (...args: unknown[]) => (reads[name].push(args[0]), original(...args)) })
      }
      // The local store's findOne reads through find, so this sees every read.
      count("runs", store.runs, "find")
      count("turns", store.turns, "find")

      // Two parallel shell calls, then three more.
      const shellCalls = await Promise.all([
        ArenaPorts.environment(store, "current"),
        ArenaPorts.environment(store, "current"),
      ])
      for (let call = 0; call < 3; call++) shellCalls.push(await ArenaPorts.environment(store, "current"))
      for (const environment of shellCalls) {
        expect(environment?.ports).toEqual({ PASEO_PORT: 20113 })
        expect(environment?.retiredPorts).toEqual(new Set([20000, 20010]))
        expect(environment?.retiredHosts.size).toBe(12)
      }
      // Each call used to scan every run in the store for the session and read the chat's turns and
      // runs again: 10 run reads, one of them a scan per call, and 15 turn reads for these 5 calls.
      expect(reads).toEqual({
        runs: [{ _id: "current" }, { turnID: { $in: ["first", "second"] } }],
        turns: [{ _id: "current-turn" }, { chatID: "chat" }],
      })

      // A Battle-off assignment's run ID names a rating, so the lookup is an indexed miss.
      expect(await ArenaPorts.environment(store, "single-agent|4:root|6:msg_10")).toBeUndefined()
      expect(reads.runs.at(-1)).toEqual({ _id: "single-agent|4:root|6:msg_10" })
    } finally {
      await store.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("reads a run again after a failed lookup", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "arena-port-retry-"))
    const store = await connectLocalStore({ directory })
    try {
      await store.turns.insertOne({ _id: "turn", chatID: "chat", turnIndex: 1 } as unknown as TurnDocument)
      await store.runs.insertOne({
        _id: "run",
        turnID: "turn",
        worktree: directory,
        portAliases: { PASEO_PORT: 20113 },
      } as unknown as RunDocument)
      const findOne = store.runs.findOne.bind(store.runs)
      let failures = 1
      Object.assign(store.runs, {
        findOne: (...args: Parameters<typeof findOne>) =>
          failures-- > 0 ? Promise.reject(new Error("lookup failed")) : findOne(...args),
      })
      await expect(ArenaPorts.environment(store, "run")).rejects.toThrow("lookup failed")
      expect((await ArenaPorts.environment(store, "run"))?.ports).toEqual({ PASEO_PORT: 20113 })
    } finally {
      await store.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
