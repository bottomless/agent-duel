import { expect, test } from "bun:test"
import { tmpdir } from "../../../core/test/fixture/tmpdir"
import { connectLocalStore } from "../../src/arena/local-store"
import { MigrationWorkers, migrationSlots } from "../../src/arena/research-snapshot/migration-workers"

test("reserve four GiB per worker and staging headroom on both filesystems", () => {
  const gb = 1024 ** 3
  expect(migrationSlots(12 * gb, 100 * gb, 100 * gb)).toBe(3)
  expect(migrationSlots(4 * gb - 1, 100 * gb, 100 * gb)).toBe(0)
  expect(migrationSlots(12 * gb, 39 * gb, 100 * gb)).toBe(1)
  expect(migrationSlots(12 * gb, 100 * gb, 19 * gb)).toBe(0)
})

test("two engines share one owner and running workers finish under pressure", async () => {
  await using home = await tmpdir()
  let capacity = 2
  const workers = new MigrationWorkers(home.path, async () => capacity)
  const competing = new MigrationWorkers(home.path)
  const pending = new Set(["a", "b", "c"])
  const started: string[] = []
  const ready = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const controller = new AbortController()
  const drain = () => workers.drain(controller.signal, busy => {
    const chatID = [...pending].find(id => !busy.includes(id))
    return chatID ? { chatID, turnID: chatID, packaging: false } : undefined
  }, async task => {
    started.push(task.chatID)
    if (started.length === 2) {
      capacity = 0
      ready.resolve()
    }
    await finish.promise
    pending.delete(task.chatID)
  })
  const owner = workers.exclusive(drain)
  await ready.promise
  try {
    expect(await competing.exclusive(async () => true)).toBeUndefined()
    expect(started).toEqual(["a", "b"])
  } finally {
    finish.resolve()
    await owner
  }
  expect([...pending]).toEqual(["c"])
  capacity = 1
  await workers.exclusive(drain)
  expect(started).toEqual(["a", "b", "c"])
  expect(await competing.exclusive(async () => true)).toBe(true)
})

test("a terminated owner frees its reservation and another engine can resume", async () => {
  await using home = await tmpdir()
  const moduleURL = new URL("../../src/arena/research-snapshot/migration-workers.ts", import.meta.url).href
  const child = Bun.spawn([process.execPath, "-e", `
    import { MigrationWorkers } from ${JSON.stringify(moduleURL)}
    await new MigrationWorkers(${JSON.stringify(home.path)}).exclusive(async () => {
      console.log("claimed")
      await Bun.sleep(60000)
    })`], { stdout: "pipe", stderr: "pipe" })
  try {
    const reader = child.stdout.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("claimed")
    reader.releaseLock()
    const workers = new MigrationWorkers(home.path)
    expect(await workers.exclusive(async () => true)).toBeUndefined()
    child.kill("SIGKILL")
    await child.exited
    expect(await workers.exclusive(async () => true)).toBe(true)
  } finally {
    child.kill()
    await child.exited
  }
})

test("a delayed earlier turn blocks only its own chat, including while packaging is deferred", async () => {
  await using home = await tmpdir()
  const scope = { partition: "test", accountID: "alice", destination: "http://localhost:8765", exportDelayMs: 0 }
  const local = await connectLocalStore({ directory: home.path, researchPartition: scope.partition, researchSnapshots: scope })
  try {
    for (const chatID of ["a","b"]) {
      await local.chats.insertOne({ _id: chatID, userId: scope.accountID } as never)
      for (const i of [0,1]) await local.turns.insertOne({ _id: chatID+i, chatID, state: "complete", turnIndex: i } as never)
    }
    const work = local.historicalWorklist!
    const jobs = local.snapshotJobs!
    work.seed()
    const now = Date.now()
    const next = (busy: string[] = []) => work.nextMigration(now,busy,8)?.turnID
    expect(next()).toBe("a0")
    expect(next(["a"])).toBe("b0")
    work.settle("a0",{state:"waiting",nextAttempt:now+60000})
    expect(next()).toBe("b0")
    work.settle("a0",{state:"admitted"})
    jobs.admitHistorical({ ...scope, chatID:"a",turnID:"a0",projectID:"p",projectRoot:home.path,
      gitDir:null,baseTree:"t",anchorCommit:"c",anchorRef:"r",engine:{},recovery:{source:"test"},kind:"base" })
    const base = jobs.get("base:a0")!
    jobs.update(base.jobID,base.epoch,{nextAttempt:now+60000})
    expect(next()).toBe("b0")
    jobs.update(base.jobID,base.epoch,{state:"done"})
    expect(next()).toBe("a1")
  } finally {
    await local.close()
  }
})
