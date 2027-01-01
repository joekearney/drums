export interface TauriIpcChannel<T> {
  onmessage: (message: T) => void;
}

export interface TauriIpcClient {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  createChannel<T>(onMessage: (message: T) => void): TauriIpcChannel<T>;
  listen<T>(event: string, handler: (payload: T) => void): Promise<() => void>;
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' && typeof window === 'object' && '__TAURI_INTERNALS__' in window
  );
}

export async function createRealTauriIpc(): Promise<TauriIpcClient> {
  const [{ Channel, invoke }, { listen }] = await Promise.all([
    import('@tauri-apps/api/core'),
    import('@tauri-apps/api/event'),
  ]);

  return {
    invoke: <T>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args),
    createChannel: <T>(onMessage: (message: T) => void) => {
      const ch = new Channel<T>();
      ch.onmessage = onMessage;
      return ch;
    },
    listen: async <T>(event: string, handler: (payload: T) => void) => {
      return listen<T>(event, (ev) => {
        handler(ev.payload);
      });
    },
  };
}
