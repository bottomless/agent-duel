import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { ActivityIndicator, View, type ViewStyle } from "react-native";
import {
  hasAcceptedLegalDocuments,
  legalAcceptanceSchema,
  type AuthMethodsResponse,
  type LegalDocuments,
} from "@getpaseo/protocol/accounts/schemas";
import { useQueryClient } from "@tanstack/react-query";
import { getIsElectron } from "@/constants/platform";
import { useFetchQuery } from "@/data/query";
import { CrashReportReview } from "@/feedback/crash-report-review";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  appOpenedSessionOf,
  decideInstallLaunch,
  markSessionHeld,
  reportAppOpenedOnce,
} from "./app-opened";
import { fetchAuthMethods, fetchCurrentSession, type AccountsEndpoint } from "./client";
import { useAccountsEndpoint } from "./endpoint";
import { resolveAccountGate, type QueryPhase, type AccountGate as AccountGateState } from "./gate";
import { AccountGateKindContext } from "./gate-context";
import {
  useAccountSessionHydrated,
  useAccountSessionStore,
  type AccountSession,
} from "./session-store";
import { recheckAccountSession } from "./session-rejected";
import { SignInScreen } from "./sign-in-screen";
import { UnreachableScreen } from "./unreachable-screen";
import { unreachableCause, type UnreachableCause } from "./unreachable";
import { GateWindowChrome } from "./gate-window-chrome";
import { TermsAcceptanceModal } from "./terms-acceptance-modal";
import { UpdateRequired } from "./update-required";

const STALE_TIME_MS = 5 * 60 * 1000;

function phaseOf(status: "pending" | "success" | "error"): QueryPhase {
  return status;
}

function methodsGateInput(methods: AuthMethodsResponse | undefined) {
  return {
    updateRequired: methods?.updateRequired ?? false,
    accountsEnabled: methods?.enabled ?? false,
    methods: methods?.methods ?? [],
  };
}

function requireEndpoint(endpoint: AccountsEndpoint | null): AccountsEndpoint {
  if (!endpoint) {
    throw new Error("No daemon endpoint for accounts");
  }
  return endpoint;
}

/**
 * Renders the sign-in screen in place of the app until an account is
 * established. This is presentation only — the daemon refuses unauthenticated
 * WebSocket and API traffic on its own, so a gate that fails open never exposes
 * anything.
 */
