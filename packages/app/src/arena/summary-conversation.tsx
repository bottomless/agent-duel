import { useState, useRef, useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ArenaSummaryConversation } from "@getpaseo/protocol/arena/rpc-schemas";
import { StyleSheet } from "react-native-unistyles";
import { AgentStreamView } from "@/agent-stream/view";
import {
  MessageInput,
  type MessageInputRef,
  type AttachmentMenuItem,
} from "@/composer/input/input";
import { ComposerDock } from "@/composer/dock";
import { ComposerStopButton } from "@/composer/stop-button";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import { useComposerEditingSession, useComposerFullscreen } from "@/composer/editing-session";
import { useAgentInputDraft } from "@/composer/draft/input-draft";
import type { MessagePayload } from "@/composer/types";
import type { ComposerAttachment } from "@/attachments/types";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { RetainedPanel, useRetainedPanelActive } from "@/components/retained-panel";
import { usePaneContext, usePaneFocus } from "@/panels/pane-context";
import { useKeyboardActionHandler } from "@/hooks/use-keyboard-action-handler";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import { useSessionStore } from "@/stores/session-store";
import { useFetchQuery } from "@/data/query";
import { toErrorMessage } from "@/utils/error-messages";
import { openWorkspaceSidePanelTab } from "@/workspace/side-panel-command";
import { summaryStreamItems, summaryTurnPresentation } from "./summary-stream";
import { useArenaStream } from "./use-arena-stream";
import { arenaStartMutationKey, useStartingArenaBattle } from "./use-arena-session";
import { canChatWithSummarizer } from "./summary-panel";
import {
  currentSummaryPromptTarget,
  isStaleSummary,
  resolveSummaryPromptTarget,
} from "./summary-prompt-target";

interface Props {
  serverId: string;
  agentId: string;
  turnId: string;
  revision: string;
}

const EMPTY_PERMISSIONS = new Map<string, PendingPermission>();
const EMPTY_HEAD: StreamItem[] = [];
const NO_ATTACHMENTS: ComposerAttachment[] = [];
const NO_ATTACHMENT_MENU: AttachmentMenuItem[] = [];
const HISTORY = {
  hasOlder: false,
  isLoadingOlder: false,
  progressKey: null,
  onLoadOlder: () => false,
};

export function SummaryConversation({
  active,
  ready,
  ...props
}: Props & { active: boolean; ready: boolean }) {
  const [visited, setVisited] = useState(false);
  useEffect(() => {
    if (active) setVisited(true);
  }, [active]);
  return (
    <RetainedPanel active={active} style={styles.panel}>
      {!ready ? (
        <Text style={styles.activity} testID="arena-summary-waiting-results">
          Chat will be ready once both agents finish or stop and their results are saved.
        </Text>
      ) : null}
      {ready && (active || visited) ? <SummaryConversationContent {...props} /> : null}
    </RetainedPanel>
  );
}

