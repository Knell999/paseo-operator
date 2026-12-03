import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginSidebarItemProps, useAgents } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { useFeed } from "./feed-store";
import { needsAttention } from "./status";
import { strings } from "./strings";

export const OPERATOR_SCREEN_ID = "operator";

function createStyles(theme: PluginTheme) {
  return {
    trailing: { flexDirection: "row", gap: 4 },
    badge: {
      minWidth: 18,
      paddingHorizontal: 5,
      borderRadius: 9,
      borderWidth: 1,
      alignItems: "center",
    },
    badgeText: { fontSize: 11, lineHeight: 16, fontWeight: "600" },
    actions: { borderColor: theme.colors.accent },
    actionsText: { color: theme.colors.accent },
    attention: { borderColor: theme.colors.statusWarning },
    attentionText: { color: theme.colors.statusWarning },
  } as const;
}

/** "오퍼레이터" with the number of proposals awaiting approval and of blocked or failed agents. */
export function OperatorSidebarItem({ theme, host, currentScreen, openScreen }: PluginSidebarItemProps) {
  const styles = useMemo(() => createStyles(theme), [theme]);
  const actionMap = useFeed((state) => state.actions);
  const pending = useMemo(() => [...actionMap.values()].filter((a) => a.status === "pending").length, [actionMap]);
  const hosts = useMemo(() => [host.id], [host.id]);
  const attention = useAgents({ hosts, where: needsAttention }).length;
  const trailing =
    pending > 0 || attention > 0 ? (
      <View accessible accessibilityLabel={strings.sidebarBadgeLabel(pending, attention)} style={styles.trailing}>
        {pending > 0 ? (
          <View style={[styles.badge, styles.actions]}>
            <Text style={[styles.badgeText, styles.actionsText]}>{pending}</Text>
          </View>
        ) : null}
        {attention > 0 ? (
          <View style={[styles.badge, styles.attention]}>
            <Text style={[styles.badgeText, styles.attentionText]}>{attention}</Text>
          </View>
        ) : null}
      </View>
    ) : undefined;
  return (
    <SidebarRow
      icon="RadioTower"
      label={strings.sidebarTitle}
      active={currentScreen?.screenId === OPERATOR_SCREEN_ID}
      onPress={() => openScreen({ screenId: OPERATOR_SCREEN_ID })}
      trailing={trailing}
    />
  );
}
