// Loads a scan's structural elements, keeps them up to date and sends the user's reviews.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  confirmHighConfidenceElements,
  detectElements,
  fetchElements,
  reviewElement,
} from "../../../app/data/api";
import type { ElementDetection, ElementReview, StructuralElement } from "../../../app/data/types";
import { useRealtime } from "../../../app/realtime/useRealtime";

const POLL_MS = 3000;

type Loaded = { scanId: string; detection: ElementDetection | null; elements: StructuralElement[] };

// Stable reference, so effects that depend on `elements` don't run on every render.
const NO_ELEMENTS: StructuralElement[] = [];

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function useElements(scanId: string | undefined) {
  const { subscribe } = useRealtime();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<{ scanId: string; message: string } | null>(null);
  const [actionError, setActionError] = useState<{ scanId: string; message: string } | null>(null);
  /** What is being saved right now: "detect", "confirm-all" or an element id. */
  const [busy, setBusy] = useState<string | null>(null);

  // Increased by every request and every local change. A response is used only if
  // nothing newer happened meanwhile, so a slow one can't undo the user's last click.
  const version = useRef(0);

  const refresh = useCallback(async () => {
    if (!scanId) return;
    const mine = ++version.current;
    try {
      const res = await fetchElements(scanId);
      if (mine !== version.current) return;
      setLoaded(res);
      setLoadError(null);
    } catch (e) {
      if (mine === version.current) setLoadError({ scanId, message: messageOf(e) });
    }
  }, [scanId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onMessage = (msg: { scanId?: string }) => {
      if (msg.scanId === scanId) void refresh();
    };
    const unsubscribe = ["elements.started", "elements.done", "elements.updated"].map((type) =>
      subscribe(type, onMessage)
    );
    return () => unsubscribe.forEach((off) => off());
  }, [scanId, subscribe, refresh]);

  // Ignore data that still belongs to the previously opened scan.
  const current = loaded?.scanId === scanId ? loaded : null;
  const detecting = current?.detection?.status === "processing";

  // The WebSocket doesn't reconnect after a drop, so "elements.done" may never arrive.
  useEffect(() => {
    if (!detecting) return;
    // Waits for each answer before asking again, so slow responses can't cancel each other.
    let stopped = false;
    let timer = setTimeout(async function poll() {
      await refresh();
      if (!stopped) timer = setTimeout(poll, POLL_MS);
    }, POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [detecting, refresh]);

  const act = async (key: string, action: (scanId: string) => Promise<void>) => {
    if (!scanId || busy) return;
    setBusy(key);
    setActionError(null);
    try {
      await action(scanId);
    } catch (e) {
      setActionError({ scanId, message: messageOf(e) });
      void refresh(); // e.g. the element was replaced by a newer detection
    } finally {
      setBusy(null);
    }
  };

  const errors = [actionError, loadError].filter((e) => e?.scanId === scanId);

  return {
    elements: current?.elements ?? NO_ELEMENTS,
    detection: current?.detection ?? null,
    loading: !current && errors.length === 0,
    detecting,
    busy,
    error: errors[0]?.message ?? (current?.detection?.status === "failed" ? current.detection.error : undefined),

    detect: () =>
      act("detect", async (id) => {
        await detectElements(id);
        await refresh();
      }),

    confirmAllHighConfidence: () =>
      act("confirm-all", async (id) => {
        await confirmHighConfidenceElements(id);
        await refresh();
      }),

    review: (elementId: string, review: ElementReview) =>
      act(elementId, async () => {
        const updated = await reviewElement(elementId, review);
        version.current++;
        setLoaded((prev) =>
          prev && { ...prev, elements: prev.elements.map((el) => (el.id === updated.id ? updated : el)) }
        );
      }),
  };
}

export type ElementsApi = ReturnType<typeof useElements>;
