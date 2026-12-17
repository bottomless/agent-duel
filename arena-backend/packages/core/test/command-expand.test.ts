import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { LanguageModel } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Command } from "@opencode/core/command"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { KV } from "@opencode/core/kv"
import { Model } from "@opencode/core/model"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { GoalHold } from "@opencode/core/plugin/goal-hold"
import { PluginHost } from "@opencode/core/plugin/host"
import { Plugin } from "@opencode/core/plugin/service"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("Done", "done") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node, KV.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.aiClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: (session) =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                LanguageModel.make({
                  id: session.model?.id ?? "parent",
                  provider: "test",
                  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })

describe("command expansion (Agent Duel vendor patch)", () => {
  it.live("returns a command's text and agent, sends nothing and leaves the session's model alone", () =>
    Effect.gen(function* () {
      const session = yield* project({ agent: "build", model: "test/override" })
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test

      const expanded = yield* expand(session, "check", "the parser")

      expect(expanded.message?.text).toBe(`Check the parser in ${path.basename(session.location.directory)}.`)
      expect(expanded.agent).toBeUndefined()
      expect(yield* sessions.get(session.id)).toMatchObject({ agent: "build", model: parentModel })
      expect(yield* sessions.context(session.id)).toEqual([])
      expect(yield* sessions.inbox(session.id)).toEqual([])
      expect(yield* llm.requests()).toHaveLength(0)

      const switched = yield* project({ agent: "writer" })
      expect((yield* expand(switched, "check", "")).agent).toBe("writer")
      expect(yield* sessions.get(switched.id)).toMatchObject({ agent: "build", model: parentModel })
    }),
  )

  it.live("asks the session's own model to delegate a subagent command", () =>
    Effect.gen(function* () {
      const session = yield* project({ agent: "reviewer", model: "test/override" })
      const sessions = yield* Session.Service
      const expanded = yield* expand(session, "check", "the parser")
      expect(expanded.message?.text).toContain('with the "reviewer" agent')
      expect(expanded.message?.text).toContain("<task>\nCheck the parser in ")
      expect((yield* sessions.list({ parentID: session.id })).data).toEqual([])
    }),
  )

  it.live("sets a goal with the caller's round limit only once the caller commits it", () =>
    Effect.gen(function* () {
      const session = yield* project({})
      const goals = PluginHost.storage(yield* KV.Service, GoalPlugin.Plugin.id)
      const read = goals.get(GoalPlugin.PREFIX + session.id)

      const expanded = yield* expand(session, "goal", "Make the tests pass", 10)
      expect(expanded.message?.text).toContain("<untrusted_objective>\nMake the tests pass\n</untrusted_objective>")
      expect(expanded.message?.metadata).toMatchObject({ source: "goal", goalID: expect.any(String) })
      expect(yield* read).toBeUndefined()
      yield* expanded.commit
      expect(yield* read).toMatchObject({
        id: expanded.message?.metadata?.goalID,
        status: "active",
        rounds: 0,
        maxRounds: 10,
      })

      const paused = yield* expand(session, "goal", "pause")
      expect(paused.message).toBeUndefined()
      expect(yield* read).toMatchObject({ status: "active" })
      yield* paused.commit
      expect(yield* read).toMatchObject({ status: "paused", reason: "Paused by the user" })

      const error = yield* expand(session, "goal", "pause").pipe(Effect.flip)
      expect(error.message).toBe("No active goal to pause.")
      expect((yield* expand(session, "goal", "Another")).message).toBeDefined()
    }),
  )

  it.live("an interrupt does not pause the goal of a held session", () =>
    Effect.gen(function* () {
      const goals = PluginHost.storage(yield* KV.Service, GoalPlugin.Plugin.id)
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      for (const held of [true, false]) {
        const session = yield* project({})
        if (held) yield* GoalHold.hold(session.id)
        const gate = yield* llm.gate()
        yield* sessions.command({ sessionID: session.id, command: "goal", text: "Make the tests pass" })
        yield* gate.started
        yield* sessions.interrupt(session.id)
        yield* gate.release
        yield* sessions.wait(session.id)
        yield* Effect.sleep("100 millis")
        expect(yield* goals.get(GoalPlugin.PREFIX + session.id)).toMatchObject({ status: held ? "active" : "paused" })
        yield* GoalHold.release(session.id)
      }
    }),
  )
})

function expand(session: Session.Info, name: string, text: string, goalRounds?: number) {
  return LocationServiceMap.Service.use((locations) =>
    Effect.gen(function* () {
      yield* Plugin.awaitActivation
      const commands = yield* Command.Service
      return yield* commands.expand({
        name,
        invocation: { sessionID: session.id, prompt: { text }, delivery: "steer" },
        goalRounds,
      })
    }).pipe(Effect.provide(locations.get(session.location))),
  )
}

function project(command: { agent?: string; model?: string }) {
  return Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    yield* Effect.promise(() =>
      Bun.write(
        path.join(tmp.path, "opencode.json"),
        JSON.stringify({
          agents: {
            reviewer: { mode: "subagent", model: "test/child" },
            writer: { mode: "primary", model: "test/child" },
          },
          commands: { check: { template: 'Check $ARGUMENTS in !`printf %s "$(basename "$PWD")"`.', ...command } },
        }),
      ),
    )
    const sessions = yield* Session.Service
    return yield* sessions.create({
      location: { directory: AbsolutePath.make(tmp.path) },
      title: "Parent session",
      agent: Agent.ID.make("build"),
      model: parentModel,
    })
  })
}
