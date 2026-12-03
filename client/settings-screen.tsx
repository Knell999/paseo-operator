import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text } from "react-native";
import { operatorSettings, type OperatorSettingsValues } from "../shared/settings";
import { strings } from "./strings";

type Draft = { model: string; batch: string; periodic: string };
type ErrorText = string | null;

function parseMinutes(text: string, min: number, max: number): number | null {
  const value = Number(text.trim());
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

/** The five settings: automatic reports, urgent timing, batch and periodic intervals, model. */
export function OperatorSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(operatorSettings);
  const toast = useToast();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<ErrorText>(null);
  const ready = settings.status === "ready" ? settings : null;

  useEffect(() => {
    if (ready && draft === null) {
      setDraft({
        model: ready.values.model,
        batch: String(ready.values.completionBatchMinutes),
        periodic: String(ready.values.periodicMinutes),
      });
    }
  }, [ready, draft]);

  if (settings.status === "loading") return <Text style={{ color: theme.colors.foregroundMuted }}>{strings.settings.loading}</Text>;
  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <SettingsSection title={strings.settings.sectionDispatch}>
        <SettingsCard>
          <SettingsAction
            label={strings.settings.invalid}
            hint={settings.error}
            actionLabel={strings.settings.reset}
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }
  const values = settings.values;
  const saveNow = async (next: OperatorSettingsValues) => {
    const ok = await settings.save(next, settings.revision);
    if (ok) toast.show(strings.settings.saved, { variant: "success" });
    else if (settings.saveError) toast.error(settings.saveError);
  };
  const saveDraft = async () => {
    if (!draft) return;
    const batch = parseMinutes(draft.batch, 1, 240);
    const periodic = parseMinutes(draft.periodic, 5, 1440);
    if (batch === null || periodic === null || !draft.model.trim()) {
      setError(strings.settings.invalidNumber);
      return;
    }
    setError(null);
    await saveNow({ ...values, model: draft.model.trim(), completionBatchMinutes: batch, periodicMinutes: periodic });
  };

  return (
    <>
      <SettingsSection title={strings.settings.sectionDispatch}>
        <SettingsCard>
          <SettingsSwitch
            label={strings.settings.enabled}
            hint={strings.settings.enabledHint}
            value={values.enabled}
            disabled={settings.saving}
            onValueChange={(enabled) => void saveNow({ ...values, enabled })}
          />
          <SettingsSwitch
            label={strings.settings.urgentImmediate}
            hint={strings.settings.urgentHint}
            value={values.urgentImmediate}
            disabled={settings.saving}
            onValueChange={(urgentImmediate) => void saveNow({ ...values, urgentImmediate })}
          />
          <SettingsInput
            label={strings.settings.batchMinutes}
            initialValue={String(values.completionBatchMinutes)}
            onChangeText={(batch) => setDraft((d) => (d ? { ...d, batch } : d))}
          />
          <SettingsInput
            label={strings.settings.periodicMinutes}
            initialValue={String(values.periodicMinutes)}
            onChangeText={(periodic) => setDraft((d) => (d ? { ...d, periodic } : d))}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={strings.settings.sectionOperator}>
        <SettingsCard>
          <SettingsInput
            label={strings.settings.model}
            hint={strings.settings.modelHint}
            initialValue={values.model}
            onChangeText={(model) => setDraft((d) => (d ? { ...d, model } : d))}
          />
          <SettingsAction
            label={strings.settings.saveDraft}
            error={error ?? undefined}
            actionLabel={strings.settings.save}
            disabled={settings.saving}
            onPress={() => void saveDraft()}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
