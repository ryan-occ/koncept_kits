import { AiUsagePanel } from "./components/AiUsagePanel";
import { useCallback, useEffect, useRef, useState } from "react";
import { favoriteVehicleKey, type BuildConfig, type BuildDto, type BuildSummaryDto, type FavoriteVehicle, type UsageDto } from "../../shared/types";
import { defaultBuildName, defaultConfig, syncBuildNameWithVehicle, withVehicle } from "../../shared/defaults";
import type { VehicleCatalogDto } from "../../shared/vehicles";
import { ApiRequestError, api } from "./api";
import { JobRecoveryPanel } from "./components/JobRecoveryPanel";
import { Sidebar } from "./components/Sidebar";
import { BuildForm } from "./components/BuildForm";
import { DrawingsStep } from "./components/DrawingsStep";
import { RendersStep } from "./components/RendersStep";
import { ExportStep } from "./components/ExportStep";
import { VehicleLibraryCard } from "./components/VehicleLibraryCard";

export type Step = "build" | "drawings" | "renders" | "export";
const STEPS: Array<{ id: Step; label: string }> = [
  { id: "build", label: "Build" },
  { id: "drawings", label: "Drawings" },
  { id: "renders", label: "Renders" },
  { id: "export", label: "Export" },
];

export function approvedAndCurrent(build: BuildDto | null): boolean {
  return !!build?.drawingSet && build.drawingSet.status === "approved" && !build.drawingSet.stale;
}

