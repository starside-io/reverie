import { useEffect, useState } from "react";

import { dream, type AutoDreamFailure, type DreamProvider, type DreamSettings } from "@/client";
import { NativeSelect } from "@/app/components/fields";
import { SectionCard } from "@/ds/section-card";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";

/**
 * Auto dream, on the Settings screen: the switch, the warning that comes
 * with it, the provider, and Ollama's endpoint and model when Ollama is the
 * one. The settings are the host's (/host/dream), not the module's. Off until
 * the owner turns it on. The most recent auto dream that failed, if any, is
 * one plain line saying why. Plain text and native controls: no chip, no dot.
 */

/** The warning's first sentence, repeated wherever a dream is started. */
export const DREAM_WARNING_LEAD = "Activating might send data to models.";

export const DREAM_WARNING = `${DREAM_WARNING_LEAD} The session's transcript is read by the provider you choose below.`;

const PROVIDERS: Array<{ value: DreamProvider; label: string }> = [
  { value: "claude-cli", label: "Claude CLI" },
  { value: "ollama", label: "Ollama (local endpoint)" },
];

export function AutoDreamCard() {
  const [settings, setSettings] = useState<DreamSettings | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [url, setUrl] = useState("");
  const [model, setModel] = useState("");
  const [lastFailure, setLastFailure] = useState<AutoDreamFailure | null>(null);

  useEffect(() => {
    void dream
      .settings()
      .then((loaded) => {
        setSettings(loaded);
        setLastFailure(loaded.lastAutoFailure ?? null);
        setUrl(loaded.ollamaUrl);
        setModel(loaded.ollamaModel ?? "");
      })
      .catch(() => setLoadFailed(true));
  }, []);

  async function save(patch: Partial<DreamSettings>) {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const next = await dream.save(patch);
      setSettings(next);
      setUrl(next.ollamaUrl);
      setModel(next.ollamaModel ?? "");
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return false;
    } finally {
      setSaving(false);
    }
  }

  return (
    <SectionCard
      title="Auto dream"
      description="Off until you turn it on. When a session in a registered project ends, Reverie skips it if it was short or held nothing worth keeping, and otherwise asks the provider below to draft memories from it."
    >
      {loadFailed ? (
        <p className="text-muted-foreground text-sm">The host did not say how auto dream is set.</p>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <input
                id="auto-dream"
                type="checkbox"
                className="accent-primary size-4"
                checked={settings?.auto ?? false}
                disabled={settings === null || saving}
                onChange={(event) => void save({ auto: event.currentTarget.checked })}
              />
              <Label htmlFor="auto-dream">Draft memories after each session</Label>
            </div>
            <p className="text-warning pl-6 text-sm">{DREAM_WARNING}</p>
          </div>

          <div className="grid max-w-md gap-1.5 pl-6">
            <Label htmlFor="dream-provider">Provider</Label>
            <NativeSelect
              id="dream-provider"
              value={settings?.provider ?? "claude-cli"}
              disabled={settings === null || saving}
              onChange={(event) => void save({ provider: event.currentTarget.value as DreamProvider })}
            >
              {PROVIDERS.map((provider) => (
                <option key={provider.value} value={provider.value}>
                  {provider.label}
                </option>
              ))}
            </NativeSelect>
            <p className="text-muted-foreground text-sm">
              {settings?.provider === "ollama"
                ? "The host sends the transcript to the Ollama server at the address below, which must be on this machine."
                : "Reverie runs the claude command in the background, which reads the transcript and sends it to Anthropic, as any Claude Code session does."}
            </p>
          </div>

          {settings?.provider === "ollama" ? (
            <form
              className="grid max-w-md gap-2 pl-6"
              onSubmit={(event) => {
                event.preventDefault();
                void save({ ollamaUrl: url, ollamaModel: model.trim() === "" ? null : model }).then((ok) => setSaved(ok));
              }}
            >
              <Label htmlFor="dream-ollama-url">Endpoint URL</Label>
              <Input id="dream-ollama-url" value={url} onChange={(event) => setUrl(event.target.value)} />
              <Label htmlFor="dream-ollama-model">Model name</Label>
              <Input
                id="dream-ollama-model"
                value={model}
                placeholder="llama3.2"
                onChange={(event) => setModel(event.target.value)}
              />
              <div className="flex items-center gap-3">
                <Button type="submit" size="sm" variant="outline" disabled={saving}>
                  Save
                </Button>
                {saved ? <p className="text-positive text-sm">Saved.</p> : null}
              </div>
              {settings.ollamaModel === null ? (
                <p className="text-muted-foreground text-sm">Name a model you have pulled. Nothing is drafted until there is one.</p>
              ) : null}
            </form>
          ) : null}

          {error ? <p className="text-negative pl-6 text-sm">{error}</p> : null}

          {lastFailure ? (
            <p className="text-negative pl-6 text-sm">
              The last auto dream that failed, on {lastFailure.at.slice(0, 10)}: {lastFailure.reason}
            </p>
          ) : null}

          <p className="text-muted-foreground pl-6 text-sm">
            Drafts still go to Review, and nothing is kept until you say yes there.
          </p>
        </div>
      )}
    </SectionCard>
  );
}
