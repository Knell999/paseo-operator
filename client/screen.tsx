import type { PluginTheme } from "@getpaseo/plugin";
import { type AgentRef, type PluginScreenProps, useAgent, useAgents, useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { BatchView, OperatorEvent, OperatorStatus } from "../shared/events";
import {
  acknowledgeBatchesRpc,
  acknowledgeEnvironmentRpc,
  acknowledgeFeedLossRpc,
  acknowledgeStateResetRpc,
  briefNowRpc,
  ensureOperatorRpc,
} from "../shared/rpc";
import { ActionCard } from "./action-card";
import { useFeed } from "./feed-store";
import {
  batchAcknowledgeInput,
  batchesOutcome,
  briefOutcome,
  ensureOutcome,
  environmentOutcome,
  feedLossAcknowledgeInput,
  feedLossOutcome,
  resetOutcome,
  showOutcome,
} from "./outcomes";
import { runRpcAction } from "./rpc-action";
import { classifySession, needsAttention, operatorPhase, PHASE_COLOR, SESSION_STATUS_COLOR } from "./status";
import { strings } from "./strings";
import { ClockProvider, RelativeTime } from "./time";

const FEED_ROWS = 100;
const RESOLVED_BATCH_ROWS = 20;

export function createScreenStyles(theme: PluginTheme, compact: boolean) {
  return {
    screen: { flex: 1, backgroundColor: theme.colors.surface0 },
    content: { padding: compact ? 12 : 24, gap: compact ? 16 : 22, maxWidth: 960, width: "100%", alignSelf: "center" },
    section: { gap: 8 },
    sectionTitle: { color: theme.colors.foreground, fontSize: 15, lineHeight: 20, fontWeight: "600" },
    card: {
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: 10,
      backgroundColor: theme.colors.surface1,
      padding: compact ? 10 : 14,
      gap: 8,
    },
    statusRow: { flexDirection: compact ? "column" : "row", gap: compact ? 6 : 12, alignItems: compact ? "flex-start" : "center", flexWrap: "wrap" },
    phase: { flexDirection: "row", alignItems: "center", gap: 6 },
    dot: { width: 8, height: 8, borderRadius: 4 },
    phaseText: { color: theme.colors.foreground, fontSize: 15, lineHeight: 20, fontWeight: "600" },
    meta: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 16 },
    warn: { color: theme.colors.statusWarning, fontSize: 12, lineHeight: 16 },
    danger: { color: theme.colors.statusDanger, fontSize: 12, lineHeight: 16 },
    body: { color: theme.colors.foreground, fontSize: 13, lineHeight: 18 },
    buttons: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    button: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface2,
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: compact ? 10 : 7,
    },
    buttonPrimary: { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
    buttonText: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" },
    buttonPrimaryText: { color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" },
    disabled: { opacity: 0.5 },
    empty: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 18 },
    listRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 8,
      paddingVertical: 6,
      borderBottomWidth: 1,
      borderBottomColor: theme.colors.border,
    },
    rowMain: { flex: 1, gap: 2 },
    rowTitle: { color: theme.colors.foreground, fontSize: 13, lineHeight: 18, fontWeight: "600" },
    rowText: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 16 },
    tag: { fontSize: 11, lineHeight: 16, fontWeight: "600" },
    time: { color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16, minWidth: compact ? 0 : 56 },
  } as const;
}

type CreateScreenStyles = typeof createScreenStyles;
type Styles = ReturnType<CreateScreenStyles>;

function Button({
  label,
  icon,
  onPress,
  primary,
  disabled,
  theme,
  styles,
}: {
  label: string;
  icon: string;
  onPress(): void;
  primary?: boolean;
  disabled?: boolean;
  theme: PluginTheme;
  styles: Styles;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, primary ? styles.buttonPrimary : null, disabled ? styles.disabled : null]}
    >
      <Icon name={icon} size={14} color={primary ? theme.colors.accentForeground : theme.colors.foreground} />
      <Text style={primary ? styles.buttonPrimaryText : styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

function useRpcAction<Input, Output>(call: (input: Input) => Promise<Output>) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = async (input: Input, onDone?: (output: Output) => void) => {
    if (busy) return;
    setBusy(true);
    try {
      await runRpcAction(call, input, {
        onDone,
        onError: (message) => toast.error(strings.errors.rpcFailed(message)),
      });
    } finally {
      setBusy(false);
    }
  };
  return { busy, run, toast };
}

