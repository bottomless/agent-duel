# Protocol Validation

The client checks every inbound WebSocket message with `WSOutboundMessageSchema`, through
`validateWSOutboundMessage` in `packages/protocol/src/validation/ws-outbound.ts`. The same Zod
schemas define the TypeScript types.

Zod drops keys a schema does not name. When the daemon starts sending a new field, add it to the
message's schema, or the app never receives it. A field declared `z.unknown()`, such as a run's
`messages`, passes through whole.

## No generated validators

Paseo compiled these schemas into generated validators with zod-aot, because Zod was slow on phones
running Hermes. Agent Duel ships only a desktop app, and there the generated code cost more than it
saved (2026-12-11):

- It was 7.8 MB of the app window's 28.6 MB bundle, and every client that imports the protocol,
  such as the CLI, loaded it too. V8 also compiled its large functions once they ran often.
- Zod checks a live battle message in about 0.005 ms, and a 1.3 MB one in 0.3 ms, less than the
  1.1 ms its `JSON.parse` takes.

## Schema purity

Message schemas are structural declarations. Do not put `.transform()`, `.catch()`, or
`.preprocess()` on WebSocket message schemas. If parsed data needs normalization, put it in an
explicit consumer or post-validation pass.

Use `z.discriminatedUnion()` when every branch has a shared literal tag, so Zod checks one branch
instead of trying each in turn.

Defaults are allowed only on primitive leaves. Do not place `.default()` on large arrays, item
schemas, or big containers in inbound message schemas.
