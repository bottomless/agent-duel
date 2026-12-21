import type { ArenaNotification } from "@getpaseo/protocol/arena/activity";
import type { DesktopSettings } from "@/desktop/settings/desktop-settings";

type NotificationPreferences = Pick<
  DesktopSettings["notifications"],
  "agentFinished" | "battleReady" | "needsInput"
>;

interface NotificationPayload {
  title: string;
  body: string;
  data: { serverId: string; workspaceId: string; agentId: string };
}

interface NotificationDeliveryPorts {
  loadPreferences: (() => Promise<NotificationPreferences>) | null;
  send(payload: NotificationPayload): Promise<boolean>;
}

interface NotificationDeliveryInput {
  notification: ArenaNotification;
  serverId: string;
}

function preferenceFor(
  kind: ArenaNotification["kind"],
  preferences: NotificationPreferences,
): boolean {
  if (kind === "agent_finished") return preferences.agentFinished;
  if (kind === "needs_input") return preferences.needsInput;
  return preferences.battleReady;
}

export async function deliverArenaNotification(
  { notification, serverId }: NotificationDeliveryInput,
  ports: NotificationDeliveryPorts,
): Promise<"delivered" | "suppressed" | "undelivered"> {
  if (ports.loadPreferences && notification.kind !== "agent_error") {
    const preferences = await ports.loadPreferences();
    if (!preferenceFor(notification.kind, preferences)) return "suppressed";
  }
  const sent = await ports.send({
    title: notification.title,
    body: notification.body,
    data: { serverId, workspaceId: notification.workspaceId, agentId: notification.agentId },
  });
  return sent ? "delivered" : "undelivered";
}
