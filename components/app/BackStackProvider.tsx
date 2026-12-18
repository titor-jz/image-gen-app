"use client";

import * as React from "react";

export type BackLayer = {
  id: string;
  onClose: () => void;
};

type BackStackActions = {
  push: (id: string, onClose: () => void) => void;
  pop: (id: string) => void;
};

const BackStackSizeContext = React.createContext<number | null>(null);
const BackStackActionsContext = React.createContext<BackStackActions | null>(null);

const NOOP_STACK: BackStackActions & { size: number } = {
  size: 0,
  push: () => {},
  pop: () => {},
};

export function useBackStack(): BackStackActions & { size: number } {
  const size = React.useContext(BackStackSizeContext);
  const actions = React.useContext(BackStackActionsContext);

  return React.useMemo(() => {
    if (size === null || actions === null) return NOOP_STACK;
    return { size, push: actions.push, pop: actions.pop };
  }, [size, actions]);
}

export function BackStackProvider({ children }: { children: React.ReactNode }) {
  const layersRef = React.useRef<BackLayer[]>([]);
  const [size, setSize] = React.useState(0);

  const push = React.useCallback((id: string, onClose: () => void) => {
    const layers = layersRef.current;
    const existing = layers.findIndex((layer) => layer.id === id);
    if (existing === -1) {
      layers.push({ id, onClose });
    } else {
      // Same id is already in the stack: refresh its callback in place.
      layers[existing] = { id, onClose };
    }
    setSize(layers.length);
  }, []);

  const pop = React.useCallback((id: string) => {
    const layers = layersRef.current;
    const index = layers.findIndex((layer) => layer.id === id);
    if (index === -1) return;
    layers.splice(index, 1);
    setSize(layers.length);
  }, []);

  const actions = React.useMemo<BackStackActions>(() => ({ push, pop }), [push, pop]);

  React.useEffect(() => {
    let disposed = false;
    let removeListener: (() => void) | null = null;

    void (async () => {
      try {
        const { Capacitor } = await import("@capacitor/core");
        if (disposed || Capacitor.isNativePlatform() !== true) return;

        const { App } = await import("@capacitor/app");
        if (disposed) return;

        const handle = await App.addListener("backButton", () => {
          if (disposed) return;
          const layers = layersRef.current;
          const top = layers[layers.length - 1];
          if (top) {
            top.onClose();
            return;
          }
          try {
            void Promise.resolve(App.exitApp()).catch(() => {});
          } catch {
            // Exiting the app is best-effort.
          }
        });

        if (disposed) {
          try {
            void Promise.resolve(handle.remove()).catch(() => {});
          } catch {
            // Ignore a cleanup that the native bridge cannot perform.
          }
          return;
        }

        removeListener = () => {
          try {
            void Promise.resolve(handle.remove()).catch(() => {});
          } catch {
            // Ignore a cleanup that the native bridge cannot perform.
          }
        };
      } catch {
        // Native APIs are unavailable in SSR/test or a non-Capacitor host.
      }
    })();

    return () => {
      disposed = true;
      removeListener?.();
      removeListener = null;
    };
  }, []);

  return (
    <BackStackActionsContext.Provider value={actions}>
      <BackStackSizeContext.Provider value={size}>{children}</BackStackSizeContext.Provider>
    </BackStackActionsContext.Provider>
  );
}

export function useBackLayer(id: string, active: boolean, onClose: () => void): void {
  const actions = React.useContext(BackStackActionsContext);
  const onCloseRef = React.useRef(onClose);

  React.useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  React.useEffect(() => {
    if (!active || actions === null) return;
    actions.push(id, () => onCloseRef.current());
    return () => actions.pop(id);
  }, [actions, id, active]);
}

