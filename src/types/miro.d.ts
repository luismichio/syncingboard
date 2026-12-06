interface MiroViewport {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface MiroItem {
  id: string;
  type: string;
  title?: string;
  width?: number;
  setMetadata(key: string, value: unknown): Promise<void>;
  getMetadata(): Promise<unknown>;
  sync(): Promise<void>;
}

interface MiroBoardInfo {
  id: string;
}

interface MiroUser {
  id: string;
  name?: string;
  picture?: string;
}

interface MiroBoard {
  get(): Promise<MiroItem[]>;
  getById(id: string): Promise<MiroItem>;
  getSelection(): Promise<MiroItem[]>;
  deselect(items?: { id: string } | { id: string }[]): Promise<void>;
  select?(options?: { id: string } | { id: string }[]): Promise<void>;
  viewport: {
    get(): Promise<MiroViewport>;
  };
  createImage(options: {
    url: string;
    title?: string;
    x?: number;
    y?: number;
    width?: number;
  }): Promise<MiroItem>;
  getInfo(): Promise<MiroBoardInfo>;
  getIdToken?(): Promise<string>;
  ui: {
    on(event: string, callback: (event: unknown) => void): void;
    off(event: string, callback: (event: unknown) => void): void;
    openPanel(options: { url: string }): Promise<void>;
  };
  storage: {
    set(key: string, value: string): Promise<void>;
    get(key: string): Promise<string | undefined>;
  };
}

interface Window {
  miro?: {
    board: MiroBoard;
    currentUser: Promise<MiroUser>;
  };
  gtag?: (
    command: 'event' | 'config' | 'js' | 'consent' | 'set',
    action: string,
    params?: Record<string, unknown>
  ) => void;

}