function StatusSection({
  status,
  theme,
  styles,
  openAgent,
}: {
  status: OperatorStatus | null;
  theme: PluginTheme;
  styles: Styles;
  openAgent: ((agentId: string) => void) | null;
}) {
  const phase = operatorPhase(status);
  const ensure = useRpcAction(useRpc(ensureOperatorRpc));
  const brief = useRpcAction(useRpc(briefNowRpc));
  const acknowledge = useRpcAction(useRpc(acknowledgeEnvironmentRpc));
  const resetState = useRpcAction(useRpc(acknowledgeStateResetRpc));
  const ackFeedLoss = useRpcAction(useRpc(acknowledgeFeedLossRpc));
  const operatorId = status?.operator.status === "active" || status?.operator.status === "creating" ? status.operator.id : null;
  const canStart = !status || status.operator.status === "none" || status.operator.status === "retired";
  // A `creating` request that did not finish is retried with the same ID and key.
  const canRetryCreate = status?.operator.status === "creating";
  const reasons = status?.pauseReasons ?? [];
  const stateCorrupt = reasons.some((reason) => reason.code === "state_corrupt");
  const canAcknowledge = reasons.some((reason) => reason.code !== "options_mismatch" && reason.code !== "state_corrupt");
  const optionsMismatch = reasons.some((reason) => reason.code === "options_mismatch");

  return (
    <View style={styles.card}>
      <View style={styles.statusRow}>
        <View style={styles.phase}>
          <View style={[styles.dot, { backgroundColor: theme.colors[PHASE_COLOR[phase]] }]} />
          <Text accessibilityRole="header" style={styles.phaseText}>
            {strings.operatorLabel}: {strings.phase[phase]}
          </Text>
        </View>
        <View style={styles.phase}>
          <Text style={styles.meta}>{strings.lastDispatch}</Text>
          {status?.lastDispatchAt ? (
            <RelativeTime iso={status.lastDispatchAt} mode="ago" style={styles.meta} />
          ) : (
            <Text style={styles.meta}>{strings.neverDispatched}</Text>
          )}
        </View>
        {status && status.pendingReportCount > 0 ? (
          <Text style={styles.meta}>{strings.pendingReports(status.pendingReportCount)}</Text>
        ) : null}
      </View>
      {reasons.map((reason) => (
        <Text key={reason.code} style={styles.warn}>
          {strings.pauseCode[reason.code]}: {reason.detail}
        </Text>
      ))}
      {canAcknowledge ? <Text style={styles.meta}>{strings.acknowledgeHint}</Text> : null}
      {optionsMismatch ? <Text style={styles.danger}>{strings.optionsMismatchHint}</Text> : null}
      {status?.awaitingReattach && reasons.length === 0 ? <Text style={styles.meta}>{strings.awaitingReattach}</Text> : null}
      {status?.recoveryWaiting ? <Text style={styles.warn}>{strings.recoveryWaitingDetail}</Text> : null}
      {status?.operator.lastError ? <Text style={styles.danger}>{strings.createFailed(status.operator.lastError)}</Text> : null}
      {status && (status.feedLoss.count > 0 || status.feedLoss.unreadableLines > 0) ? (
        <View style={styles.buttons}>
          <Text style={styles.danger}>
            {strings.feedLoss(
              status.feedLoss.count,
              status.feedLoss.firstAt,
              status.feedLoss.lastAt,
              status.feedLoss.unreadableLines,
            )}
          </Text>
          <Button
            label={strings.acknowledgeFeedLoss}
            icon="Check"
            disabled={ackFeedLoss.busy}
            theme={theme}
            styles={styles}
            onPress={() =>
              void ackFeedLoss.run(feedLossAcknowledgeInput(status), (result) =>
                showOutcome(ackFeedLoss.toast, feedLossOutcome(result)),
              )
            }
          />
        </View>
      ) : null}
      {status?.problems.map((problem) => (
        <Text key={problem} style={styles.danger}>
          {strings.problem(problem)}
        </Text>
      ))}
      {stateCorrupt ? (
        <Text style={status?.stateReadOnly ? styles.danger : styles.meta}>
          {status?.stateReadOnly ? strings.stateReadOnlyHint : strings.resetStateHint}
        </Text>
      ) : null}
      {status?.operator.note && status.operator.status === "retired" ? (
        <Text style={styles.meta}>{strings.retiredNote(status.operator.note)}</Text>
      ) : null}
      <View style={styles.buttons}>
        {canStart || canRetryCreate ? (
          <Button
            label={canRetryCreate ? strings.retryCreate : strings.startOperator}
            icon="Play"
            primary
            disabled={ensure.busy}
            theme={theme}
            styles={styles}
            onPress={() => void ensure.run({}, (result) => showOutcome(ensure.toast, ensureOutcome(result)))}
          />
        ) : null}
        {operatorId && openAgent ? (
          <Button label={strings.openChat} icon="MessageSquare" theme={theme} styles={styles} onPress={() => openAgent(operatorId)} />
        ) : null}
        {status?.operator.status === "active" ? (
          <Button
            label={strings.briefNow}
            icon="Send"
            disabled={brief.busy}
            theme={theme}
            styles={styles}
            onPress={() => void brief.run({}, (result) => showOutcome(brief.toast, briefOutcome(result)))}
          />
        ) : null}
        {stateCorrupt && !status?.stateReadOnly ? (
          <Button
            label={strings.resetState}
            icon="RotateCcw"
            disabled={resetState.busy}
            theme={theme}
            styles={styles}
            onPress={() => void resetState.run({}, (result) => showOutcome(resetState.toast, resetOutcome(result)))}
          />
        ) : null}
        {canAcknowledge ? (
          <Button
            label={strings.acknowledgeEnvironment}
            icon="ShieldCheck"
            disabled={acknowledge.busy}
            theme={theme}
            styles={styles}
            onPress={() => void acknowledge.run({}, (result) => showOutcome(acknowledge.toast, environmentOutcome(result)))}
          />
        ) : null}
      </View>
    </View>
  );
}