function initialStep(build: BuildDto): Step {
  if (build.job && !build.job.done) return build.job.kind === "renders" ? "renders" : "drawings";
  if (approvedAndCurrent(build)) return "renders";
  if (build.drawingSet) return "drawings";
  return "build";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function App() {
  const [builds, setBuilds] = useState<BuildSummaryDto[] | null>(null);
  const [build, setBuild] = useState<BuildDto | null>(null);
  const [step, setStep] = useState<Step>("build");
  const [usage, setUsage] = useState<UsageDto | null>(null);
  const [favoriteVehicles, setFavoriteVehicles] = useState<FavoriteVehicle[]>([]);
  const [favoriteGroups, setFavoriteGroups] = useState<string[]>([]);
  const [favoriteBackupReport, setFavoriteBackupReport] = useState<{ kind: "success" | "error"; message: string; details?: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [vehicleCatalog, setVehicleCatalog] = useState<VehicleCatalogDto | null>(null);
  const [saving, setSaving] = useState<"idle" | "pending" | "saving" | "saved">("idle");
  const [connectionLost, setConnectionLost] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const actionLock = useRef(false);
  const selection = useRef(0);
  const [opening, setOpening] = useState(false);
  const pendingPatch = useRef<{ name?: string; config?: BuildConfig } | null>(null);
  const saveTimer = useRef<number | null>(null);

  const refreshList = useCallback(async () => {
    const [list, u] = await Promise.all([api.listBuilds(), api.usage()]);
    setBuilds(list);
    setUsage(u);
    return list;
  }, []);

  const open = useCallback(async (id: number) => {
    const token = ++selection.current;
    setOpening(true);
    setError(null);
    setConnectionLost(false);
    try {
      const next = await api.getBuild(id);
      if (token !== selection.current) return;
      setBuild(next);
      setStep(initialStep(next));
    } catch (e) {
      if (token === selection.current) setError(errorText(e));
    } finally { if (token === selection.current) setOpening(false); }
  }, []);

  useEffect(() => {
    refreshList()
      .then(list => {
        let saved: number | undefined;
        try { saved = Number(sessionStorage.getItem("koncept-selected-build")); } catch { /* storage unavailable */ }
        const target = list.find(item => item.id === saved) ?? list[0];
        if (target) void open(target.id);
      })
      .catch(e => { setBuilds([]); setError(errorText(e)); });
  }, [refreshList, open]);

  useEffect(() => {
    // Menus fall back to the built-in list until the library's additions arrive.
    api.vehicleCatalog().then(setVehicleCatalog).catch(e => setError(errorText(e)));
  }, []);

  useEffect(() => {
    Promise.all([api.listFavoriteVehicles(), api.listFavoriteGroups()])
      .then(([vehicles, groups]) => {
        setFavoriteVehicles(vehicles);
        setFavoriteGroups(groups);
      })
      .catch(e => setError(errorText(e)));
  }, []);

  const toggleFavoriteVehicle = async (favorite: FavoriteVehicle, isFavorite: boolean) => {
    setError(null);
    try {
      const existing = favoriteVehicles.find(item => favoriteVehicleKey(item) === favoriteVehicleKey(favorite));
      if (isFavorite && existing?.groupName === favorite.groupName) {
        await api.deleteFavoriteVehicle(favorite);
        const key = favoriteVehicleKey(favorite);
        setFavoriteVehicles(current => current.filter(item => favoriteVehicleKey(item) !== key));
      } else {
        const saved = await api.saveFavoriteVehicle(favorite);
        setFavoriteVehicles(current => [
          ...current.filter(item => favoriteVehicleKey(item) !== favoriteVehicleKey(saved)),
          saved,
        ].sort((a, b) => `${a.groupName} ${a.make} ${a.model} ${a.year}`.localeCompare(`${b.groupName} ${b.make} ${b.model} ${b.year}`)));
      }
    } catch (e) {
      setError(errorText(e));
    }
  };

  const createFavoriteGroup = async (name: string): Promise<string | null> => {
    setError(null);
    try {
      const saved = await api.createFavoriteGroup(name);
      setFavoriteGroups(current => current.some(group => group.toLocaleLowerCase() === saved.toLocaleLowerCase())
        ? current
        : [...current, saved].sort((a, b) => a.localeCompare(b)));
      return saved;
    } catch (e) {
      setError(errorText(e));
      return null;
    }
  };

  const exportFavoriteBackup = async () => {
    setFavoriteBackupReport(null);
    try {
      const backup = await api.exportFavoriteBackup();
      const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `vanguard-draft-favorites-${backup.exportedAt.slice(0, 10)}.json`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      setFavoriteBackupReport({ kind: "success", message: "Favorite vehicles and groups were exported to a JSON backup." });
    } catch (e) {
      setFavoriteBackupReport({ kind: "error", message: errorText(e) });
    }
  };

  const importFavoriteBackup = async (file: File) => {
    setFavoriteBackupReport(null);
    let backup: unknown;
    try {
      backup = JSON.parse(await file.text());
    } catch {
      setFavoriteBackupReport({ kind: "error", message: "This file is not valid JSON. Nothing was imported." });
      return;
    }
    try {
      const result = await api.importFavoriteBackup(backup);
      setFavoriteVehicles(result.favorites);
      setFavoriteGroups(result.groups);
      const noun = result.importedCount === 1 ? "vehicle" : "vehicles";
      setFavoriteBackupReport({
        kind: "success",
        message: `Imported ${result.importedCount} ${noun}. Matching saved vehicles were updated; other saved vehicles were kept.`,
      });
    } catch (e) {
      setFavoriteBackupReport({
        kind: "error",
        message: e instanceof Error ? e.message : String(e),
        details: e instanceof ApiRequestError ? e.details : undefined,
      });
    }
  };

  // Save edits shortly after the user stops changing things; actions flush first.
  const flush = useCallback(async () => {
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const patch = pendingPatch.current;
    if (!patch || !build) return build;
    pendingPatch.current = null;
    setSaving("saving");
    try {
      const next = await api.updateBuild(build.id, patch);
      // Keep anything typed while the save was in flight; take the server's derived state (stale flags etc.).
      setBuild(current => {
        if (!current || current.id !== next.id) return current;
        return pendingPatch.current ? { ...next, name: current.name, config: current.config } : next;
      });
      setSaving("saved");
      void refreshList().catch(() => {});
      return next;
    } catch (e) {
      setSaving("idle");
      setError(errorText(e));
      throw e;
    }
  }, [build, refreshList]);

  const queueSave = (patch: { name?: string; config?: BuildConfig }) => {
    if (!build || opening || jobRunning || connectionLost || actionLock.current) return;
    const name = patch.name !== undefined
      ? patch.name
      : patch.config
        ? syncBuildNameWithVehicle(build.name, build.config, patch.config)
        : build.name;
    const nextPatch = name !== build.name ? { ...patch, name } : patch;
    pendingPatch.current = { ...pendingPatch.current, ...nextPatch };
    setBuild({ ...build, ...nextPatch } as BuildDto);
    setSaving("pending");
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => { void flush().catch(() => {}); }, 600);
  };

  useEffect(() => {
    if (build) { try { sessionStorage.setItem("koncept-selected-build", String(build.id)); } catch { /* storage unavailable */ } }
  }, [build?.id]);

  // Sequential GET polling: no overlapping requests and no generation replay.
  const jobRunning = !!build?.job && !build.job.done;
  const needsPolling = !opening && (jobRunning || connectionLost);
  useEffect(() => {
    if (!needsPolling || !build) return;
    const id = build.id;
    const token = selection.current;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const next = await api.getBuild(id);
        if (cancelled || token !== selection.current) return;
        setBuild(current => current?.id === id ? next : current);
        setConnectionLost(false);
        if (!next.job || next.job.done) {
          void refreshList().catch(() => {});
          return;
        }
      } catch {
        if (cancelled || token !== selection.current) return;
        setConnectionLost(true);
      }
      if (!cancelled) timer = window.setTimeout(poll, 2000);
    };
    timer = window.setTimeout(poll, 2000);
    return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [needsPolling, build?.id, refreshList]);

  /** Runs an action after saving pending edits; shows its error in the banner. */
  const act = async (fn: (id: number) => Promise<BuildDto>) => {
    if (!build || opening || actionLock.current || connectionLost) return;
    actionLock.current = true;
    setSubmitting(true);
    const token = selection.current;
    const id = build.id;
    setError(null);
    try {
      await flush();
      const next = await fn(id);
      if (token !== selection.current) return;
      setBuild(next);
      void refreshList();
      return next;
    } catch (e) {
      if (token === selection.current) {
        setError(errorText(e));
        if (e instanceof ApiRequestError && (e.code === "NETWORK" || e.code === "JOB_RUNNING" || e.status >= 500)) setConnectionLost(true);
      }
      return undefined;
    } finally { actionLock.current = false; setSubmitting(false); }
  };

  const newBuild = async () => {
    if (actionLock.current || opening) return;
    const token = ++selection.current;
    setError(null);
    setConnectionLost(false);
    try {
      await flush();
      const config = defaultConfig();
      const created = await api.createBuild(defaultBuildName(config), config);
      await refreshList();
      if (token !== selection.current) return;
      setBuild(created);
      setStep("build");
    } catch (e) {
      setError(errorText(e));
    }
  };

  /**
   * Drawings, part sizes and fit checks are only as accurate as the car's verified profile,
   * so offer to verify it first. Declining goes back to the Build step, where the profile card is.
   */
  const generateDrawings = async () => {
    if (!build || actionLock.current || connectionLost) return;
    const token = selection.current;
    const { make, model, year } = build.config;
    const profile = await api.vehicleProfile({ make, model, year }).catch(() => null);
    if (token !== selection.current) return;
    if (profile?.status !== "verified" && !window.confirm(
      `The ${year} ${make} ${model} has no verified vehicle profile yet. Drawings, part sizes and fit checks are more accurate ` +
      `once the car is researched and verified (Build step, Vehicle profile).\n\nGenerate drawings anyway?`,
    )) {
      setStep("build");
      return;
    }
    await act(api.generateDrawings);
  };

  /** Copies the car and kit settings into a new build, so a variation doesn't mean re-entering everything. */
  const duplicateBuild = async () => {
    if (!build || opening || actionLock.current) return;
    const token = ++selection.current;
    setError(null);
    try {
      await flush();
      const copy = await api.duplicateBuild(build.id);
      await refreshList();
      if (token !== selection.current) return;
      setBuild(copy);
      setStep("build");
    } catch (e) {
      setError(errorText(e));
    }
  };

  const deleteBuild = async () => {
    if (!build || !window.confirm(`Delete "${build.name}" with its drawings and renders? This can't be undone.`)) return;
    try {
      await api.deleteBuild(build.id);
      ++selection.current;
      setConnectionLost(false);
      pendingPatch.current = null;
      setBuild(null);
      const list = await refreshList();
      if (list[0]) void open(list[0].id);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const locked = opening || jobRunning || connectionLost || submitting;
  const stepEnabled = (id: Step) => id === "build" || id === "drawings" || approvedAndCurrent(build);
  const stepDone = (id: Step) =>
    (id === "build" && !!build?.drawingSet) ||
    (id === "drawings" && approvedAndCurrent(build)) ||
    (id === "renders" && approvedAndCurrent(build) && !!build?.renders.some(r => r.current));

  return (
    <div className="app">
      <Sidebar
        builds={builds}
        selectedId={build?.id ?? null}
        usage={usage}
        onSelect={async id => { if (actionLock.current) return; await flush().catch(() => {}); void open(id); }}
        onNew={() => { if (!actionLock.current) void newBuild(); }}
      />
      <main className="main">
        <AiUsagePanel />
        {!build ? (
          <div className="empty">
            <h1>Draw it first, render it once</h1>
            <p className="panel-intro">
              Configure a car and kit, approve low-cost technical drawings, then make photoreal renders from the approved drawings.
            </p>
            {error && <div className="banner error" role="alert">{error}</div>}
            <button className="btn primary" onClick={newBuild} disabled={builds === null}>New build</button>
          </div>
        ) : (
          <div className="main-inner">
            {/* The name is an editable field, so the page title is given to screen readers separately. */}
            <h1 className="visually-hidden">{build.name}</h1>
            <div className="topbar">
              <input
                className="name-input"
                aria-label="Build name"
                value={build.name}
                disabled={locked}
                maxLength={80}
                onChange={e => queueSave({ name: e.target.value })}
                onBlur={() => { if (!build.name.trim()) queueSave({ name: defaultBuildName(build.config) }); }}
              />
              <span className="save-state" aria-live="polite">
                {saving === "pending" || saving === "saving" ? "Saving…" : saving === "saved" ? "Saved" : ""}
              </span>
              <button className="btn" onClick={duplicateBuild} disabled={locked} title="New build with the same car and kit settings">Duplicate</button>
              <button className="btn danger" onClick={deleteBuild} disabled={locked}>Delete</button>
            </div>

            <nav aria-label="Build steps">
              <ol className="stepper">
                {STEPS.map((s, i) => (
                  <li key={s.id}>
                    <button
                      className={`step${stepDone(s.id) ? " done" : ""}`}
                      aria-current={step === s.id ? "step" : undefined}
                      disabled={!stepEnabled(s.id)}
                      title={stepEnabled(s.id) ? undefined : "Approve the drawings first"}
                      onClick={() => setStep(s.id)}
                    >
                      <span className="step-dot">{stepDone(s.id) ? "✓" : i + 1}</span>
                      {s.label}
                    </button>
                  </li>
                ))}
              </ol>
            </nav>

            {error && <div className="banner error" role="alert">{error}</div>}

            {connectionLost && <div className="banner warn" role="status">Connection lost or request outcome uncertain. Reconnecting to saved progress; no generation request will be repeated.</div>}
            {build.job && <JobRecoveryPanel key={String(build.id) + ":" + (build.job.retry?.id ?? build.job.startedAt)} build={build} disabled={locked} onRetry={items => {
              const job = build.job;
              if (!job?.retry || !job.done) return Promise.resolve(undefined);
              return act(id => api.retryJob(id, job.retry!.id, job.startedAt, items));
            }} />}

            {step === "build" && (
              <BuildForm
                config={build.config}
                favorites={favoriteVehicles}
                favoriteGroups={favoriteGroups}
                favoriteBackupReport={favoriteBackupReport}
                onToggleFavorite={toggleFavoriteVehicle}
                onCreateFavoriteGroup={createFavoriteGroup}
                onExportFavorites={exportFavoriteBackup}
                onImportFavorites={importFavoriteBackup}
                hasDrawings={!!build.drawingSet}
                disabled={locked}
                onChange={config => queueSave({ config })}
                onNext={() => setStep("drawings")}
                catalog={vehicleCatalog?.catalog}
                vehiclePanel={(
                  <VehicleLibraryCard
                    car={{ make: build.config.make, model: build.config.model, year: build.config.year }}
                    aiMode={usage?.aiMode ?? null}
                    catalog={vehicleCatalog}
                    disabled={locked}
                    onCatalogChange={setVehicleCatalog}
                    onPickCar={car => queueSave({ config: withVehicle({ ...build.config, trim: undefined }, car.make, car.model, car.year) })}
                  />
                )}
              />
            )}
            {step === "drawings" && (
              <DrawingsStep
                key={build.id}
                build={build}
                blocked={locked}
                usage={usage}
                onGenerate={generateDrawings}
                onRedraw={(views, notes) => act(id => api.redraw(id, views, notes))}
                onApprove={async () => { const next = await act(api.approve); if (next) setStep("renders"); }}
                onReopen={() => act(api.reopen)}
                onEditBuild={() => setStep("build")}
              />
            )}
            {step === "renders" && (
              <RendersStep
                build={build}
                blocked={locked}
                onRender={angles => act(id => api.render(id, angles))}
                onNext={() => setStep("export")}
              />
            )}
            {step === "export" && (
              <ExportStep build={build} onError={setError} />
            )}
          </div>
        )}
      </main>
    </div>
  );
}
