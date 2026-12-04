import { describe, expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { WebSearch } from "@opencode/core/websearch"
import { ConfigObservers } from "@opencode/core/config/plugin/observers"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigWebSearch } from "@opencode/schema/config/websearch"
import { Effect } from "effect"
import { waitUntil } from "../lib/eventually"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "../plugin/fixture"

const it = testEffect(PluginTestLayer)

describe("ConfigObservers.websearch", () => {
  it.live("reloads changed default selection", () =>
    Effect.gen(function* () {
      const websearch = yield* WebSearch.Service
      const bus = yield* Bus.Service
      const config = yield* Config.Test
      const plugins = yield* Plugin.Service
      yield* websearch.transform((editor) =>
        editor.add({ id: WebSearch.ID.make("test"), name: "Test", execute: () => Effect.succeed([]) }),
      )
      yield* ConfigObservers.websearch.effect(yield* PluginHost.make(plugins, "test"))

      expect((yield* websearch.default().pipe(Effect.flip))._tag).toBe("WebSearch.Disabled")

      yield* config.setEntries([configured(new ConfigWebSearch.Info({ provider: "random" }))])
      yield* bus.publish(Event.Updated, {})
      yield* waitUntil(
        websearch.default().pipe(
          Effect.map((provider) => provider?.id === WebSearch.ID.make("test")),
          Effect.orElseSucceed(() => false),
        ),
      )
    }).pipe(Effect.provide(Config.testLayer([configured(false)]))),
  )

  // Agent Duel vendor patch: Agent Duel's engine picks Arena's search provider through the SDK, before config.
  for (const selection of [new ConfigWebSearch.Info({ provider: WebSearch.ID.make("test") }), false] as const) {
    it.live(`keeps a default an earlier plugin set over ${JSON.stringify(selection)}`, () =>
      Effect.gen(function* () {
        const websearch = yield* WebSearch.Service
        const plugins = yield* Plugin.Service
        yield* websearch.transform((editor) => {
          editor.add({ id: WebSearch.ID.make("host"), name: "Host", execute: () => Effect.succeed([]) })
          editor.add({ id: WebSearch.ID.make("test"), name: "Test", execute: () => Effect.succeed([]) })
          editor.default.set(WebSearch.ID.make("host"))
        })
        yield* ConfigObservers.websearch.effect(yield* PluginHost.make(plugins, "test"))

        expect((yield* websearch.default())?.id).toBe(WebSearch.ID.make("host"))
      }).pipe(Effect.provide(Config.testLayer([configured(selection)]))),
    )
  }
})

function configured(websearch: ConfigWebSearch.Selection): Document {
  return new Document({ type: "document", info: new Info({ websearch }) })
}
