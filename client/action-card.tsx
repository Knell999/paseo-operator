import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginTimelineItemProps, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { ActionView } from "../shared/events";
import { resolveActionRpc } from "../shared/rpc";
import { useOptionalFeed } from "./feed-store";
import { actionOutcome, resolveInput, showOutcome } from "./outcomes";
import { runRpcAction } from "./rpc-action";
import { strings } from "./strings";

function createStyles(theme: PluginTheme, compact: boolean) {
  return {
    card: {
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: 10,
      backgroundColor: theme.colors.surface1,
      padding: compact ? 10 : 14,
      gap: 8,
    },
    header: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
    kind: { color: theme.colors.foreground, fontSize: 14, lineHeight: 20, fontWeight: "600" },
    badge: { borderRadius: 6, borderWidth: 1, paddingHorizontal: 6, paddingVertical: 1 },
    badgeText: { fontSize: 11, lineHeight: 16, fontWeight: "600" },
    row: { gap: 2 },
    label: { color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 },
    value: { color: theme.colors.foreground, fontSize: 13, lineHeight: 18 },
    mono: {
      color: theme.colors.foreground,
      fontSize: 12,
      lineHeight: 17,
      fontFamily: Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" }),
      backgroundColor: theme.colors.surface2,
      borderRadius: 6,
      padding: 8,
    },
    muted: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 16 },
    result: { color: theme.colors.foreground, fontSize: 12, lineHeight: 16 },
    buttons: { flexDirection: "row", gap: 8, marginTop: 4 },
    primary: {
      backgroundColor: theme.colors.accent,
      borderRadius: 8,
      paddingHorizontal: 14,
      paddingVertical: compact ? 10 : 7,
    },
    primaryText: { color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" },
    secondary: {
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      paddingHorizontal: 14,
      paddingVertical: compact ? 10 : 7,
      backgroundColor: theme.colors.surface2,
    },
    secondaryText: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" },
    disabled: { opacity: 0.5 },
  } as const;
}

type CreateCardStyles = typeof createStyles;
type CardStyles = ReturnType<CreateCardStyles>;

function statusColor(theme: PluginTheme, action: ActionView): string {
  switch (action.status) {
    case "pending":
    case "executing":
      return theme.colors.statusWarning;
    case "executed":
      return action.result?.firstPromptFailed ? theme.colors.statusWarning : theme.colors.statusSuccess;
    case "failed":
    case "unknown":
      return theme.colors.statusDanger;
    default:
      return theme.colors.foregroundMuted;
  }
}

function Field({ label, value, mono, styles }: { label: string; value: string | null; mono?: boolean; styles: CardStyles }) {
  if (!value) return null;
  return (
    <View style={styles.row}>
      <Text style={styles.label}>{label}</Text>
      <Text selectable style={mono ? styles.mono : styles.value}>
        {value}
      </Text>
    </View>
  );
}

/** Target, action, full content, "실행"/"거부", and the stored result. */
export function ActionCard({
  action,
  theme,
  compact,
  stale,
}: {
  action: ActionView;
  theme: PluginTheme;
  compact: boolean;
  stale?: boolean;
}) {
  const styles = useMemo(() => createStyles(theme, compact), [theme, compact]);
  const resolve = useRpc(resolveActionRpc);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const color = statusColor(theme, action);
  const p = action.params;

  const press = async (decision: "execute" | "reject") => {
    if (busy) return;
    setBusy(true);
    try {
      await runRpcAction(resolve, resolveInput(action.id, decision), {
        onDone: (result) => showOutcome(toast, actionOutcome(result)),
        onError: (message) => toast.error(strings.errors.rpcFailed(message)),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.card} accessibilityLabel={`${strings.actionKind[action.kind]}, ${strings.actionStatus[action.status]}`}>
      <View style={styles.header}>
        <Text style={styles.kind}>{strings.actionKind[action.kind]}</Text>
        <View style={[styles.badge, { borderColor: color }]}>
          <Text style={[styles.badgeText, { color }]}>{strings.actionStatus[action.status]}</Text>
        </View>
      </View>
      <Field
        label={strings.target}
        value={action.target.agentId ? `${action.target.agentTitle ?? "(제목 없음)"} (${action.target.agentId})` : null}
        styles={styles}
      />
      {action.kind === "create_agent" ? (
        <>
          <Field label={strings.workspace} value={action.target.workspaceName ?? action.target.workspaceId} styles={styles} />
          <Field label={strings.provider} value={p.provider} styles={styles} />
          <Field label={strings.title} value={p.title} styles={styles} />
        </>
      ) : null}
      {action.kind === "send_prompt" && p.behavior ? (
        <Field label={strings.delivery} value={strings.behavior[p.behavior]} styles={styles} />
      ) : null}
      {action.kind === "permission_response" ? (
        <>
          <Field label={strings.tool} value={p.toolName} styles={styles} />
          <Field label={strings.requestTitle} value={p.requestTitle} styles={styles} />
          <Field label={strings.requestDescription} value={p.requestDescription} styles={styles} />
          <Field label={strings.command} value={p.command} mono styles={styles} />
          <Field label="결정" value={p.decision ? strings.decision[p.decision] : null} styles={styles} />
        </>
      ) : null}
      <Field label={strings.prompt} value={p.prompt} mono styles={styles} />
      {action.result ? <Text style={styles.result}>{action.result.message}</Text> : null}
      {action.link === "linked" ? <Text style={styles.muted}>{strings.linkLinked}</Text> : null}
      {action.link === "unconfirmed" ? <Text style={styles.muted}>{strings.linkUnconfirmed}</Text> : null}
      {stale ? <Text style={styles.muted}>{strings.cardStale}</Text> : null}
      {action.status === "pending" && !stale ? (
        <View style={styles.buttons}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${strings.execute}: ${strings.actionKind[action.kind]}`}
            disabled={busy}
            onPress={() => void press("execute")}
            style={[styles.primary, busy ? styles.disabled : null]}
          >
            <Text style={styles.primaryText}>{busy ? strings.executing : strings.execute}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${strings.reject}: ${strings.actionKind[action.kind]}`}
            disabled={busy}
            onPress={() => void press("reject")}
            style={[styles.secondary, busy ? styles.disabled : null]}
          >
            <Text style={styles.secondaryText}>{strings.reject}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

type CardData = { action: ActionView };

/**
 * Timeline renderer. The card shows the server's stored state from the feed; the data written
 * into the timeline is only a fallback when the feed is not connected.
 */
export function ActionCardRenderer({ item, theme, layout }: PluginTimelineItemProps<CardData>) {
  const stored = item.data.action;
  const live = useOptionalFeed((state) => (state.connected ? state.actions.get(stored.id) ?? null : null), null);
  return <ActionCard action={live ?? stored} theme={theme} compact={layout.compact} stale={live === null} />;
}
