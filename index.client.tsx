import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import {
  ACTION_CARD_KIND,
  ACTION_CARD_VERSION,
  ActionCardDataSchema,
} from "./shared/events";
import { briefNowRpc } from "./shared/rpc";
import type { ActionView } from "./shared/events";

type CardData = { action: ActionView };
import { ActionCardRenderer } from "./client/action-card";
import { createFeedStore, FeedStoreContext } from "./client/feed-store";
import { briefFromCommandCenter } from "./client/outcomes";
import { OperatorScreen } from "./client/screen";
import { OperatorSettingsScreen } from "./client/settings-screen";
import { OPERATOR_SCREEN_ID, OperatorSidebarItem } from "./client/sidebar-item";
import { strings } from "./client/strings";

export default function contribute(client: PluginClientContext) {
  // Opened here, outside React, so the daemon hears from the app as soon as it connects.
  const store = createFeedStore(client);

  function Screen(props: PluginScreenProps) {
    return (
      <FeedStoreContext.Provider value={store}>
        <OperatorScreen {...props} />
      </FeedStoreContext.Provider>
    );
  }
  function SidebarItem(props: PluginSidebarItemProps) {
    return (
      <FeedStoreContext.Provider value={store}>
        <OperatorSidebarItem {...props} />
      </FeedStoreContext.Provider>
    );
  }
  function Card(props: PluginTimelineItemProps<CardData>) {
    return (
      <FeedStoreContext.Provider value={store}>
        <ActionCardRenderer {...props} />
      </FeedStoreContext.Provider>
    );
  }

  client.addScreen({ id: OPERATOR_SCREEN_ID, title: strings.screenTitle, Component: Screen });
  client.addTimelineRenderer({
    kind: ACTION_CARD_KIND,
    version: ACTION_CARD_VERSION,
    schema: ActionCardDataSchema,
    Component: Card,
  });
  client.addSidebarHeaderItem({ id: OPERATOR_SCREEN_ID, title: strings.sidebarTitle, Component: SidebarItem });
  client.addCommandCenterItem({
    id: "open-operator",
    title: strings.openScreen,
    icon: "RadioTower",
    context: "global",
    onSelect: ({ openScreen }) => openScreen({ screenId: OPERATOR_SCREEN_ID }),
  });
  client.addCommandCenterItem({
    id: "brief-now",
    title: strings.briefNowCommand,
    icon: "Send",
    context: "global",
    onSelect: ({ rpc, openScreen }) =>
      briefFromCommandCenter(
        (input) => rpc(briefNowRpc, input),
        () => openScreen({ screenId: OPERATOR_SCREEN_ID }),
      ),
  });
  client.addSettingsScreen({
    id: "settings",
    title: strings.settingsTitle,
    icon: "SlidersHorizontal",
    Component: OperatorSettingsScreen,
  });
  return () => {
    store.dispose();
  };
}
