import { AutoDreamCard } from "@/app/components/dream";
import { PageHeader } from "@/app/components/page-header";
import { DesktopAppCard, UpdatesCard } from "@/app/components/updates";
import { VersionLine } from "@/app/components/version";

/**
 * Settings: the opt-in plugin update check, opt-in auto dream and the
 * desktop app, nothing else. All three are the host's (/host/updates,
 * /host/dream, /host/app), not the module's.
 * The library's own config is still set through POST /host/config.
 */
export function Settings() {
  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        description="Everything here is local. Nothing in this app reaches the network by itself, apart from the update check and auto dream below once you turn them on, and the desktop app download when you ask for it."
      />
      <VersionLine className="bg-card rounded-lg border p-4" />
      <UpdatesCard />
      <AutoDreamCard />
      <DesktopAppCard />
      <p className="text-muted-foreground text-xs">
        Reverie shares its foundation with{" "}
        <a
          href="https://github.com/starside-io/plugin-seed"
          target="_blank"
          rel="noreferrer"
          className="text-foreground underline underline-offset-2"
        >
          plugin-seed
        </a>
        , the open template for local-first plugins. The link opens GitHub in your browser.
      </p>
    </div>
  );
}
