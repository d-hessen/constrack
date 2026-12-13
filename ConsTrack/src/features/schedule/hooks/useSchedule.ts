// Loads a project's planned schedule and exposes import / remove actions for the Schedule page.
import { useCallback, useEffect, useState } from "react";
import type { ProjectSchedule } from "../../../app/data/types";
import { deleteSchedule, fetchSchedule, importSchedule } from "../../../app/data/api";

export function useSchedule(projectId: string | undefined) {
  const [schedule, setSchedule] = useState<ProjectSchedule | null>(null);
  const [startDateISO, setStartDateISO] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const reload = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    setError(undefined);
    try {
      const res = await fetchSchedule(projectId);
      setSchedule(res.schedule);
      setStartDateISO(res.startDateISO);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    setSchedule(null);
    setStartDateISO(null);
    reload();
  }, [reload]);

  const runImport = useCallback(
    async (body: Parameters<typeof importSchedule>[1]) => {
      if (!projectId) throw new Error("Choose a project first");
      const res = await importSchedule(projectId, body);
      setSchedule(res.schedule);
      setStartDateISO(res.startDateISO);
    },
    [projectId]
  );

  const remove = useCallback(async () => {
    if (!projectId) return;
    await deleteSchedule(projectId);
    setSchedule(null);
  }, [projectId]);

  return { schedule, startDateISO, loading, error, reload, importSchedule: runImport, removeSchedule: remove };
}
