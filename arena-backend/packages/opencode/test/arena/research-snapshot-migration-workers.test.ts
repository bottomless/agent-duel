import { expect, test } from "bun:test"
import { tmpdir } from "../../../core/test/fixture/tmpdir"
import { connectLocalStore } from "../../src/arena/local-store"
import { MigrationWorkers, migrationSlots, type MigrationTask } from "../../src/arena/research-snapshot/migration-workers"

const GiB = 1024 ** 3
const budget = (slots: number, diskGiB = 100) => ({
  memoryBytes: slots * 4 * GiB, stagingBytes: diskGiB * GiB, temporaryBytes: diskGiB * GiB,
})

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
  const workers = new MigrationWorkers(home.path, async () => budget(capacity))
  const competing = new MigrationWorkers(home.path)
  const pending = new Set(["a", "b", "c"])
  const started: string[] = []
  const ready = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const controller = new AbortController()
  const drain = () => workers.drain(controller.signal, (active, packaging) => {
    if (packaging) return
    const chatID = [...pending].find(id => !active.some(task => task.chatID === id))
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
    const next = (active: MigrationTask[] = [], packaging = false) => work.nextMigration(now, active, 8, packaging)?.turnID
    expect(next()).toBe("a0")
    expect(next([{ chatID: "a", turnID: "a0", packaging: false }])).toBe("b0")
    work.settle("a0",{state:"waiting",nextAttempt:now+60000})
    expect(next()).toBe("b0")
    work.settle("a0",{state:"admitted"})
    const admitBase = (turnID: string) => {
      jobs.admitHistorical({
        chatID: "a", turnID, projectID: "p", projectRoot: home.path, gitDir: null,
        baseTree: "t", anchorCommit: "c", anchorRef: "r", engine: {}, recovery: { source: "test" }, kind: "base",
      })
      const job = jobs.get("base:" + turnID)!
      jobs.update(job.jobID, job.epoch, { nextAttempt: now })
    }
    admitBase("a0")
    const base = jobs.get("base:a0")!
    const firstPackage = { chatID: "a", turnID: "a0", packaging: true }
    expect(next([firstPackage])).toBe("a1")
    expect(next([firstPackage], true)).toBeUndefined()
    // The follow-up has published its jobs. Only the earlier turn may package until it settles.
    admitBase("a1")
    work.settle("a1", { state: "admitted" })
    expect(next([], true)).toBe("a0")
    expect(next([firstPackage], true)).toBeUndefined()
    jobs.update(base.jobID,base.epoch,{nextAttempt:now+60000})
    expect(next()).toBe("b0")
    expect(next([], true)).toBeUndefined()
    jobs.update(base.jobID,base.epoch,{state:"done"})
    jobs.admitHistorical({
      chatID: "a", turnID: "a0", projectID: "p", projectRoot: home.path, gitDir: null,
      baseTree: "t", anchorCommit: "c", anchorRef: "r", engine: {}, recovery: { source: "test" }, kind: "inputs",
    })
    const inputs = jobs.get("inputs:a0")!
    jobs.update(inputs.jobID, inputs.epoch, {state: "staged", nextAttempt: now})
    // The earlier turn's ignored bytes may still be pending while the follow-up prepares its Git tree.
    expect(next([], true)).toBe("a1")
    const second = jobs.get("base:a1")!
    jobs.update(second.jobID, second.epoch, {state:"staged", nextAttempt:now})
    expect(jobs.next(now, "live")?.jobID).toBe(second.jobID)
    jobs.update(second.jobID, second.epoch, {state:"done"})
    expect(jobs.next(now, "live")?.jobID).toBe(inputs.jobID)

  } finally {
    await local.close()
  }
})

test("one memory slot overlaps stages only when both have staging space", async () => {
  await using home = await tmpdir()
  for (const diskGiB of [20, 40]) {
    const workers = new MigrationWorkers(home.path, async () => budget(1, diskGiB))
    const first = { chatID: "chat", turnID: "first", packaging: true }
    const followup = { chatID: "chat", turnID: "followup", packaging: false }
    const pending = new Set([first, followup])
    const entered: string[] = []
    const both = Promise.withResolvers<void>()
    await workers.drain(new AbortController().signal, (active, packaging) => {
      return [...pending].find(task => task.packaging === packaging && !active.includes(task))
    }, async task => {
      entered.push("start " + task.turnID)
      if (diskGiB === 40 && task === first) await both.promise
      if (task === followup) both.resolve()
      entered.push("end " + task.turnID)
      pending.delete(task)
    })
    expect(entered).toEqual(diskGiB === 40
      ? ["start first", "start followup", "end followup", "end first"]
      : ["start first", "end first", "start followup", "end followup"])
  }
})