export function AccountGate({ children }: { children: ReactNode }): ReactNode {
  const endpoint = useAccountsEndpoint();
  const hydrated = useAccountSessionHydrated();
  const session = useAccountSessionStore((store) => store.session);
  const expired = useAccountSessionStore((store) => store.expired);
  const checkRequest = useAccountSessionStore((store) => store.checkRequest);
  const expireSession = useAccountSessionStore((store) => store.expireSession);
  const updateUser = useAccountSessionStore((store) => store.updateUser);

  const queryClient = useQueryClient();
  const methodsQuery = useFetchQuery({
    queryKey: methodsQueryKey(endpoint),
    dataShape: "value",
    enabled: endpoint !== null,
    staleTimeMs: STALE_TIME_MS,
    queryFn: () => fetchAuthMethods(requireEndpoint(endpoint)),
  });

  const sessionToken = session?.token ?? null;
  const sessionQuery = useFetchQuery({
    queryKey: sessionQueryKey(endpoint, sessionToken),
    dataShape: "value",
    enabled: endpoint !== null && sessionToken !== null,
    staleTimeMs: STALE_TIME_MS,
    queryFn: () => fetchCurrentSession(requireEndpoint(endpoint), sessionToken ?? ""),
  });

  // The anonymous sign-in counts' local marks. The launch is settled when the gate mounts, so a
  // first launch that never reaches accounts keeps its first. A held session marks the install
  // as returning; an expired token counts, since it is present at hydration before the session
  // check clears it.
  useEffect(() => {
    if (getIsElectron()) void decideInstallLaunch();
  }, []);
  useEffect(() => {
    if (sessionToken) void markSessionHeld();
  }, [sessionToken]);

  const resolvedSession = sessionQuery.data;
  const documents = methodsQuery.data?.legal;
  const accountUser = resolvedSession?.user ?? session?.user;
  const accepted = documents
    ? hasAcceptedLegalDocuments(accountUser?.legalAcceptance, documents)
    : legalAcceptanceSchema.safeParse(accountUser?.legalAcceptance).success;
  useEffect(() => {
    if (resolvedSession === undefined) {
      return;
    }
    if (resolvedSession === null) {
      expireSession();
      return;
    }
    updateUser(resolvedSession.user);
  }, [expireSession, resolvedSession, updateUser]);

  // A request refused for a rejected session asks for this check (`session-rejected.ts`). It asks
  // the daemon directly rather than refetching the session query: a refetch can drop the app
  // shell for a moment, and with it the composer that is putting the refused message back. A
  // session the control plane still accepts is forwarded again by the same request.
  // A check with no answer is asked again with backoff, so a short outage cannot leave a refused
  // session without a sign-in screen; it never signs out on its own.
  const handledCheckRequest = useRef(0);
  const runningCheck = useRef<AbortController | null>(null);
  useEffect(() => {
    // Only a new request starts a check; a new token or endpoint revalidates through the query.
    if (checkRequest === handledCheckRequest.current || !endpoint || !sessionToken) return;
    handledCheckRequest.current = checkRequest;
    runningCheck.current?.abort();
    const controller = new AbortController();
    runningCheck.current = controller;
    const isCurrent = () => {
      const state = useAccountSessionStore.getState();
      return (
        !controller.signal.aborted &&
        state.checkRequest === checkRequest &&
        state.session?.token === sessionToken
      );
    };
    void recheckAccountSession({
      check: async () => {
        const current = await fetchCurrentSession(endpoint, sessionToken).catch(
          (error: unknown) => {
            if (isCurrent()) useAccountSessionStore.setState({ checkStatus: "failed" });
            throw error;
          },
        );
        if (!isCurrent() || current === null) return false;
        // The account and the current documents, as the control plane has them now: a terms
        // refusal asks for this check, and the terms show once the account has not accepted them.
        // Set in place, so the app shell stays.
        queryClient.setQueryData(sessionQueryKey(endpoint, sessionToken), current);
        const queryKey = methodsQueryKey(endpoint);
        await queryClient.refetchQueries({ queryKey, exact: true });
        if (!isCurrent()) return true;
        // A failed refetch retains the old documents. Never report them as current.
        const methods = queryClient.getQueryState<AuthMethodsResponse>(queryKey);
        const legal = methods?.data?.legal;
        if (methods?.status !== "success" || !legal) {
          useAccountSessionStore.setState({ checkStatus: "failed" });
          return true;
        }
        const alreadyCurrent = hasAcceptedLegalDocuments(current.user.legalAcceptance, legal);
        useAccountSessionStore.setState({ checkStatus: alreadyCurrent ? "current" : "idle" });
        return true;
      },
      isCurrent,
      expire: expireSession,
      signal: controller.signal,
    });
  }, [checkRequest, endpoint, expireSession, queryClient, sessionToken]);
  useEffect(() => () => runningCheck.current?.abort(), []);

  // Every connection made while signed out is refused, so the host never comes online and there
  // is no client to reconnect — the probe closes the one it opened. All three of these are
  // needed the moment an account exists: the bootstrap registers a host that was never
  // registered, the forced probe brings one online past a cooldown that has settled at 30s
  // while it was being refused, and ensureConnectedAll wakes a client that did connect once and
  // is now sitting out its own backoff.
  useEffect(() => {
    if (!sessionToken || !accepted) {
      return;
    }
    const store = getHostRuntimeStore();
    void store.bootstrapConfiguredConnection();
    store.ensureConnectedAll();
    void store.runProbeCycleNow(undefined, { force: true });
  }, [sessionToken, accepted]);

  const retryMethods = useCallback(() => {
    void methodsQuery.refetch();
  }, [methodsQuery]);

  const gate = resolveAccountGate({
    hasEndpoint: endpoint !== null,
    storeHydrated: hydrated,
    methodsPhase: phaseOf(methodsQuery.status),
    ...methodsGateInput(methodsQuery.data),
    hasStoredSession: sessionToken !== null,
    sessionPhase: phaseOf(sessionQuery.status),
    sessionIsValid: resolvedSession != null,
    legalDocumentsAvailable: documents != null,
    hasAcceptedLegalDocuments: accepted,
  });

  // Hosted desktop builds only: a BYOK daemon reports accounts disabled, and the browser harness
  // is not a product. Reported from the screen the person sees, once the gate has settled on it.
  const openedSession = appOpenedSessionOf({
    gate: gate.kind,
    accountsEnabled: methodsQuery.data?.enabled === true,
  });
  useEffect(() => {
    if (!endpoint || !openedSession || !getIsElectron()) return;
    void reportAppOpenedOnce({ endpoint, session: openedSession });
  }, [endpoint, openedSession]);

  return (
    <AccountGateContent
      gate={gate}
      endpoint={endpoint}
      session={session}
      expired={expired}
      documents={documents}
      unreachable={unreachableCause({
        error: methodsQuery.error,
        answered: methodsQuery.status === "success",
      })}
      onRetry={retryMethods}
    >
      {children}
    </AccountGateContent>
  );
}