function SummaryConversationContent({ serverId, agentId, turnId, revision }: Props) {
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const cwd = useSessionStore((state) => state.sessions[serverId]?.agents.get(agentId)?.cwd ?? "");
  const active = useRetainedPanelActive();
  const { workspaceId, openFileInWorkspace } = usePaneContext();
  const { isInteractive } = usePaneFocus();
  const queryClient = useQueryClient();
  const current = useArenaStream(serverId, agentId);
  const starting = useStartingArenaBattle(serverId, agentId);
  const stale = isStaleSummary(turnId, current.data, starting !== null);
  const currentReady = !starting && canChatWithSummarizer(current.data);
  const currentBattle = {
    readCurrent: () => {
      if (!client) throw new Error("The daemon is disconnected.");
      return client.arenaResolve(agentId);
    },
    isStarting: () =>
      queryClient.isMutating({ mutationKey: arenaStartMutationKey(serverId, agentId) }) > 0,
  };
  const openConversation = (targetTurnId: string) =>
    openWorkspaceSidePanelTab({
      serverId,
      workspaceId,
      target: { kind: "arena_summary", agentId, turnId: targetTurnId },
    });
  const key = ["arena", "summary-conversation", serverId, agentId, turnId, revision];
  const streamId = `summary:${agentId}:${turnId}:${revision}`;
  const input = useRef<MessageInputRef>(null);
  const draft = useAgentInputDraft({ draftKey: `${serverId}:${streamId}` });
  const draftText = useSyncExternalStore(
    draft.textSource.subscribe,
    draft.textSource.getSnapshot,
    draft.textSource.getSnapshot,
  );
  const editingSession = useComposerEditingSession("summary");
  const fullscreen = useComposerFullscreen(editingSession);
  const query = useFetchQuery({
    queryKey: key,
    dataShape: "value",
    staleTimeMs: 0,
    enabled: active && client !== null,
    queryFn: () => {
      if (!client) throw new Error("The daemon is disconnected.");
      return client.arenaSummaryGet(agentId, turnId);
    },
    refetchInterval: (cached) => {
      if (!active || cached.state.error) return false;
      return cached.state.data?.state === "running" ? 1000 : 5000;
    },
  });
  const send = useMutation({
    mutationFn: async (message: { text: string; id: string }) => {
      if (!client) throw new Error("The daemon is disconnected.");
      const target = await resolveSummaryPromptTarget({
        original: { turnId, revision },
        ...currentBattle,
      });
      if (!target) return null;
      const conversation = await client.arenaSummarySend(
        agentId,
        target.turnId,
        message.text,
        message.id,
      );
      return { conversation, target };
    },
    onSuccess: (result) => {
      if (!result) return;
      const { target, conversation } = result;
      queryClient.setQueryData(
        ["arena", "summary-conversation", serverId, agentId, target.turnId, target.revision],
        conversation,
      );
      draft.replaceText("");
      draft.clear("sent");
      if (target.turnId !== turnId) openConversation(target.turnId);
    },
  });
  const openCurrent = useMutation({
    mutationFn: () => currentSummaryPromptTarget(currentBattle),
    onSuccess: (target) => {
      if (target) openConversation(target.turnId);
    },
  });
  const stop = useMutation({
    mutationFn: () => {
      if (!client) throw new Error("The daemon is disconnected.");
      return client.arenaSummaryStop(agentId, turnId);
    },
    onSuccess: (conversation) => queryClient.setQueryData(key, conversation),
  });
  const conversation = query.data;
  const running = conversation?.state === "running";
  const busy = running || send.isPending || openCurrent.isPending;
  const error = send.error ?? openCurrent.error ?? stop.error ?? query.error;
  const submit = useCallback(
    (payload: MessagePayload) => {
      const text = payload.text.trim();
      if (!text || busy) return;
      const retry = send.isError && send.variables.text === text;
      const id = retry ? send.variables.id : globalThis.crypto.randomUUID();
      stop.reset();
      openCurrent.reset();
      send.mutate({ text, id });
    },
    [busy, send, stop, openCurrent],
  );
  const { refetch } = query;
  const { mutate: stopMutation } = stop;
  const retryQuery = useCallback(() => {
    void refetch();
  }, [refetch]);
  const stopReply = useCallback(() => stopMutation(), [stopMutation]);
  const { mutate: openCurrentMutation } = openCurrent;
  const startCurrentChat = useCallback(() => openCurrentMutation(), [openCurrentMutation]);
  const staleNotice = useMemo(
    () =>
      stale ? (
        <Alert
          variant="warning"
          size="sm"
          title="This chat is about a stale battle"
          description={
            currentReady
              ? "A newer battle has started. This chat still discusses the saved results of its original battle."
              : "A newer battle has started. This chat still discusses the original battle. The current summarizer will be available once both agents finish or stop and their results are saved."
          }
          testID="arena-summary-stale-notice"
          style={styles.staleNotice}
        >
          {currentReady ? (
            <Button
              variant="ghost"
              size="sm"
              textStyle={styles.chatLink}
              onPress={startCurrentChat}
              disabled={openCurrent.isPending || send.isPending}
              loading={openCurrent.isPending}
              testID="arena-summary-current-chat"
            >
              Start chat with current summarizer
            </Button>
          ) : null}
        </Alert>
      ) : null,
    [stale, currentReady, startCurrentChat, openCurrent.isPending, send.isPending],
  );
  const items = useMemo(() => summaryStreamItems(conversation), [conversation]);
  const submissionId = send.data?.target.turnId === turnId ? send.variables?.id : undefined;
  const turnPresentation = useMemo(
    () =>
      summaryTurnPresentation(
        conversation,
        submissionId ? { id: submissionId, createdAt: send.submittedAt } : null,
        stop.isPending,
      ),
    [conversation, submissionId, send.submittedAt, stop.isPending],
  );
  const context = useMemo<AgentScreenAgent>(
    () => ({
      serverId,
      id: streamId,
      provider: "opencode",
      workspaceId,
      cwd,
      status: running ? "running" : "idle",
    }),
    [serverId, streamId, workspaceId, cwd, running],
  );
  const interactive = active && isInteractive;
  useKeyboardActionHandler({
    handlerId: `summary-composer:${streamId}`,
    actions: ["message-input.focus", "agent.interrupt"],
    priority: 200,
    enabled: interactive,
    handle: (action) => {
      if (action.id === "message-input.focus") {
        input.current?.focus();
        return true;
      }
      if (!running || stop.isPending || !client) return false;
      stopReply();
      return true;
    },
  });
  const stopButton = useMemo(
    () =>
      running ? (
        <ComposerStopButton
          onPress={stopReply}
          disabled={client === null}
          stopping={stop.isPending}
          testID="arena-summary-stop"
        />
      ) : null,
    [running, stopReply, client, stop.isPending],
  );
  return (
    <View style={styles.container} testID="arena-summary-conversation">
      <ComposerDock fullscreen={fullscreen}>
        <AgentStreamView
          agentId={streamId}
          serverId={serverId}
          context={context}
          streamItems={items}
          streamHead={EMPTY_HEAD}
          turnPresentation={turnPresentation}
          pendingPermissions={EMPTY_PERMISSIONS}
          isAuthoritativeHistoryReady={!query.isPending && !query.isError}
          onOpenWorkspaceFile={openFileInWorkspace}
          historyPagination={HISTORY}
          liveContent={staleNotice}
          readOnly
          arenaChat
        />
        <View style={styles.composer}>
          <ConversationErrors
            error={error}
            conversation={conversation}
            queryFailed={query.isError}
            onRetry={retryQuery}
          />
          <ComposerKeyboardScopeProvider isPaneFocused={interactive} isActiveComposer={interactive}>
            <MessageInput
              ref={input}
              value={draftText}
              onChangeText={draft.editText}
              textReplacement={draft.textReplacement}
              editingSession={editingSession}
              inputMode="summary"
              sendShortcut="enter"
              onSubmit={submit}
              attachments={NO_ATTACHMENTS}
              attachmentMenuItems={NO_ATTACHMENT_MENU}
              cwd={cwd}
              client={client}
              placeholder="Ask about this battle…"
              defaultSendBehavior="steer"
              isSubmitDisabled={
                busy || query.isPending || query.isError || client === null || !draft.isHydrated
              }
              isSubmitLoading={send.isPending}
              disabled={send.isPending}
              isAgentRunning={running}
              activeActionContent={stopButton}
              beforeVoiceContent={running && draftText.trim() ? stopButton : null}
              submitButtonTestID="arena-summary-send"
              submitButtonAccessibilityLabel="Send to summarizing agent"
            />
          </ComposerKeyboardScopeProvider>
        </View>
      </ComposerDock>
    </View>
  );
}

function ConversationErrors({
  error,
  conversation,
  queryFailed,
  onRetry,
}: {
  error: Error | null;
  conversation: ArenaSummaryConversation | null | undefined;
  queryFailed: boolean;
  onRetry: () => void;
}) {
  return (
    <>
      {error ? (
        <View style={styles.errorRow}>
          <Text style={styles.error}>{toErrorMessage(error)}</Text>
          {queryFailed ? (
            <Button size="sm" variant="ghost" onPress={onRetry}>
              Retry
            </Button>
          ) : null}
        </View>
      ) : null}
      {conversation?.error ? <Text style={styles.error}>{conversation.error}</Text> : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  panel: { flex: 1, minHeight: 0 },
  container: { flex: 1, minHeight: 0 },
  composer: { padding: theme.spacing[3], gap: theme.spacing[2] },
  chatLink: { textDecorationLine: "underline" },
  staleNotice: { borderRadius: 0, borderLeftWidth: 0, borderRightWidth: 0 },
  activity: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    padding: theme.spacing[3],
  },
  errorRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.sm, flexShrink: 1 },
}));
