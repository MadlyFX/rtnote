import React, { lazy, type ComponentType, type LazyExoticComponent } from "react";
import { waitForChunkLoadRecovery } from "./chunk-load-recovery";

const CHUNK_LOAD_ERROR_PATTERNS = [
  "failed to fetch dynamically imported module",
  "importing a module script failed",
  "error loading dynamically imported module",
  "loading chunk",
  "loading css chunk",
  "unable to preload css",
];

/**
 * Identify transient dynamic import / asset chunk failures caused by network
 * interruptions or stale hashed bundles after a deployment.
 */
export const isChunkLoadError = (error: unknown): boolean => {
  if (!error) return false;
  const name = error instanceof Error ? error.name : "";
  if (name === "ChunkLoadError") return true;
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return CHUNK_LOAD_ERROR_PATTERNS.some((pattern) => message.includes(pattern));
};

export const formatErrorSummary = (error: Error, maxLength = 240): string => {
  const name = error.name?.trim() || "Error";
  const message = error.message?.trim();
  const combined = message ? `${name}: ${message}` : name;
  return combined.length > maxLength ? `${combined.slice(0, maxLength - 1)}…` : combined;
};

export const buildErrorDetailsText = (
  error: Error,
  options?: { componentStack?: string; href?: string },
): string => {
  const lines = [
    `Name: ${error.name || "Error"}`,
    `Message: ${error.message || "(empty)"}`,
  ];
  const href = options?.href ?? (typeof window !== "undefined" ? window.location?.href : undefined);
  if (href) lines.push(`URL: ${href}`);
  if (error.stack) lines.push("", "Stack:", error.stack.trim());
  if (options?.componentStack?.trim()) {
    lines.push("", "Component Stack:", options.componentStack.trim());
  }
  return lines.join("\n");
};

type LazyModule<T extends ComponentType<any>> = { default: T };

/**
 * Load a module, trying once more after a chunk-load failure. An automatic
 * page reload that is already under way takes precedence over the retry.
 */
export const loadWithChunkRetry = async <T>(loader: () => Promise<T>): Promise<T> => {
  try {
    return await loader();
  } catch (error) {
    if (!isChunkLoadError(error)) throw error;
    await waitForChunkLoadRecovery();
    return loader();
  }
};

let retryGeneration = 0;

/**
 * Let panes whose import failed be imported again the next time they mount.
 * Error boundaries call this after they have committed their error screen.
 */
export const allowFailedLazyRetry = () => {
  retryGeneration += 1;
};

/**
 * Drop-in replacement for `React.lazy`, which would otherwise rethrow the
 * first failure until the page is reloaded.
 *
 * The failed component must stay in place until a boundary has shown the
 * error: React renders a suspended pane again when its import settles, and a
 * fresh lazy component at that point would import forever without failing.
 */
export const lazyWithRetry = <T extends ComponentType<any>>(
  loader: () => Promise<LazyModule<T>>,
): ComponentType<React.ComponentProps<T>> => {
  let current: LazyExoticComponent<T> | null = null;
  let failedGeneration: number | null = null;

  const load = () => loadWithChunkRetry(loader).catch((error: unknown) => {
    failedGeneration = retryGeneration;
    throw error;
  });

  const LazyRetryWrapper = (props: React.ComponentProps<T>) => {
    if (!current || (failedGeneration !== null && failedGeneration !== retryGeneration)) {
      failedGeneration = null;
      current = lazy(load);
    }
    return React.createElement(current, props);
  };

  return LazyRetryWrapper;
};