function AttentionRow({
  agentRef,
  theme,
  styles,
  openAgent,
}: {
  agentRef: AgentRef;
  theme: PluginTheme;
  styles: Styles;
  openAgent: ((agentId: string) => void) | null;
}) {
  const agent = useAgent(agentRef);
  if (!agent) return null;
  const key = classifySession(agent);
  const label = key === "permission" ? strings.attention.permission : strings.attention.error;
  const title = agent.title ?? agent.id;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${label}`}
      disabled={!openAgent}
      onPress={() => openAgent?.(agent.id)}
      style={styles.listRow}
    >
      <Text style={[styles.tag, { color: theme.colors[SESSION_STATUS_COLOR[key]] }]}>{label}</Text>
      <View style={styles.rowMain}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {title}
        </Text>
        <Text style={styles.rowText} numberOfLines={1}>
          {agent.cwd}
        </Text>
      </View>
      <RelativeTime iso={agent.lastActivityAt} mode="ago" style={styles.time} />
    </Pressable>
  );
}

function BatchRow({ batch, theme, styles }: { batch: BatchView; theme: PluginTheme; styles: Styles }) {
  const label = strings.batchLabel(batch);
  const color = batch.unresolved
    ? theme.colors.statusWarning
    : batch.state === "rejected"
      ? theme.colors.foregroundMuted
      : theme.colors.statusSuccess;
  return (
    <View style={styles.listRow}>
      <Text style={[styles.tag, { color }]}>{label}</Text>
      <View style={styles.rowMain}>
        <Text style={styles.rowText}>
          {strings.batchKind[batch.kind]} · {strings.batchRange(batch.fromSeq, batch.toSeq, batch.eventCount)}
        </Text>
      </View>
      <RelativeTime iso={batch.closedAt} mode="ago" style={styles.time} />
    </View>
  );
}

function BatchSection({ batches, status, theme, styles }: { batches: readonly BatchView[]; status: OperatorStatus | null; theme: PluginTheme; styles: Styles }) {
  const acknowledge = useRpcAction(useRpc(acknowledgeBatchesRpc));
  const unresolved = useMemo(() => batches.filter((b) => b.unresolved), [batches]);
  const resolved = useMemo(() => batches.filter((b) => !b.unresolved).slice(-RESOLVED_BATCH_ROWS).reverse(), [batches]);
  const dropped = status?.droppedUnresolved;
  const hasDropped = !!dropped && dropped.count > 0;
  return (
    <View style={styles.section}>
      <Text accessibilityRole="header" style={styles.sectionTitle}>
        {strings.sectionBatches}
      </Text>
      {unresolved.length > 0 || hasDropped ? (
        <View style={styles.card}>
          <Text style={styles.rowTitle}>{strings.sectionUnresolved}</Text>
          {hasDropped ? <Text style={styles.warn}>{strings.droppedUnresolved(dropped.count, dropped.fromSeq, dropped.toSeq)}</Text> : null}
          {unresolved.map((batch) => (
            <BatchRow key={batch.messageId} batch={batch} theme={theme} styles={styles} />
          ))}
          <View style={styles.buttons}>
            <Button
              label={strings.acknowledgeBatches}
              icon="Check"
              disabled={acknowledge.busy}
              theme={theme}
              styles={styles}
              onPress={() =>
                void acknowledge.run(
                  // Only what is on screen now; batches that arrive later stay.
                  batchAcknowledgeInput(unresolved, dropped),
                  (result) => showOutcome(acknowledge.toast, batchesOutcome(result)),
                )
              }
            />
          </View>
        </View>
      ) : null}
      {resolved.length > 0 ? (
        <View style={styles.card}>
          {resolved.map((batch) => (
            <BatchRow key={batch.messageId} batch={batch} theme={theme} styles={styles} />
          ))}
        </View>
      ) : unresolved.length === 0 && !hasDropped ? (
        <Text style={styles.empty}>{strings.emptyBatches}</Text>
      ) : null}
    </View>
  );
}

/**
 * Taken from the batch the event went out in, with the same wording as the batch history. An
 * event past the cursor whose batch is no longer in the history only says sending has ended.
 */
function reportState(event: OperatorEvent, status: OperatorStatus | null, batches: readonly BatchView[]): string {
  if (event.digest === "none" || !status) return strings.reportState.none;
  // Events from before a lost record: no batch of the new record covers them.
  if (status.unknownThroughSeq !== null && event.seq <= status.unknownThroughSeq) {
    return strings.reportState.unknownBeforeLoss;
  }
  if (event.seq <= status.reportedThroughSeq) {
    for (let i = batches.length - 1; i >= 0; i -= 1) {
      const batch = batches[i];
      // A batch with nothing new covers no seq and never matches.
      if (
        batch.state !== "rejected" &&
        batch.fromSeq !== null &&
        batch.toSeq !== null &&
        batch.fromSeq <= event.seq &&
        event.seq <= batch.toSeq
      ) {
        return strings.batchLabel(batch);
      }
    }
    return strings.reportState.closed;
  }
  if (status.inFlightThroughSeq !== null && event.seq <= status.inFlightThroughSeq) return strings.reportState.sending;
  return strings.reportState.pending;
}

function eventColor(theme: PluginTheme, event: OperatorEvent): string {
  switch (event.kind) {
    case "turn_failed":
      return theme.colors.statusDanger;
    case "permission_requested":
    case "omitted":
      return theme.colors.statusWarning;
    case "turn_completed":
      return event.directiveActionIds.length > 0 ? theme.colors.accent : theme.colors.statusSuccess;
    default:
      return theme.colors.foregroundMuted;
  }
}

function eventText(event: OperatorEvent): string | null {
  if (event.kind === "omitted" && event.omitted) {
    return strings.omittedDetail(event.omitted.count, event.omitted.fromSeq, event.omitted.toSeq);
  }
  if (event.permission && event.kind === "permission_requested") {
    const p = event.permission;
    return [p.title ?? p.name, p.command].filter(Boolean).join(" · ");
  }
  if (event.permission && event.kind === "permission_resolved") {
    return event.permission.resolution ? strings.decision[event.permission.resolution] : null;
  }
  return event.text;
}

function EventRow({
  event,
  status,
  batches,
  theme,
  styles,
}: {
  event: OperatorEvent;
  status: OperatorStatus | null;
  batches: readonly BatchView[];
  theme: PluginTheme;
  styles: Styles;
}) {
  const kind = event.kind === "turn_completed" && event.directiveActionIds.length > 0 ? strings.directiveTurn : strings.eventKind[event.kind];
  const text = eventText(event);
  const report = reportState(event, status, batches);
  return (
    <View style={styles.listRow}>
      <Text style={[styles.tag, { color: eventColor(theme, event) }]}>{kind}</Text>
      <View style={styles.rowMain}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {event.agentTitle ?? event.agentId ?? strings.eventKind.omitted}
        </Text>
        {text ? (
          <Text style={styles.rowText} numberOfLines={2}>
            {text}
          </Text>
        ) : null}
        {report ? <Text style={styles.rowText}>{report}</Text> : null}
      </View>
      <RelativeTime iso={event.at} mode="ago" style={styles.time} />
    </View>
  );
}

export function OperatorScreen({ theme, host, layout, navigation }: PluginScreenProps) {
  const styles = useMemo(() => createScreenStyles(theme, layout.compact), [theme, layout.compact]);
  const status = useFeed((state) => state.status);
  const actionMap = useFeed((state) => state.actions);
  const batches = useFeed((state) => state.batches);
  const events = useFeed((state) => state.events);
  const connected = useFeed((state) => state.connected);
  const error = useFeed((state) => state.error);
  const hosts = useMemo(() => [host.id], [host.id]);
  const attention = useAgents({ hosts, where: needsAttention, orderBy: ["lastActivityAt", "desc"] });
  const pendingActions = useMemo(
    () =>
      [...actionMap.values()]
        .filter((action) => action.status === "pending" || action.status === "executing")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [actionMap],
  );
  const feedRows = useMemo(() => [...events].reverse().slice(0, FEED_ROWS), [events]);
  const openAgent = navigation ? (agentId: string) => navigation.openAgent({ agentId, serverId: host.id }) : null;

  return (
    <ClockProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        {!connected ? <Text style={styles.warn}>{error ?? "관제 서버에 연결하는 중입니다"}</Text> : null}
        <StatusSection status={status} theme={theme} styles={styles} openAgent={openAgent} />

        <View style={styles.section}>
          <Text accessibilityRole="header" style={styles.sectionTitle}>
            {strings.sectionActions}
          </Text>
          {pendingActions.length === 0 ? <Text style={styles.empty}>{strings.emptyActions}</Text> : null}
          {pendingActions.map((action) => (
            <ActionCard key={action.id} action={action} theme={theme} compact={layout.compact} stale={!connected} />
          ))}
        </View>

        <View style={styles.section}>
          <Text accessibilityRole="header" style={styles.sectionTitle}>
            {strings.sectionAttention}
          </Text>
          {attention.length === 0 ? (
            <Text style={styles.empty}>{strings.emptyAttention}</Text>
          ) : (
            <View style={styles.card}>
              {attention.map((ref) => (
                <AttentionRow key={ref.id} agentRef={ref} theme={theme} styles={styles} openAgent={openAgent} />
              ))}
            </View>
          )}
        </View>

        <BatchSection batches={batches} status={status} theme={theme} styles={styles} />

        <View style={styles.section}>
          <Text accessibilityRole="header" style={styles.sectionTitle}>
            {strings.sectionFeed}
          </Text>
          {feedRows.length === 0 ? (
            <Text style={styles.empty}>{strings.emptyFeed}</Text>
          ) : (
            <View style={styles.card}>
              {feedRows.map((event) => (
                <EventRow key={event.seq} event={event} status={status} batches={batches} theme={theme} styles={styles} />
              ))}
            </View>
          )}
        </View>
      </ScrollView>
    </ClockProvider>
  );
}