function methodsQueryKey(endpoint: AccountsEndpoint | null) {
  return ["accounts", "methods", endpoint?.baseUrl ?? null] as const;
}

function sessionQueryKey(endpoint: AccountsEndpoint | null, sessionToken: string | null) {
  return ["accounts", "session", endpoint?.baseUrl ?? null, sessionToken] as const;
}

interface AccountGateContentProps {
  gate: AccountGateState;
  endpoint: AccountsEndpoint | null;
  session: AccountSession | null;
  expired: boolean;
  documents: LegalDocuments | null | undefined;
  /** Who did not answer, for the unreachable screen. */
  unreachable?: UnreachableCause;
  onRetry: () => void;
  children: ReactNode;
}

const checkingStyle: ViewStyle = { flex: 1, alignItems: "center", justifyContent: "center" };

export function AccountGateContent({
  gate,
  endpoint,
  session,
  expired,
  documents,
  unreachable = "daemon",
  onRetry,
  children,
}: AccountGateContentProps) {
  // Crash reports are the desktop app's; the browser harness has none to ask about.
  const crashReview =
    gate.kind === "signed-in" && endpoint && session && getIsElectron() ? (
      <CrashReportReview endpoint={endpoint} sessionToken={session.token} />
    ) : null;
  const app = (
    <AccountGateKindContext.Provider value={gate.kind}>
      {children}
      {crashReview}
    </AccountGateKindContext.Provider>
  );
  if (!endpoint) {
    return app;
  }
  const screen = renderGateScreen({
    gate,
    endpoint,
    session,
    expired,
    documents,
    unreachable,
    onRetry,
  });
  if (!screen) {
    return app;
  }
  return <GateWindowChrome>{screen}</GateWindowChrome>;
}

/** The screen shown in place of the app, or null when the app itself shows. */
function renderGateScreen({
  gate,
  endpoint,
  session,
  expired,
  documents,
  unreachable,
  onRetry,
}: Omit<AccountGateContentProps, "children" | "endpoint" | "unreachable"> & {
  endpoint: AccountsEndpoint;
  unreachable: UnreachableCause;
}): ReactNode {
  if (gate.kind === "signed-out" && documents) {
    return (
      <SignInScreen
        key={`${documents.termsVersion}:${documents.privacyPolicyVersion}`}
        endpoint={endpoint}
        methods={gate.methods}
        documents={documents}
        expired={expired}
      />
    );
  }
  if (gate.kind === "update-required") {
    return <UpdateRequired />;
  }
  if (gate.kind === "unreachable") {
    return <UnreachableScreen cause={unreachable} endpoint={endpoint.baseUrl} onRetry={onRetry} />;
  }
  if (gate.kind === "checking") {
    return (
      <View style={checkingStyle}>
        <ActivityIndicator accessibilityLabel="Checking your account" />
      </View>
    );
  }
  if (gate.kind === "acceptance-required" && session && documents) {
    return (
      <TermsAcceptanceModal
        key={`${session.user.id}:${documents.termsVersion}:${documents.privacyPolicyVersion}`}
        endpoint={endpoint}
        session={session}
        documents={documents}
      />
    );
  }
  return null;
}
